/**
 * Deborah — Cast Game History & Retention Lifecycle
 * -------------------------------------------------
 * Har bir yakunlangan Cast o'yini uchun to'liq natija yozuvi (shoxsupa,
 * har ishtirokchining jami balli, aniqligi va har bir savol bo'yicha javobi
 * hamda sarflangan vaqti) saqlanadi:
 *   - 30 kun (1 oy)  — faol DB yozuvi (`status: 'active'`)
 *   - 365 kun (1 yil) — arxivda saqlanadi (`status: 'archived'`)
 *   - 30 + 365 kundan keyin — avtomatik tozalanadi (delete)
 *
 * Hech qachon `users`, `tests`, `exam_banks`, `midterms` yoki `students`
 * kolleksiyalariga tegmaydi — faqat validatsiyadan o'tgan `cast_...` ID'lar.
 */

import { fb } from '../../firebase/admin.js';
import {
  getSessionMeta,
  getConfig,
  getState,
  getRole,
  getPublicQuestions,
  getPrivateQuestions,
  listParticipants,
  getScores,
  listAnswersForQuestion,
} from './session-store.js';
import { computeQuestionOrder } from './randomization.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const GAME_ACTIVE_DAYS = 30;
export const GAME_ARCHIVE_DAYS = 365;
export const HISTORY_ROOT = 'cast_game_history';

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
const VALID_HISTORY_ID_RE = /^cast_[A-Za-z0-9_-]{8,32}$/;

let lastSweepAt = 0;

/** Strict key check so fb.remove can never target a parent collection. */
export function isValidCastHistoryId(id) {
  return typeof id === 'string' && VALID_HISTORY_ID_RE.test(id) && !id.includes('..');
}

export function resetGameHistorySweepThrottle() {
  lastSweepAt = 0;
}

function ownerMatchesUser(rec, user) {
  if (!rec || !user) return false;
  const safeKey = String(user.safeKey || '');
  const username = String(user.username || '');
  const recOwner = String(rec.ownerId || '');
  const recName = String(rec.ownerName || '');
  if (safeKey && (recOwner === safeKey || recOwner === `user:${safeKey}`)) return true;
  if (username && (recName === username || recOwner === `user:${username}`)) return true;
  return false;
}

/**
 * Compute current 3-stage lifecycle metadata for a game record.
 */
export function computeLifecycleInfo(rec, now = Date.now()) {
  const endedAt = Number(rec?.endedAt || rec?.createdAt || now);
  const activeUntil = Number(rec?.activeUntil) || (endedAt + GAME_ACTIVE_DAYS * DAY_MS);
  const explicitArchivedAt = rec?.archivedAt ? Number(rec.archivedAt) : null;
  const isArchived = !!explicitArchivedAt || now >= activeUntil;
  const archivedAt = explicitArchivedAt || (isArchived ? activeUntil : null);
  const deleteAfter = archivedAt
    ? archivedAt + GAME_ARCHIVE_DAYS * DAY_MS
    : Number(rec?.deleteAfter) || (endedAt + (GAME_ACTIVE_DAYS + GAME_ARCHIVE_DAYS) * DAY_MS);

  const msLeft = isArchived ? Math.max(0, deleteAfter - now) : Math.max(0, activeUntil - now);
  const daysLeftInStage = Math.max(0, Math.ceil(msLeft / DAY_MS));

  return {
    status: isArchived ? 'archived' : 'active',
    isArchived,
    archivedAt,
    activeUntil,
    deleteAfter,
    daysLeftInStage,
  };
}

/**
 * Build a complete game snapshot from session store data.
 */
