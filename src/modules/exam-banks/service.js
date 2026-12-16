/**
 * Deborah — Exam Banks Service (Subtestlar + Mock Yakuniy)
 * -------------------------------------------------------------------
 * Admin authors ordered question banks (e.g., 312 questions for "elektronika"):
 *   - Subtestlar: chunked sequentially in slices of 25 (1-25, 26-50, ..., 301-312)
 *     named `<slug>_01`, `<slug>_02`, ..., `<slug>_10`, `<slug>_13`.
 *     Options stay in exact authored order; instant green/red click feedback.
 *   - Mock yakuniy: selects 25 random questions from the entire bank AND
 *     randomly shuffles each question's options. Graded only on submit, with
 *     full wrong-question analysis & mistake-only retry.
 *   - Leaderboard & History:
 *     * Public Top-10 (`exam_bank_results/public/<targetKey>/<userSafeKey>`):
 *       ONLY each student's 1st full attempt (never overwritten on retries or
 *       mistake-only retries). Displays `username`.
 *     * Personal history (`exam_bank_results/personal/<userSafeKey>/<targetKey>`):
 *       all subsequent attempts visible only to that student.
 */

import { fb } from '../../../firebase/admin.js';
import { toBankSlug, formatSubtestCode, normalizeBankQuestions } from './parser.js';

export const EXAM_BANKS_PATH = 'exam_banks';
export const EXAM_RESULTS_PUBLIC_PATH = 'exam_bank_results/public';
export const EXAM_RESULTS_PERSONAL_PATH = 'exam_bank_results/personal';
export const SUBTEST_SIZE = 25;
export const MOCK_SIZE = 25;

// Prod muhitda exam_banks uchun yengil 30 soniyalik in-memory kesh (testda o'chiriladi).
const EXAM_BANK_CACHE_TTL_MS = 30_000;
let _summaryCache = null; // { at: number, items: Array }
const _bankCache = new Map(); // bankId -> { at: number, bank: object }

function isCacheEnabled() {
  return process.env.NODE_ENV !== 'test';
}

export function invalidateExamBanksCache(bankId = null) {
  _summaryCache = null;
  if (bankId) _bankCache.delete(bankId);
  else _bankCache.clear();
}

export function isValidBankId(id) {
  return typeof id === 'string' && /^eb_[a-z0-9_-]{3,80}$/.test(id);
}

export function isValidDbSafeKey(k) {
  return typeof k === 'string' && /^[A-Za-z0-9_.-]{1,120}$/.test(k);
}

function toArr(val) {
  if (Array.isArray(val)) return val;
  if (val && typeof val === 'object') return Object.values(val);
  return [];
}

/** Fisher-Yates unbiased in-place shuffle on a cloned array. */
function shuffleClone(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = a[i];
    a[i] = a[j];
    a[j] = tmp;
  }
  return a;
}

export function partitionSubtests(slug, totalQuestions, chunkSize = SUBTEST_SIZE) {
  const total = Math.max(0, Math.floor(Number(totalQuestions) || 0));
  const out = [];
  for (let offset = 0, idx = 0; offset < total; offset += chunkSize, idx++) {
    const end = Math.min(offset + chunkSize, total);
    out.push({
      index: idx,
      num: idx + 1,
      code: formatSubtestCode(slug, idx + 1),
      rangeStart: offset + 1,
      rangeEnd: end,
      count: end - offset,
    });
  }
  return out;
}

export function targetKeyForSubtest(bankId, subIndex) {
  const num = Math.max(1, Math.floor(Number(subIndex) || 0) + 1);
  return `sub_${bankId}_${String(num).padStart(2, '0')}`;
}

export function targetKeyForMock(bankId) {
  return `mock_${bankId}`;
}

function summarizeBank(id, bank) {
  const name = String(bank?.name || id).trim();
  const slug = toBankSlug(bank?.slug || name);
  const questions = normalizeBankQuestions(bank?.questions);
  const subtests = partitionSubtests(slug, questions.length, SUBTEST_SIZE);
  return {
    id,
    name,
    slug,
    count: questions.length,
    subtestCount: subtests.length,
    mockCount: Math.min(MOCK_SIZE, questions.length),
    subtests,
    createdAt: bank?.createdAt || 0,
    updatedAt: bank?.updatedAt || bank?.createdAt || 0,
  };
}