export async function buildCastGameSnapshot(sessionId, { bonusByPid = null } = {}) {
  if (!isValidCastHistoryId(sessionId)) return null;

  const [meta, config, state, pubQuestions, privQuestions, participants, scores, finalLbSnap] = await Promise.all([
    getSessionMeta(sessionId).catch(() => null),
    getConfig(sessionId).catch(() => null),
    getState(sessionId).catch(() => null),
    getPublicQuestions(sessionId).catch(() => ({})),
    getPrivateQuestions(sessionId).catch(() => ({})),
    listParticipants(sessionId).catch(() => ({})),
    getScores(sessionId).catch(() => ({})),
    fb.get(`cast_sessions/${sessionId}/action_pack/final_leaderboard`).catch(() => null),
  ]);

  if (!meta) return null;

  const rawQids = Object.keys(pubQuestions || {});
  const orderedQids = rawQids.length
    ? computeQuestionOrder(rawQids, state?.sessionSeed || 0, true)
    : [];

  const attemptNo = config?.scoring?.scorePolicy === 'revote_only' ? 2 : 1;
  const answersMatrix = {};
  await Promise.all(
    orderedQids.map(async (qid) => {
      answersMatrix[qid] = await listAnswersForQuestion(sessionId, qid, attemptNo).catch(() => ({}));
    })
  );

  const questions = orderedQids.map((qid, idx) => {
    const pub = pubQuestions?.[qid] || {};
    const priv = privQuestions?.[qid] || {};
    const opts = Array.isArray(pub.options) ? pub.options : [];
    const correctIds = Array.isArray(priv.correctOptionIds) ? priv.correctOptionIds : [];
    const correctSet = new Set(correctIds);

    const mappedOpts = opts.map((o, oi) => ({
      id: String(o.id || ''),
      letter: LETTERS[oi] || String(oi + 1),
      text: String(o.text || ''),
    }));
    const correctLetters = mappedOpts
      .filter((o) => correctSet.has(o.id))
      .map((o) => o.letter);

    const byPid = answersMatrix[qid] || {};
    const answeredEntries = Object.values(byPid);
    const correctInQ = answeredEntries.filter((a) => a && a.isCorrect).length;

    return {
      qIndex: idx + 1,
      id: qid,
      text: String(pub.text || qid),
      options: mappedOpts,
      correctOptionIds: correctIds,
      correctLetters,
      answeredCount: answeredEntries.length,
      correctCount: correctInQ,
    };
  });

  // Bonus lookup from saved final_leaderboard if bonusByPid wasn't passed
  const savedFinalRows = finalLbSnap && finalLbSnap.exists() ? finalLbSnap.val()?.rows || [] : [];
  const savedBonusMap = new Map(
    (Array.isArray(savedFinalRows) ? savedFinalRows : [])
      .filter((r) => r && r.participantId)
      .map((r) => [r.participantId, Number(r.bonusPoints) || 0])
  );

  const rawPlayers = Object.entries(participants || {}).map(([pid, p]) => {
    let sumPoints = 0;
    let correctCount = 0;
    let answeredCount = 0;
    let totalTimeMs = 0;

    const answers = questions.map((q) => {
      const rec = answersMatrix[q.id]?.[pid] || null;
      if (!rec) {
        return {
          qIndex: q.qIndex,
          questionId: q.id,
          answered: false,
          selectedOptionIds: [],
          selectedLetters: [],
          selectedText: '',
          isCorrect: false,
          points: 0,
          basePoints: 0,
          speedBonus: 0,
          timeMs: null,
          late: false,
        };
      }

      answeredCount += 1;
      const isCorrect = !!rec.isCorrect;
      if (isCorrect) correctCount += 1;
      const pts = Number(rec.score) || 0;
      sumPoints += pts;
      const elapsed = typeof rec.elapsedMs === 'number' && Number.isFinite(rec.elapsedMs)
        ? Math.max(0, Math.round(rec.elapsedMs))
        : null;
      if (elapsed !== null) totalTimeMs += elapsed;

      const selIds = Array.isArray(rec.selectedOptionIds) ? rec.selectedOptionIds : [];
      const optMap = new Map(q.options.map((o) => [o.id, o]));
      const selectedLetters = selIds.map((oid) => optMap.get(oid)?.letter || oid);
      const selectedText = selIds.map((oid) => optMap.get(oid)?.text || oid).join(', ');

      return {
        qIndex: q.qIndex,
        questionId: q.id,
        answered: true,
        selectedOptionIds: selIds,
        selectedLetters,
        selectedText,
        isCorrect,
        points: pts,
        basePoints: Number(rec?.breakdown?.base) || 0,
        speedBonus: Number(rec?.breakdown?.speed) || 0,
        timeMs: elapsed,
        late: !!rec.late,
      };
    });

    const totalScore = scores?.[pid]?.total != null ? Number(scores[pid].total) : sumPoints;
    const avgTimeMs = answeredCount > 0 ? Math.round(totalTimeMs / answeredCount) : null;
    const accuracyPercent = questions.length > 0 ? Math.round((correctCount / questions.length) * 100) : 0;
    const bon = bonusByPid?.get?.(pid);
    const bonusPoints = bon ? Number(bon.bonusPoints) || 0 : (savedBonusMap.get(pid) || 0);

    return {
      participantId: pid,
      displayAlias: String(p?.displayAlias || p?.displayName || 'Ishtirokchi'),
      delivery: p?.delivery || 'in_room',
      score: totalScore,
      bonusPoints,
      correctCount,
      answeredCount,
      totalQuestions: questions.length,
      accuracyPercent,
      totalTimeMs,
      avgTimeMs,
      answers,
    };
  });

  rawPlayers.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.correctCount !== a.correctCount) return b.correctCount - a.correctCount;
    const ta = a.avgTimeMs ?? Number.MAX_SAFE_INTEGER;
    const tb = b.avgTimeMs ?? Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return a.participantId.localeCompare(b.participantId);
  });

  let prevScore = null;
  let prevRank = 0;
  const players = rawPlayers.map((pl, idx) => {
    const rank = idx === 0 ? 1 : (pl.score === prevScore ? prevRank : idx + 1);
    prevScore = pl.score;
    prevRank = rank;
    return { ...pl, rank };
  });

  const podium = players.slice(0, 3).map((pl) => ({
    rank: pl.rank,
    participantId: pl.participantId,
    displayAlias: pl.displayAlias,
    score: pl.score,
    correctCount: pl.correctCount,
    totalQuestions: pl.totalQuestions,
    accuracyPercent: pl.accuracyPercent,
    avgTimeMs: pl.avgTimeMs,
    bonusPoints: pl.bonusPoints,
  }));

  const endedAt = Number(state?.endedAt || meta?.ended_at || Date.now());
  const createdAt = Number(meta?.created_at || state?.startedAt || endedAt);
  const actorOwner = typeof meta.ownerActorId === 'string' ? meta.ownerActorId.replace(/^user:/, '') : '';
  const ownerId = String(meta.ownerId || actorOwner || '');
  const ownerName = String(meta.ownerName || ownerId || '');
  const ownerRole = String(meta.ownerRole || 'student');

  return {
    gameId: sessionId,
    sessionId,
    joinCode: String(meta.joinCode || ''),
    title: String(meta.title || 'Cast o‘yini'),
    ownerId,
    ownerName,
    ownerRole,
    scoringMode: config?.scoring?.mode || 'speed',
    createdAt,
    endedAt,
    archivedAt: null,
    activeUntil: endedAt + GAME_ACTIVE_DAYS * DAY_MS,
    deleteAfter: endedAt + (GAME_ACTIVE_DAYS + GAME_ARCHIVE_DAYS) * DAY_MS,
    status: 'active',
    playerCount: players.length,
    questionCount: questions.length,
    questions,
    podium,
    players,
  };
}