/** Admin & internal listing (without duplicating full question payloads). */
export async function listExamBanksSummary() {
  const now = Date.now();
  if (isCacheEnabled() && _summaryCache && (now - _summaryCache.at) < EXAM_BANK_CACHE_TTL_MS) {
    return _summaryCache.items;
  }
  const snap = await fb.get(EXAM_BANKS_PATH);
  const raw = snap.val() || {};
  const items = Object.entries(raw)
    .map(([id, bank]) => summarizeBank(id, bank))
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  if (isCacheEnabled()) {
    _summaryCache = { at: now, items };
  }
  return items;
}

export async function getExamBank(bankId) {
  if (!isValidBankId(bankId)) return null;
  const now = Date.now();
  if (isCacheEnabled()) {
    const cached = _bankCache.get(bankId);
    if (cached && (now - cached.at) < EXAM_BANK_CACHE_TTL_MS) {
      return cached.bank;
    }
  }
  const snap = await fb.get(`${EXAM_BANKS_PATH}/${bankId}`);
  if (!snap.exists()) return null;
  const raw = snap.val() || {};
  const name = String(raw.name || bankId).trim();
  const slug = toBankSlug(raw.slug || name);
  const questions = normalizeBankQuestions(raw.questions);
  const bank = {
    id: bankId,
    name,
    slug,
    count: questions.length,
    subtestCount: Math.ceil(questions.length / SUBTEST_SIZE),
    mockCount: Math.min(MOCK_SIZE, questions.length),
    subtests: partitionSubtests(slug, questions.length, SUBTEST_SIZE),
    questions,
    createdAt: raw.createdAt || 0,
    updatedAt: raw.updatedAt || raw.createdAt || 0,
    updatedBy: raw.updatedBy || null,
  };
  if (isCacheEnabled()) {
    _bankCache.set(bankId, { at: now, bank });
  }
  return bank;
}

export async function saveExamBank({ id = null, name, questions, actor = 'admin' }) {
  const cleanName = String(name || '').trim().slice(0, 120);
  if (!cleanName) return { ok: false, error: 'Fan yoki baza nomini kiriting' };
  const cleanQuestions = normalizeBankQuestions(questions);
  if (!cleanQuestions.length) {
    return { ok: false, error: "Kamida 1 ta to'g'ri savol kiriting (matn + kamida 2 ta variant)" };
  }

  const slug = toBankSlug(cleanName);
  const now = Date.now();
  let bankId = isValidBankId(id) ? id : null;
  let createdAt = now;

  if (bankId) {
    const existing = await fb.get(`${EXAM_BANKS_PATH}/${bankId}`);
    if (existing.exists() && existing.val()?.createdAt) {
      createdAt = existing.val().createdAt;
    }
  } else {
    bankId = `eb_${slug.slice(0, 28)}_${now.toString(36)}`;
  }

  const record = {
    id: bankId,
    name: cleanName,
    slug,
    count: cleanQuestions.length,
    questions: cleanQuestions,
    createdAt,
    updatedAt: now,
    updatedBy: String(actor || 'admin').slice(0, 64),
  };

  await fb.set(`${EXAM_BANKS_PATH}/${bankId}`, record);
  invalidateExamBanksCache(bankId);
  return {
    ok: true,
    bank: summarizeBank(bankId, record),
  };
}