/**
 * Save completed Cast game to persistent `cast_game_history/<sessionId>`.
 */
export async function saveCastGameHistory(sessionId, { bonusByPid = null } = {}) {
  if (!isValidCastHistoryId(sessionId)) return null;
  const meta = await getSessionMeta(sessionId).catch(() => null);
  if (!meta) return null;
  if (meta.rehearsal === true || meta.environment === 'simulation') return null;

  const existingSnap = await fb.get(`${HISTORY_ROOT}/${sessionId}`).catch(() => null);
  const existing = existingSnap && existingSnap.exists() ? existingSnap.val() : null;

  const snapshot = await buildCastGameSnapshot(sessionId, { bonusByPid });
  if (!snapshot) return null;

  const archivedAt = existing?.archivedAt || null;
  const record = {
    ...snapshot,
    archivedAt,
    status: archivedAt ? 'archived' : 'active',
  };

  await fb.set(`${HISTORY_ROOT}/${sessionId}`, record);
  return record;
}

/**
 * Lifecycle sweep:
 *  - After 30 days from endedAt -> mark `archived` (`archivedAt` set)
 *  - After 365 days in archive (~395 days total) -> delete safely by validated ID
 */
export async function sweepCastGameHistory({ now = Date.now(), force = false } = {}) {
  if (!force && Math.abs(now - lastSweepAt) < 60_000) {
    return { skipped: true, archived: 0, deleted: 0 };
  }
  lastSweepAt = now;

  const snap = await fb.get(HISTORY_ROOT).catch(() => null);
  if (!snap || !snap.exists()) return { archived: 0, deleted: 0 };
  const all = snap.val() || {};
  if (!all || typeof all !== 'object') return { archived: 0, deleted: 0 };

  const toArchive = [];
  const toDelete = [];
  let archivedCount = 0;

  for (const [id, rec] of Object.entries(all)) {
    if (!isValidCastHistoryId(id) || !rec || typeof rec !== 'object') continue;
    const endedAt = Number(rec.endedAt || rec.createdAt || 0);
    if (!endedAt) continue;

    const archiveThreshold = Number(rec.activeUntil) || (endedAt + GAME_ACTIVE_DAYS * DAY_MS);
    const archivedAt = rec.archivedAt ? Number(rec.archivedAt) : (now >= archiveThreshold ? archiveThreshold : 0);
    const deleteThreshold = archivedAt
      ? archivedAt + GAME_ARCHIVE_DAYS * DAY_MS
      : Number(rec.deleteAfter) || (endedAt + (GAME_ACTIVE_DAYS + GAME_ARCHIVE_DAYS) * DAY_MS);

    if (now >= deleteThreshold) {
      toDelete.push(id);
    } else if (!rec.archivedAt && now >= archiveThreshold) {
      toArchive.push({ id, archiveThreshold });
      archivedCount += 1;
    }
  }

  for (const item of toArchive) {
    if (!isValidCastHistoryId(item.id)) continue;
    await fb.update(`${HISTORY_ROOT}/${item.id}`, {
      archivedAt: item.archiveThreshold,
      status: 'archived',
    }).catch(() => {});
  }

  let deletedCount = 0;
  for (const id of toDelete) {
    if (!isValidCastHistoryId(id)) continue;
    await fb.remove(`${HISTORY_ROOT}/${id}`).catch(() => {});
    if (/^cast_[A-Za-z0-9_-]{12}$/.test(id)) {
      await fb.remove(`cast_sessions/${id}`).catch(() => {});
      await fb.remove(`cast_private/${id}`).catch(() => {});
    }
    deletedCount += 1;
  }

  return { archived: archivedCount, deleted: deletedCount };
}

/**
 * List user's own Cast games (both student and teacher), applying lifecycle sweep.
 */
export async function listUserCastGames(user, { filter = 'all', now = Date.now(), forceSweep = false } = {}) {
  if (!user) return { games: [], counts: { all: 0, active: 0, archived: 0 } };
  await sweepCastGameHistory({ now, force: forceSweep });

  const snap = await fb.get(HISTORY_ROOT).catch(() => null);
  const all = snap && snap.exists() ? snap.val() || {} : {};
  const isAdmin = user.role === 'admin';

  const mine = Object.entries(all)
    .filter(([id, rec]) => isValidCastHistoryId(id) && rec && typeof rec === 'object')
    .filter(([, rec]) => isAdmin || ownerMatchesUser(rec, user))
    .map(([, rec]) => {
      const lifecycle = computeLifecycleInfo(rec, now);
      const players = Array.isArray(rec.players) ? rec.players : [];
      const topScore = players.length ? (Number(players[0]?.score) || 0) : 0;
      const avgAccuracy = players.length
        ? Math.round(players.reduce((s, p) => s + (Number(p.accuracyPercent) || 0), 0) / players.length)
        : 0;
      return {
        gameId: rec.gameId || rec.sessionId,
        sessionId: rec.sessionId || rec.gameId,
        joinCode: rec.joinCode || '',
        title: rec.title || 'Cast o‘yini',
        ownerId: rec.ownerId || '',
        ownerName: rec.ownerName || '',
        ownerRole: rec.ownerRole || 'student',
        scoringMode: rec.scoringMode || 'speed',
        createdAt: rec.createdAt || rec.endedAt,
        endedAt: rec.endedAt || rec.createdAt,
        playerCount: rec.playerCount ?? players.length,
        questionCount: rec.questionCount ?? (Array.isArray(rec.questions) ? rec.questions.length : 0),
        topScore,
        avgAccuracy,
        podium: Array.isArray(rec.podium) ? rec.podium : [],
        lifecycle,
      };
    })
    .sort((a, b) => (Number(b.endedAt) || 0) - (Number(a.endedAt) || 0));

  const activeCount = mine.filter((g) => g.lifecycle.status === 'active').length;
  const archivedCount = mine.filter((g) => g.lifecycle.status === 'archived').length;
  const filtered = filter === 'active'
    ? mine.filter((g) => g.lifecycle.status === 'active')
    : filter === 'archived'
      ? mine.filter((g) => g.lifecycle.status === 'archived')
      : mine;

  return {
    games: filtered,
    counts: {
      all: mine.length,
      active: activeCount,
      archived: archivedCount,
    },
  };
}