export async function deleteExamBank(bankId) {
  if (!isValidBankId(bankId)) return { ok: false, error: 'Noto\'g\'ri bank ID' };
  const snap = await fb.get(`${EXAM_BANKS_PATH}/${bankId}`);
  if (!snap.exists()) return { ok: false, error: 'Baza topilmadi' };

  await fb.remove(`${EXAM_BANKS_PATH}/${bankId}`);
  invalidateExamBanksCache(bankId);

  // Clean up only public leaderboard branches belonging strictly to this bankId
  try {
    const pubSnap = await fb.get(EXAM_RESULTS_PUBLIC_PATH);
    const pubMap = pubSnap.val() || {};
    const subPrefix = `sub_${bankId}_`;
    const mockKey = targetKeyForMock(bankId);
    for (const k of Object.keys(pubMap)) {
      if (k === mockKey || k.startsWith(subPrefix)) {
        if (isValidDbSafeKey(k)) {
          await fb.remove(`${EXAM_RESULTS_PUBLIC_PATH}/${k}`);
        }
      }
    }
  } catch (_) { /* fail-soft cleanup */ }

  return { ok: true, id: bankId };
}

function sortPublicEntries(entries) {
  return entries.sort((a, b) => {
    if ((b.pct || 0) !== (a.pct || 0)) return (b.pct || 0) - (a.pct || 0);
    if ((b.correct || 0) !== (a.correct || 0)) return (b.correct || 0) - (a.correct || 0);
    if ((a.durationSec || 0) !== (b.durationSec || 0)) return (a.durationSec || 0) - (b.durationSec || 0);
    return (a.finishedAt || 0) - (b.finishedAt || 0);
  });
}

export async function getTargetLeaderboardAndHistory(targetKey, userSafeKey) {
  if (!isValidDbSafeKey(targetKey)) {
    return { top10: [], totalParticipants: 0, myPublicEntry: null, myHistory: [] };
  }

  const [pubSnap, persSnap] = await Promise.all([
    fb.get(`${EXAM_RESULTS_PUBLIC_PATH}/${targetKey}`),
    isValidDbSafeKey(userSafeKey)
      ? fb.get(`${EXAM_RESULTS_PERSONAL_PATH}/${userSafeKey}/${targetKey}`)
      : Promise.resolve(null),
  ]);
  const pubMap = pubSnap.val() || {};
  const allPublic = Object.entries(pubMap)
    .map(([uKey, v]) => ({
      userSafeKey: uKey,
      username: String(v?.username || uKey),
      correct: Number(v?.correct || 0),
      total: Number(v?.total || 0),
      pct: Number(v?.pct || 0),
      durationSec: Number(v?.durationSec || 0),
      finishedAt: Number(v?.finishedAt || 0),
    }))
    .filter((x) => x.total > 0);

  sortPublicEntries(allPublic);
  const top10 = allPublic.slice(0, 10).map((entry, idx) => ({
    rank: idx + 1,
    username: entry.username,
    correct: entry.correct,
    total: entry.total,
    pct: entry.pct,
    durationSec: entry.durationSec,
    finishedAt: entry.finishedAt,
    isMe: !!userSafeKey && entry.userSafeKey === userSafeKey,
  }));

  const myPubRaw = userSafeKey && pubMap[userSafeKey] ? pubMap[userSafeKey] : null;
  const myPublicEntry = myPubRaw
    ? {
        username: String(myPubRaw.username || userSafeKey),
        correct: Number(myPubRaw.correct || 0),
        total: Number(myPubRaw.total || 0),
        pct: Number(myPubRaw.pct || 0),
        durationSec: Number(myPubRaw.durationSec || 0),
        finishedAt: Number(myPubRaw.finishedAt || 0),
      }
    : null;

  let myHistory = [];
  if (persSnap && persSnap.exists()) {
    const persMap = persSnap.val() || {};
    myHistory = toArr(persMap)
      .filter((h) => h && typeof h === 'object' && Number(h.total || 0) > 0)
      .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))
      .slice(0, 30);
  }

  return {
    top10,
    totalParticipants: allPublic.length,
    myPublicEntry,
    myHistory,
  };
}