/**
 * Get full detailed results for a single Cast game (per-player, per-question, response times).
 */
export async function getCastGameDetail(sessionId, user, { now = Date.now(), forceSweep = false } = {}) {
  if (!isValidCastHistoryId(sessionId)) {
    return { status: 404, game: null };
  }
  await sweepCastGameHistory({ now, force: forceSweep });

  const snap = await fb.get(`${HISTORY_ROOT}/${sessionId}`).catch(() => null);
  let rec = snap && snap.exists() ? snap.val() : null;
  if (!rec) {
    rec = await buildCastGameSnapshot(sessionId);
  }
  if (!rec) {
    return { status: 404, game: null };
  }

  let authorized = user?.role === 'admin' || ownerMatchesUser(rec, user);
  if (!authorized && user) {
    const actorId = `user:${user.safeKey || user.username}`;
    const role = await getRole(sessionId, actorId).catch(() => null);
    if (role && !role.revokedAt && ['owner', 'co_host', 'moderator'].includes(role.role)) {
      authorized = true;
    }
  }
  if (!authorized) {
    return { status: 403, game: null };
  }

  return {
    status: 200,
    game: {
      ...rec,
      lifecycle: computeLifecycleInfo(rec, now),
    },
  };
}

export default {
  DAY_MS,
  GAME_ACTIVE_DAYS,
  GAME_ARCHIVE_DAYS,
  HISTORY_ROOT,
  isValidCastHistoryId,
  resetGameHistorySweepThrottle,
  computeLifecycleInfo,
  buildCastGameSnapshot,
  saveCastGameHistory,
  sweepCastGameHistory,
  listUserCastGames,
  getCastGameDetail,
};