async function recordTargetResult({
  targetKey,
  bankId,
  mode,
  subtestCode = null,
  userSafeKey,
  username,
  correct,
  total,
  pct,
  durationSec,
  isRetryMistakes = false,
}) {
  if (!isValidDbSafeKey(targetKey) || !isValidDbSafeKey(userSafeKey)) {
    return { isFirstPublic: false, top10: [], totalParticipants: 0, myPublicEntry: null, myHistory: [] };
  }

  const now = Date.now();
  const cleanDuration = Math.max(0, Math.min(86400, Math.floor(Number(durationSec) || 0)));
  const cleanUsername = String(username || userSafeKey).slice(0, 64);

  // Only the student's VERY FIRST full attempt goes into Public Top-10
  let isFirstPublic = false;
  if (!isRetryMistakes) {
    const existingPub = await fb.get(`${EXAM_RESULTS_PUBLIC_PATH}/${targetKey}/${userSafeKey}`);
    if (!existingPub.exists()) {
      await fb.set(`${EXAM_RESULTS_PUBLIC_PATH}/${targetKey}/${userSafeKey}`, {
        userSafeKey,
        username: cleanUsername,
        correct,
        total,
        pct,
        durationSec: cleanDuration,
        finishedAt: now,
      });
      isFirstPublic = true;
    }
  }

  const attemptId = `${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  await fb.set(`${EXAM_RESULTS_PERSONAL_PATH}/${userSafeKey}/${targetKey}/${attemptId}`, {
    attemptId,
    bankId,
    mode,
    subtestCode,
    correct,
    total,
    pct,
    durationSec: cleanDuration,
    finishedAt: now,
    isFirstPublic,
    isRetryMistakes: !!isRetryMistakes,
  });

  const stats = await getTargetLeaderboardAndHistory(targetKey, userSafeKey);
  return { isFirstPublic, ...stats };
}

/** Student catalog with personal completion summaries (1 DB read per section). */
export async function getStudentCatalog(userSafeKey) {
  const [banks, persSnap] = await Promise.all([
    listExamBanksSummary(),
    isValidDbSafeKey(userSafeKey)
      ? fb.get(`${EXAM_RESULTS_PERSONAL_PATH}/${userSafeKey}`)
      : Promise.resolve(null),
  ]);
  const personalAll = (persSnap && persSnap.exists()) ? (persSnap.val() || {}) : {};

  const summarizeTarget = (tKey) => {
    const list = toArr(personalAll[tKey]).filter((x) => x && Number(x.total || 0) > 0);
    if (!list.length) return { attempts: 0, firstPct: null, bestPct: null };
    list.sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0));
    const firstFull = list.find((x) => x.isFirstPublic) || list[0];
    const bestPct = Math.max(...list.map((x) => Number(x.pct || 0)));
    return {
      attempts: list.length,
      firstPct: Number(firstFull?.pct || 0),
      bestPct,
    };
  };

  return banks.map((b) => ({
    ...b,
    subtests: b.subtests.map((s) => ({
      ...s,
      targetKey: targetKeyForSubtest(b.id, s.index),
      myStats: summarizeTarget(targetKeyForSubtest(b.id, s.index)),
    })),
    mockTargetKey: targetKeyForMock(b.id),
    myMockStats: summarizeTarget(targetKeyForMock(b.id)),
  }));
}

/**
 * Builds ordered Subtest questions (NO option shuffle; includes `correct` index
 * so clicking an option immediately reveals green / red).
 */
export async function buildSubtestPayload(bankId, subIndex, { onlyQuestionIds = null } = {}) {
  const bank = await getExamBank(bankId);
  if (!bank) return { ok: false, error: 'Test bazasi topilmadi' };

  const idx = Math.floor(Number(subIndex));
  if (!Number.isFinite(idx) || idx < 0 || idx >= bank.subtests.length) {
    return { ok: false, error: 'Subtest topilmadi' };
  }

  const subMeta = bank.subtests[idx];
  const slice = bank.questions.slice(subMeta.rangeStart - 1, subMeta.rangeEnd);

  let selected = slice;
  let isRetryMistakes = false;
  if (Array.isArray(onlyQuestionIds) && onlyQuestionIds.length) {
    const wantSet = new Set(onlyQuestionIds.map(String));
    const filtered = slice.filter((q) => wantSet.has(q.id));
    if (filtered.length) {
      selected = filtered;
      isRetryMistakes = true;
    }
  }

  return {
    ok: true,
    bank: { id: bank.id, name: bank.name, slug: bank.slug },
    subtest: subMeta,
    isRetryMistakes,
    questions: selected.map((q, qi) => ({
      num: qi + 1,
      qId: q.id,
      text: q.text,
      options: q.options.slice(), // exact authored order — NEVER shuffled
      correct: q.correct,
      explanation: q.explanation || '',
    })),
  };
}

/**
 * Grades Subtest answers server-side and records 1st attempt to Public Top-10
 * + all attempts to Personal History.
 */
export async function gradeAndRecordSubtest({
  bankId,
  subIndex,
  userSafeKey,
  username,
  answers = {},
  questionIds = null,
  durationSec = 0,
  isRetryMistakes = false,
}) {
  const bank = await getExamBank(bankId);
  if (!bank) return { ok: false, error: 'Test bazasi topilmadi' };

  const idx = Math.floor(Number(subIndex));
  if (!Number.isFinite(idx) || idx < 0 || idx >= bank.subtests.length) {
    return { ok: false, error: 'Subtest topilmadi' };
  }

  const subMeta = bank.subtests[idx];
  const slice = bank.questions.slice(subMeta.rangeStart - 1, subMeta.rangeEnd);

  let gradedList = slice;
  let retryFlag = !!isRetryMistakes;
  if (Array.isArray(questionIds) && questionIds.length) {
    const idSet = new Set(questionIds.map(String));
    const filtered = slice.filter((q) => idSet.has(q.id));
    if (filtered.length) {
      gradedList = filtered;
      if (filtered.length < slice.length) retryFlag = true;
    }
  }

  let correctCount = 0;
  const review = [];
  const mistakeQuestionIds = [];

  for (let i = 0; i < gradedList.length; i++) {
    const q = gradedList[i];
    const rawAns = answers && typeof answers === 'object' ? answers[q.id] : undefined;
    const chosen = typeof rawAns === 'number' && Number.isFinite(rawAns) ? Math.floor(rawAns) : -1;
    const isCorrect = chosen === q.correct;
    if (isCorrect) correctCount += 1;
    else mistakeQuestionIds.push(q.id);

    review.push({
      num: i + 1,
      qId: q.id,
      text: q.text,
      options: q.options.slice(),
      chosen,
      correct: q.correct,
      isCorrect,
      explanation: q.explanation || '',
    });
  }

  const total = gradedList.length;
  const pct = total ? Math.round((correctCount / total) * 100) : 0;
  const targetKey = targetKeyForSubtest(bank.id, subMeta.index);

  const recorded = await recordTargetResult({
    targetKey,
    bankId: bank.id,
    mode: 'subtest',
    subtestCode: subMeta.code,
    userSafeKey,
    username,
    correct: correctCount,
    total,
    pct,
    durationSec,
    isRetryMistakes: retryFlag,
  });

  return {
    ok: true,
    mode: 'subtest',
    bank: { id: bank.id, name: bank.name, slug: bank.slug },
    subtest: subMeta,
    isRetryMistakes: retryFlag,
    score: {
      correct: correctCount,
      total,
      pct,
      wrong: total - correctCount,
      durationSec: Math.max(0, Math.floor(Number(durationSec) || 0)),
    },
    review,
    mistakeQuestionIds,
    ...recorded,
  };
}

/**
 * Generates a Mock Yakuniy attempt:
 *   - Selects 25 random questions from the entire bank (or `onlyQuestionIds` for mistake retry)
 *   - Shuffles options for every question independently
 *   - Keeps `secretItems` server-side; omits `correct` from `clientQuestions`
 */
export async function buildMockAttempt(bankId, { onlyQuestionIds = null } = {}) {
  const bank = await getExamBank(bankId);
  if (!bank) return { ok: false, error: 'Test bazasi topilmadi' };

  let pool = [];
  let isRetryMistakes = false;

  if (Array.isArray(onlyQuestionIds) && onlyQuestionIds.length) {
    const idSet = new Set(onlyQuestionIds.map(String));
    const filtered = bank.questions.filter((q) => idSet.has(q.id));
    if (filtered.length) {
      pool = shuffleClone(filtered).slice(0, MOCK_SIZE);
      isRetryMistakes = true;
    }
  }
  if (!pool.length) {
    pool = shuffleClone(bank.questions).slice(0, Math.min(MOCK_SIZE, bank.questions.length));
  }

  const secretItems = [];
  const clientQuestions = [];

  for (let i = 0; i < pool.length; i++) {
    const q = pool[i];
    const indices = q.options.map((_, oi) => oi);
    const perm = shuffleClone(indices); // shuffled index -> original option index
    const shuffledOptions = perm.map((origIdx) => q.options[origIdx]);

    secretItems.push({ qId: q.id, perm });
    clientQuestions.push({
      num: i + 1,
      qId: q.id,
      text: q.text,
      options: shuffledOptions,
    });
  }

  return {
    ok: true,
    bank: { id: bank.id, name: bank.name, slug: bank.slug, totalBankQuestions: bank.count },
    isRetryMistakes,
    secretItems,
    clientQuestions,
  };
}

/**
 * Grades a Mock Yakuniy attempt server-side against `secretItems`, records
 * 1st full attempt to Public Top-10 and all attempts to Personal History, and
 * returns detailed mistake review + mistakeQuestionIds for mistake-only retry.
 */
export async function gradeAndRecordMock({
  bankId,
  secretItems = [],
  userSafeKey,
  username,
  answers = {},
  durationSec = 0,
  isRetryMistakes = false,
}) {
  const bank = await getExamBank(bankId);
  if (!bank) return { ok: false, error: 'Test bazasi topilmadi' };
  if (!Array.isArray(secretItems) || !secretItems.length) {
    return { ok: false, error: 'Mock sessiyasi yaroqsiz yoki eskirgan' };
  }

  const qById = new Map(bank.questions.map((q) => [q.id, q]));
  let correctCount = 0;
  const review = [];
  const mistakeQuestionIds = [];

  for (let i = 0; i < secretItems.length; i++) {
    const item = secretItems[i];
    const q = qById.get(item.qId);
    if (!q) continue;
    const perm = Array.isArray(item.perm) && item.perm.length === q.options.length
      ? item.perm
      : q.options.map((_, oi) => oi);

    const shuffledOptions = perm.map((origIdx) => q.options[origIdx]);
    const shuffledCorrect = perm.indexOf(q.correct);
    const rawAns = answers && typeof answers === 'object' ? answers[q.id] : undefined;
    const chosen = typeof rawAns === 'number' && Number.isFinite(rawAns) ? Math.floor(rawAns) : -1;
    const isCorrect = chosen >= 0 && chosen === shuffledCorrect;

    if (isCorrect) correctCount += 1;
    else mistakeQuestionIds.push(q.id);

    review.push({
      num: review.length + 1,
      qId: q.id,
      text: q.text,
      options: shuffledOptions,
      chosen,
      correct: shuffledCorrect,
      isCorrect,
      explanation: q.explanation || '',
    });
  }

  const total = review.length;
  const pct = total ? Math.round((correctCount / total) * 100) : 0;
  const targetKey = targetKeyForMock(bank.id);

  const recorded = await recordTargetResult({
    targetKey,
    bankId: bank.id,
    mode: 'mock',
    subtestCode: null,
    userSafeKey,
    username,
    correct: correctCount,
    total,
    pct,
    durationSec,
    isRetryMistakes: !!isRetryMistakes,
  });

  return {
    ok: true,
    mode: 'mock',
    bank: { id: bank.id, name: bank.name, slug: bank.slug },
    isRetryMistakes: !!isRetryMistakes,
    score: {
      correct: correctCount,
      total,
      pct,
      wrong: total - correctCount,
      durationSec: Math.max(0, Math.floor(Number(durationSec) || 0)),
    },
    review,
    mistakeQuestionIds,
    ...recorded,
  };
}
