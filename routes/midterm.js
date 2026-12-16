/**
 * Deborah — Oraliq nazorat (geofence bilan)
 * ------------------------------------------------------------------
 * O'qituvchi o'z testidan «oraliq nazorat» yaratadi va uni bitta guruhga
 * biriktiradi. Talaba faqat:
 *   1) guruh ro'yxatidagi ism-familiyasi bilan,
 *   2) o'qituvchi belgilagan hudud ichidan (GPS),
 *   3) belgilangan vaqt oynasida
 * kirishi mumkin. Kirish paytida qurilma koordinatasi serverda tekshiriladi
 * (haversine) va urinish tokeni beriladi — token bo'lmasa test ochilmaydi.
 *
 *   GET  /midterm                          — kirish sahifasi (kod + ism + GPS)
 *   POST /api/midterm/join                 — ism/guruh/geofence tekshiruvi
 *   GET  /midterm/exam/:id/:token          — imtihon sahifasi
 *   POST /api/midterm/submit               — javoblarni baholash
 *
 *   GET  /user/midterm                     — o'qituvchi boshqaruvi
 *   POST /user/api/midterm/create
 *   POST /user/api/midterm/:id/close
 *   POST /user/api/midterm/:id/delete
 *   GET  /user/api/midterm/:id/results
 *
 * Ma'lumotlar: midterms/<id>, midterm_codes/<CODE>, midterm_attempts/<id>/<token>
 */
import { Router } from 'express';
import crypto from 'crypto';
import { fb } from '../firebase/admin.js';
import { requireAuth } from '../middleware/auth.js';
import { safeKey } from '../utils/helpers.js';
import { ROLE_NAV } from '../middleware/roles.js';
import { AUTH_COPY } from '../data/auth-i18n.js';
import { practiceOptionMeta } from './user.js';
import { listFeedback } from '../services/feedback.js';
import { mergeDuplicateGroups } from '../src/modules/groups/dedupe.js';
import { generateQrDataUrl } from '../src/modules/auth/mfa-totp.js';
import { syncStudentCastBonuses } from '../src/modules/students/cast-bonus.js';
import { listAccessiblePublicTests, findAccessiblePublicTest } from '../src/modules/tests/visibility.js';

const router = Router();

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // I/O/1/0 yo'q — qo'lda kiritish oson
const MAX_RADIUS_M = 5000;
const MIN_RADIUS_M = 30;
const MAX_DURATION_MIN = 240;
const MIN_DURATION_MIN = 5;
// Har savolga beriladigan vaqt (soniya) — 30s, 45s, 1m15s va b. qo'llab-quvvatlanadi.
const MIN_SEC_PER_Q = 15;
const MAX_SEC_PER_Q = 1800;
const MAX_QUESTIONS_PER_ATTEMPT = 100;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 12;
// 3 marta ilova/oynadan chiqib ketish → diskvalifikatsiya (user qarori)
const MAX_EXITS = 3;

/** Oddiy in-memory rate-limit (join urinishlari) — process-local, fail-soft. */
const joinRate = new Map();
function joinLimited(ip) {
  const now = Date.now();
  if (joinRate.size > 1000) {
    for (const [k, v] of joinRate) {
      if (now - v.firstAt > RATE_WINDOW_MS) joinRate.delete(k);
    }
  }
  const e = joinRate.get(ip);
  if (!e || now - e.firstAt > RATE_WINDOW_MS) {
    joinRate.set(ip, { n: 1, firstAt: now });
    return false;
  }
  e.n += 1;
  return e.n > RATE_MAX;
}

function clean(v, max) {
  return String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, max);
}

function newCode() {
  let out = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

function newId() {
  return safeKey(`mt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
}

/** Ikki koordinata orasidagi masofa (metr). */
function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Ism-familiya normalizatsiyasi (apostrof/variantlar). */
function normName(s) {
  return String(s || '')
    .replace(/[‘’ʼʻ`´']/g, ' ')
    .toLowerCase()
    .replace(/[^a-zа-яё\u0400-\u04ff\s-]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function nameMatches(provided, student) {
  const p = normName(provided);
  if (!p) return false;
  const ism = normName(student?.ism);
  const fam = normName(student?.familiya);
  if (!ism || !fam) return false;
  const direct = `${ism} ${fam}`;
  const reversed = `${fam} ${ism}`;
  if (p === direct || p === reversed) return true;
  // O'rta ism qo'shilgan bo'lsa ham qabul qilamiz — barcha bo'laklar ism/familiyada bo'lsin
  const parts = p.split(' ').filter((t) => t.length > 1);
  if (parts.length < 2) return false;
  return parts.every((t) => direct.includes(t)) && parts.length <= 4;
}

function teacherCanManage(u, midterm) {
  if (!u || !midterm) return false;
  if (!['teacher', 'admin'].includes(u.role)) return false;
  return u.role === 'admin' || midterm.ownerId === u.safeKey;
}

function teacherOwnsGroup(u, g) {
  if (!u || !g) return false;
  if (!['teacher', 'admin'].includes(u.role)) return false;
  if (u.role === 'admin') return true;
  return !!g.teacherId && (g.teacherId === u.safeKey || g.teacherId === u.username);
}

/** O'qituvchi paneli uchun umumiy kontekst (sidebar + tarjima). */
function shellCtx(role) {
  return {
    role,
    active: '/user/midterm',
    navItems: ROLE_NAV[role] || ROLE_NAV.teacher,
    fullCopy: AUTH_COPY.uz,
    copy: { sidebar: AUTH_COPY.uz.sidebar, header: AUTH_COPY.uz.header },
  };
}

function calcScore10(correct, total) {
  const t = Number(total) || 0;
  if (t <= 0) return 0;
  const c = Math.max(0, Math.min(t, Number(correct) || 0));
  // Masalan: 20/40 -> 5, 30/40 -> 7.5, 40/40 -> 10
  return Math.round((c / t) * 100) / 10;
}

function attemptSummary(attempts) {
  const list = Object.values(attempts || {}).filter(Boolean);
  const closed = list.filter((a) => a.submitted);
  // Diskvalifikatsiya qilingan urinishlar o'rtachaga kirmaydi (natija hisobga olinmaydi).
  const counted = closed.filter((a) => !a.disqualified && a.percent !== null && a.percent !== undefined);
  const avg = counted.length ? Math.round(counted.reduce((s, a) => s + (Number(a.percent) || 0), 0) / counted.length) : null;
  const avgScore10 = counted.length
    ? Math.round((counted.reduce((s, a) => s + (a.score10 != null ? Number(a.score10) : calcScore10(a.correct, a.total)), 0) / counted.length) * 10) / 10
    : null;
  return { total: list.length, submitted: closed.length, avg, avgScore10 };
}

function midtermGroupIds(mid) {
  if (Array.isArray(mid?.groupIds) && mid.groupIds.length) {
    return [...new Set(mid.groupIds.map((g) => clean(g, 120)).filter(Boolean))];
  }
  const single = clean(mid?.groupId, 120);
  return single ? [single] : [];
}

function midtermGroupList(mid, groupsMap = {}) {
  const ids = midtermGroupIds(mid);
  const savedMap = new Map(
    (Array.isArray(mid?.groups) ? mid.groups : [])
      .filter((g) => g && g.id)
      .map((g) => [String(g.id), String(g.title || g.id)])
  );
  return ids.map((gid) => ({
    id: gid,
    title: groupsMap[gid]?.title || savedMap.get(gid) || (ids.length === 1 && mid?.groupTitle ? String(mid.groupTitle) : gid),
  }));
}

function clampBreakEvery(v) {
  const n = Math.round(Number(v) || 0);
  if (n <= 0) return 0;
  return Math.max(5, Math.min(50, n));
}

function clampBreakSeconds(v, breakEvery) {
  if (!breakEvery || breakEvery <= 0) return 0;
  const n = Math.round(Number(v) || 120);
  return Math.max(30, Math.min(600, n));
}

function countScheduledBreaks(questionCount, breakEvery) {
  if (!breakEvery || breakEvery <= 0 || questionCount <= breakEvery) return 0;
  return Math.floor((questionCount - 1) / breakEvery);
}

/**
 * 200 talik (yoki istalgan) test bankidan savollarni barcha talabalar orasida
 * teng taqsimlaydi: eng kam tushgan savollar birinchi tanlanadi, variantlar (A-D)
 * aralashtirilmaydi, savollar tartibi esa har talabaga alohida crypto-random bo'ladi.
 */
function selectBalancedQuestions(bankIndices, want, existingAttemptsMap, currentToken = '') {
  const usage = new Map();
  Object.values(existingAttemptsMap || {}).forEach((a) => {
    if (!a || (currentToken && a.token === currentToken) || !Array.isArray(a.qOrder)) return;
    a.qOrder.forEach((idx) => {
      const n = Number(idx);
      if (Number.isInteger(n)) usage.set(n, (usage.get(n) || 0) + 1);
    });
  });
  const candidates = shuffleCopy(bankIndices);
  candidates.sort((a, b) => (usage.get(a) || 0) - (usage.get(b) || 0));
  const chosen = candidates.slice(0, want);
  return shuffleCopy(chosen);
}

/**
 * Ilovadan chiqib qayta boshlanganda (1-2-marta) oldingi javoblar 0 qilinadi va
 * iloji boricha avval tushmagan yangi tasodifiy savollar tanlanadi (A-D variantlar aralashtirilmaydi).
 */
function selectFreshRestartQuestions(bankIndices, want, existingAttemptsMap, prevOrder = [], currentToken = '') {
  const prevSet = new Set((prevOrder || []).map((n) => Number(n)));
  const unseen = bankIndices.filter((i) => !prevSet.has(Number(i)));
  const seen = bankIndices.filter((i) => prevSet.has(Number(i)));

  if (unseen.length >= want) {
    return selectBalancedQuestions(unseen, want, existingAttemptsMap, currentToken);
  }
  if (unseen.length > 0) {
    const rest = selectBalancedQuestions(seen, want - unseen.length, existingAttemptsMap, currentToken);
    return shuffleCopy([...shuffleCopy(unseen), ...rest]);
  }
  const fresh = shuffleCopy(bankIndices.slice(0, want));
  if (fresh.length > 1 && Array.isArray(prevOrder) && fresh.every((v, idx) => Number(v) === Number(prevOrder[idx]))) {
    [fresh[0], fresh[1]] = [fresh[1], fresh[0]];
  }
  return fresh;
}

// ══════════════════════════════════════════════════════════════════
// 1. O'qituvchi boshqaruv sahifasi
// ══════════════════════════════════════════════════════════════════
router.get('/user/midterm', requireAuth, async (req, res) => {
  const user = req.session.user;
  if (!['teacher', 'admin'].includes(user.role)) {
    return res.status(403).render('error', { title: '403', message: 'Bu bo\'lim faqat o\'qituvchilar uchun', status: 403 });
  }
  try {
    const [testsSnap, groupsSnap, studentsSnap, midSnap, attemptsSnap, pubList] = await Promise.all([
      fb.get(`users/${user.safeKey}/tests`),
      fb.get('groups'),
      fb.get('students'),
      fb.get('midterms'),
      fb.get('midterm_attempts'),
      listAccessiblePublicTests(user, { excludeSelf: true }),
    ]);

    const testsMap = testsSnap.exists() ? testsSnap.val() || {} : {};
    const tests = Object.entries(testsMap)
      .map(([key, t]) => ({
        key,
        name: t?.name || key,
        count: Array.isArray(t?.questions) ? t.questions.length : 0,
        isPublic: !!t?.isPublic,
      }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'uz'));

    // Boshqa ustozlar ommaviy qilgan testlar (talaba ommaviy testlari BU YERGA TUSHMAYDI)
    const sharedTests = (await Promise.all((pubList || []).map(async (p) => {
      if (!p || !p.authorUid || !p.testKey) return null;
      try {
        const tSnap = await fb.get(`users/${p.authorUid}/tests/${p.testKey}`);
        if (!tSnap.exists()) return null;
        const tVal = tSnap.val() || {};
        if (tVal.isPublic !== true) return null;
        const cnt = Array.isArray(tVal.questions) ? tVal.questions.length : 0;
        if (!cnt) return null;
        return {
          value: `pub:${p.authorUid}__${p.testKey}`,
          key: p.testKey,
          ownerId: p.authorUid,
          authorName: p.authorName || p.authorUid,
          name: tVal.name || p.name || p.testKey,
          count: cnt,
        };
      } catch (_) {
        return null;
      }
    }))).filter(Boolean);
    sharedTests.sort((a, b) => String(a.name).localeCompare(String(b.name), 'uz'));

    const students = studentsSnap.exists() ? studentsSnap.val() || {} : {};
    const perGroup = {};
    Object.values(students).forEach((s) => {
      if (s && s.group_id) perGroup[s.group_id] = (perGroup[s.group_id] || 0) + 1;
    });

    const groupsRaw = groupsSnap.exists() ? groupsSnap.val() || {} : {};
    const groups = Object.entries(groupsRaw)
      .filter(([, g]) => teacherOwnsGroup(user, g))
      .map(([id, g]) => ({
        id,
        title: g.title || id,
        kurs: g.kurs || '',
        yonalish: g.yonalish || '',
        studentCount: perGroup[id] || 0,
      }))
      .sort((a, b) => String(a.title).localeCompare(String(b.title), 'uz'));

    const attemptsAll = attemptsSnap.exists() ? attemptsSnap.val() || {} : {};
    const midterms = Object.entries(midSnap.exists() ? midSnap.val() || {} : {})
      .filter(([, m]) => m && teacherCanManage(user, m))
      .map(([id, m]) => {
        const groupsList = midtermGroupList(m, groupsRaw);
        const groupTitle = groupsList.map((g) => g.title).join(', ') || m.groupTitle || '';
        const isOwnTest = !m.testOwnerId || m.testOwnerId === user.safeKey;
        const testIsPublic = isOwnTest ? !!testsMap[m.testKey]?.isPublic : true;
        return {
          id,
          ...m,
          groupsList,
          groupTitle,
          isOwnTest,
          testIsPublic,
          summary: attemptSummary(attemptsAll[id]),
          disqualifiedCount: Object.values(attemptsAll[id] || {}).filter((a) => a && a.disqualified).length,
        };
      })
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    res.render('user/midterm', {
      title: 'Oraliq nazorat — Deborah',
      username: user.username,
      user,
      ...shellCtx(user.role),
      tests,
      sharedTests,
      groups,
      midterms,
      // Testlarim sahifasidan "Oraliq nazoratga biriktirish" havolasi shu testni tanlab keladi.
      preselectTest: typeof req.query.test === 'string' ? req.query.test : '',
      now: Date.now(),
      csrfToken: res.locals.csrfToken || req.session.csrfToken || '',
    });
  } catch (err) {
    console.error('[MIDTERM] panel error:', err);
    res.status(500).render('error', { title: '500', message: 'Server xatosi', status: 500 });
  }
});

// ── POST /user/api/midterm/create ──
router.post('/user/api/midterm/create', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    if (!['teacher', 'admin'].includes(user.role)) return res.status(403).json({ ok: false, error: 'forbidden' });
    const body = req.body || {};

    const rawTestKey = clean(body.testKey, 200);
    let testKey = '';
    let testOwnerId = user.safeKey;
    let test = null;
    if (rawTestKey.startsWith('pub:')) {
      const sepIdx = rawTestKey.indexOf('__', 4);
      const pubOwner = sepIdx > 4 ? rawTestKey.slice(4, sepIdx) : '';
      const pubKey = sepIdx > 4 ? rawTestKey.slice(sepIdx + 2) : '';
      const found = await findAccessiblePublicTest(user, pubKey, { authorUid: pubOwner });
      if (!found) {
        return res.status(404).json({ ok: false, error: 'test_not_found', message: 'Ommaviy test topilmadi yoki ruxsat yo\'q' });
      }
      testOwnerId = found.ownerUid;
      testKey = found.testKey;
      test = found.test || {};
    } else {
      testKey = clean(rawTestKey, 64);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(testKey)) return res.status(400).json({ ok: false, error: 'test_required', message: 'Testni tanlang' });
      const testSnap = await fb.get(`users/${user.safeKey}/tests/${testKey}`);
      if (!testSnap.exists()) return res.status(404).json({ ok: false, error: 'test_not_found', message: 'Test topilmadi' });
      test = testSnap.val() || {};
      if (body.makePublic === true) {
        await fb.update(`users/${user.safeKey}/tests/${testKey}`, { isPublic: true, publicScope: 'teacher' });
        await fb.set(`public_tests/${user.safeKey}__${testKey}`, {
          name: test.name || 'Test',
          authorName: user.username || user.safeKey,
          authorUid: user.safeKey,
          authorRole: user.role || 'teacher',
          publicScope: 'teacher',
          testKey,
          count: Array.isArray(test.questions) ? test.questions.length : (test.count || 0),
          created: Date.now(),
        });
      }
    }

    const rawGroupIds = Array.isArray(body.groupIds)
      ? body.groupIds
      : (body.groupId ? [body.groupId] : []);
    const groupIds = [...new Set(rawGroupIds.map((g) => clean(g, 120)).filter(Boolean))].slice(0, 30);
    if (!groupIds.length) return res.status(400).json({ ok: false, error: 'group_required', message: 'Kamida bitta guruhni tanlang' });
    const groupsSnap = await fb.get('groups');
    const allGroups = groupsSnap.exists() ? groupsSnap.val() || {} : {};
    const resolvedGroups = [];
    for (const gid of groupIds) {
      const g = allGroups[gid];
      if (!g) return res.status(404).json({ ok: false, error: 'group_not_found', message: `Guruh topilmadi: ${gid}` });
      if (!teacherOwnsGroup(user, g)) {
        return res.status(403).json({ ok: false, error: 'group_forbidden', message: `«${g.title || gid}» guruhi sizga biriktirilmagan` });
      }
      resolvedGroups.push({ id: gid, title: String(g.title || gid) });
    }

    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ ok: false, error: 'location_required', message: 'Hudud markazini belgilang (joriy joylashuv yoki koordinata)' });
    }

    const radiusM = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, Math.round(Number(body.radiusM) || 150)));

    // O'qituvchi belgilaydi: nechta savol beriladi, har savolga vaqt, mini-tanaffus va kirish oynasi (1 para = 80 min).
    const bankQuestions = Array.isArray(test.questions) ? test.questions.length : 0;
    const rawSec = Number(body.secondsPerQuestion);
    const perQuestionSec = clampSecPerQ(
      Number.isFinite(rawSec) && rawSec > 0
        ? rawSec
        : Math.round((Number(body.minutesPerQuestion) || 1) * 60)
    );
    const questionCount = Math.max(
      1,
      Math.min(MAX_QUESTIONS_PER_ATTEMPT, bankQuestions, Math.round(Number(body.questionCount) || bankQuestions || 1))
    );
    const breakEvery = clampBreakEvery(body.breakEvery);
    const breakSeconds = clampBreakSeconds(body.breakSeconds, breakEvery);
    const numBreaks = countScheduledBreaks(questionCount, breakEvery);
    const examDurationMin = Math.max(1, Math.ceil((questionCount * perQuestionSec + numBreaks * breakSeconds) / 60));
    const rawOpenMin = Math.round(Number(body.openMinutes) || 80);
    const durationMin = Math.max(Math.max(15, examDurationMin), Math.min(1440, rawOpenMin));

    // Kod unikalligi
    let code = '';
    for (let i = 0; i < 12; i += 1) {
      const c = newCode();
      const snap = await fb.get(`midterm_codes/${c}`);
      if (!snap.exists()) { code = c; break; }
    }
    if (!code) return res.status(500).json({ ok: false, error: 'code_failed', message: 'Kod yaratilmadi — qayta urinib ko\'ring' });

    const id = newId();
    const now = Date.now();
    const title = clean(body.title, 120) || String(test.name || 'Oraliq nazorat');
    const activateNow = body.activateNow === true;
    const doc = {
      id,
      title,
      code,
      testKey,
      testOwnerId,
      testName: String(test.name || 'Test'),
      bankQuestionCount: bankQuestions,
      // Har bir talabaga shu sondagi balanslangan savollar tushadi (variantlar aralashtirilmaydi).
      questionCount,
      secondsPerQuestion: perQuestionSec,
      minutesPerQuestion: +(perQuestionSec / 60).toFixed(2),
      breakEvery,
      breakSeconds,
      examDurationMin,
      ownerId: user.safeKey,
      ownerName: user.username,
      groupId: resolvedGroups[0].id,
      groupTitle: resolvedGroups.map((g) => g.title).join(', '),
      groupIds: resolvedGroups.map((g) => g.id),
      groups: resolvedGroups,
      center: { lat, lng },
      radiusM,
      opensAt: activateNow ? now : 0,
      closesAt: activateNow ? (now + durationMin * 60 * 1000) : 0,
      durationMin,
      status: activateNow ? 'open' : 'draft',
      createdAt: now,
    };

    await fb.set(`midterms/${id}`, doc);
    await fb.set(`midterm_codes/${code}`, id);

    return res.json({
      ok: true,
      id,
      code,
      status: doc.status,
      liveUrl: `/user/midterm/${encodeURIComponent(id)}/live`,
      joinUrl: `/midterm?code=${code}`,
    });
  } catch (err) {
    console.error('[MIDTERM] create error:', err);
    return res.status(500).json({ ok: false, error: 'server', message: 'Server xatosi' });
  }
});

// ── POST /user/api/midterm/:id/activate — Saqlangan nazoratni faollashtirish (Active qilish) ──
router.post('/user/api/midterm/:id/activate', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const id = clean(req.params.id, 120);
    const snap = await fb.get(`midterms/${id}`);
    if (!snap.exists()) return res.status(404).json({ ok: false, error: 'not_found', message: 'Nazorat topilmadi' });
    const mid = snap.val() || {};
    if (!teacherCanManage(user, mid)) return res.status(403).json({ ok: false, error: 'forbidden' });

    const now = Date.now();
    const openWindowMin = Math.max(15, Math.min(1440, Number(mid.durationMin) || 60));
    const closesAt = now + openWindowMin * 60 * 1000;
    await fb.update(`midterms/${id}`, {
      status: 'open',
      opensAt: now,
      closesAt,
      activatedAt: now,
    });
    return res.json({
      ok: true,
      id,
      code: mid.code,
      status: 'open',
      opensAt: now,
      closesAt,
      liveUrl: `/user/midterm/${encodeURIComponent(id)}/live`,
      joinUrl: `/midterm?code=${mid.code}`,
    });
  } catch (err) {
    console.error('[MIDTERM] activate error:', err);
    return res.status(500).json({ ok: false, error: 'server', message: 'Server xatosi' });
  }
});

// ── GET /user/midterm/:id/live — Cast uslubidagi jonli proyektor sahifasi + QR kod ──
router.get('/user/midterm/:id/live', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const id = clean(req.params.id, 120);
    const snap = await fb.get(`midterms/${id}`);
    if (!snap.exists()) {
      return res.status(404).render('error', { title: '404', message: 'Nazorat topilmadi', status: 404 });
    }
    const mid = snap.val() || {};
    if (!teacherCanManage(user, mid)) {
      return res.status(403).render('error', { title: '403', message: 'Ruxsat yo\'q', status: 403 });
    }
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const host = req.get('host') || 'localhost:3000';
    const joinPath = `/midterm?code=${encodeURIComponent(mid.code || '')}`;
    const fullJoinUrl = `${proto}://${host}${joinPath}`;
    const qr = await generateQrDataUrl(fullJoinUrl);

    return res.render('midterm/live', {
      title: `${mid.title || 'Oraliq nazorat'} — Jonli ekran`,
      mid: { id, ...mid },
      midtermId: id,
      qr,
      joinUrl: joinPath,
      fullJoinUrl,
      csrfToken: res.locals.csrfToken || req.session.csrfToken || '',
    });
  } catch (err) {
    console.error('[MIDTERM] live page error:', err);
    return res.status(500).render('error', { title: '500', message: 'Server xatosi', status: 500 });
  }
});

// ── POST /user/api/midterm/:id/close ──
router.post('/user/api/midterm/:id/close', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const id = clean(req.params.id, 120);
    const snap = await fb.get(`midterms/${id}`);
    if (!snap.exists()) return res.status(404).json({ ok: false, error: 'not_found' });
    const mid = snap.val() || {};
    if (!teacherCanManage(user, mid)) return res.status(403).json({ ok: false, error: 'forbidden' });
    await fb.update(`midterms/${id}`, { status: 'closed', closedAt: Date.now() });
    // Hali topshirmagan (boshlangan, ayniqsa chiqib ketgan) urinishlarni yakunlaymiz
    const attSnap = await fb.get(`midterm_attempts/${id}`).catch(() => null);
    const atts = attSnap && attSnap.exists() ? (attSnap.val() || {}) : {};
    for (const [tok, a] of Object.entries(atts)) {
      if (a && a.startedAt && !a.submitted) {
        await finalizeAttempt(id, tok, { ...mid, id }, a).catch(() => {});
      }
    }
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'server' });
  }
});

// ── POST /user/api/midterm/:id/delete ──
router.post('/user/api/midterm/:id/delete', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const id = clean(req.params.id, 120);
    const snap = await fb.get(`midterms/${id}`);
    if (!snap.exists()) return res.status(404).json({ ok: false, error: 'not_found' });
    const mid = snap.val() || {};
    if (!teacherCanManage(user, mid)) return res.status(403).json({ ok: false, error: 'forbidden' });
    if (mid.code) await fb.remove(`midterm_codes/${mid.code}`).catch(() => {});
    await fb.remove(`midterms/${id}`).catch(() => {});
    await fb.remove(`midterm_attempts/${id}`).catch(() => {});
    await fb.remove(`midterm_bonus/${id}`).catch(() => {});
    await syncStudentCastBonuses().catch(() => {});
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'server' });
  }
});

// ── GET /user/api/midterm/:id/results ──
router.get('/user/api/midterm/:id/results', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const id = clean(req.params.id, 120);
    const snap = await fb.get(`midterms/${id}`);
    if (!snap.exists()) return res.status(404).json({ ok: false, error: 'not_found' });
    const mid = snap.val() || {};
    if (!teacherCanManage(user, mid)) return res.status(403).json({ ok: false, error: 'forbidden' });

    let [attemptsSnap, groupsSnap] = await Promise.all([
      fb.get(`midterm_attempts/${id}`),
      fb.get('groups').catch(() => null),
    ]);
    let attemptsMap = attemptsSnap.exists() ? attemptsSnap.val() || {} : {};
    const groupsMap = groupsSnap && groupsSnap.exists() ? groupsSnap.val() || {} : {};
    const groupsList = midtermGroupList(mid, groupsMap);
    const groupTitleById = new Map(groupsList.map((g) => [g.id, g.title]));
    const resolveAttemptGroup = (a) => {
      const gid = a?.groupId || mid.groupId || '';
      const gtitle = a?.groupTitle || groupsMap[gid]?.title || groupTitleById.get(gid) || (groupsList.length === 1 ? groupsList[0].title : gid);
      return { groupId: gid, groupTitle: gtitle };
    };

    const now = Date.now();
    let reconciledAny = false;
    for (const [tok, a] of Object.entries(attemptsMap)) {
      if (a && !a.submitted && a.startedAt && a.deadline && now > Number(a.deadline) + 3000) {
        await finalizeAttempt(id, tok, { ...mid, id }, a).catch(() => {});
        reconciledAny = true;
      }
    }
    if (reconciledAny) {
      attemptsSnap = await fb.get(`midterm_attempts/${id}`);
      attemptsMap = attemptsSnap.exists() ? attemptsSnap.val() || {} : {};
    }

    const list = Object.values(attemptsMap)
      .filter(Boolean)
      .map((a) => {
        const isDq = !!a.disqualified;
        const plannedTotal = a.total ?? (Array.isArray(a.qOrder) ? a.qOrder.length : (Number(mid.questionCount) || null));
        const grp = resolveAttemptGroup(a);
        const correct = isDq ? null : (a.submitted ? (Number(a.correct) || 0) : null);
        const percent = isDq ? null : (a.submitted ? (Number(a.percent) || 0) : null);
        const score10 = isDq
          ? null
          : (a.submitted ? (a.score10 != null ? Number(a.score10) : calcScore10(correct, plannedTotal)) : null);
        return {
          name: a.name || '—',
          groupId: grp.groupId,
          groupTitle: grp.groupTitle,
          submitted: !!a.submitted,
          disqualified: isDq,
          zeroed: !!a.zeroed,
          reason: a.reason || '',
          exits: Number(a.exits) || 0,
          restarts: Number(a.restarts ?? a.exits) || 0,
          maxExits: MAX_EXITS,
          percent,
          correct,
          score10,
          total: plannedTotal,
          joinedAt: a.joinedAt || 0,
          submittedAt: a.submittedAt || 0,
          distance: a.distance ?? null,
        };
      })
      .sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0));

    const feedback = await listFeedback({ scope: 'midterm', refId: id }).catch(() => []);
    const scoreboard = buildMidtermScoreboard(attemptsMap, resolveAttemptGroup);
    // Oraliq nazoratda +7 shohsupa bonusi berilmaydi (faqat kundalik Cast'larda)
    return res.json({
      ok: true,
      status: mid.status || 'draft',
      opensAt: mid.opensAt || 0,
      closesAt: mid.closesAt || 0,
      code: mid.code || '',
      groups: groupsList,
      groupTitle: groupsList.map((g) => g.title).join(', ') || mid.groupTitle || '',
      breakEvery: Number(mid.breakEvery) || 0,
      breakSeconds: Number(mid.breakSeconds) || 0,
      attempts: list,
      summary: attemptSummary(attemptsMap),
      scoreboard,
      bonus: [],
      feedback,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'server' });
  }
});

// ══════════════════════════════════════════════════════════════════
// 2. Talaba: kod + ism + joylashuv
// ══════════════════════════════════════════════════════════════════
router.get('/midterm', (req, res) => {
  const u = req.session?.user || null;
  const prefillName = u ? (u.displayName || u.name || u.username || '') : '';
  res.render('midterm/join', {
    title: 'Oraliq nazorat — Deborah',
    code: clean(req.query.code, 8).toUpperCase(),
    prefillName,
    csrfToken: res.locals.csrfToken || '',
  });
});

router.post('/api/midterm/join', async (req, res) => {
  try {
    if (joinLimited(req.ip || 'unknown')) {
      return res.status(429).json({ ok: false, error: 'rate_limited', message: 'Juda ko\'p urinish — bir daqiqadan keyin qayta urinib ko\'ring' });
    }
    const body = req.body || {};
    const code = clean(body.code, 8).toUpperCase();
    const name = clean(body.name, 80);
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    const accuracy = Math.max(0, Math.min(100000, Number(body.accuracy) || 0));

    if (!/^[A-Z0-9]{4,8}$/.test(code)) {
      return res.status(400).json({ ok: false, error: 'invalid_code', message: 'Nazorat kodini kiriting (masalan A7K2P9)' });
    }
    if (name.length < 3) {
      return res.status(400).json({ ok: false, error: 'name_required', message: 'Ism va familiyani to\'liq kiriting' });
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ ok: false, error: 'location_required', message: 'Joylashuvni aniqlab bo\'lmadi — GPS ruxsatini bering' });
    }

    const codeSnap = await fb.get(`midterm_codes/${code}`);
    if (!codeSnap.exists()) {
      return res.status(404).json({ ok: false, error: 'not_found', message: 'Bunday kod bilan oraliq nazorat topilmadi' });
    }
    const midtermId = String(codeSnap.val() || '');
    const midSnap = await fb.get(`midterms/${midtermId}`);
    if (!midSnap.exists()) {
      return res.status(404).json({ ok: false, error: 'not_found', message: 'Nazorat topilmadi' });
    }
    const mid = midSnap.val() || {};
    const now = Date.now();

    if (mid.status === 'draft') {
      return res.status(403).json({ ok: false, error: 'not_active', message: 'Nazorat hali faollashtirilmagan — o\'qituvchi boshlashini kuting' });
    }
    if (mid.status !== 'open') {
      return res.status(403).json({ ok: false, error: 'closed', message: 'Bu nazorat yopilgan' });
    }
    if (mid.opensAt && now < mid.opensAt) {
      return res.status(403).json({ ok: false, error: 'not_started', message: 'Nazorat hali boshlanmagan' });
    }
    if (mid.closesAt && now > mid.closesAt) {
      return res.status(403).json({ ok: false, error: 'closed', message: 'Nazorat vaqti tugagan' });
    }

    // Guruh ro'yxati — faqat nazoratga biriktirilgan guruhlar talabalari (potok qo'llab-quvvatlanadi)
    const allowedGroupIds = midtermGroupIds(mid);
    const requestedGroupId = clean(body.groupId, 120);
    const [studentsSnap, groupsSnap] = await Promise.all([
      fb.get('students'),
      fb.get('groups').catch(() => null),
    ]);
    const students = studentsSnap.exists() ? studentsSnap.val() || {} : {};
    const groupsMap = groupsSnap && groupsSnap.exists() ? groupsSnap.val() || {} : {};
    const groupStudents = Object.entries(students)
      .filter(([, s]) => s && allowedGroupIds.includes(s.group_id))
      .map(([id, s]) => ({ id, ...s }));

    let matched = groupStudents.filter((s) => nameMatches(name, s));
    if (requestedGroupId) {
      matched = matched.filter((s) => s.group_id === requestedGroupId);
    }
    if (!matched.length) {
      return res.status(403).json({
        ok: false,
        error: 'not_in_group',
        message: 'Siz bu guruhga biriktirilmagan ekansiz — ism-familiyani guruh ro\'yxatidagidek kiriting yoki o\'qituvchiga murojaat qiling',
      });
    }
    const distinctGroupIds = [...new Set(matched.map((s) => s.group_id).filter(Boolean))];
    if (!requestedGroupId && distinctGroupIds.length > 1) {
      const ambiguousGroups = distinctGroupIds.map((gid) => ({
        id: gid,
        title: groupsMap[gid]?.title || gid,
      }));
      return res.status(409).json({
        ok: false,
        error: 'ambiguous_group',
        groups: ambiguousGroups,
        message: "Ism-familiyangiz bir nechta guruhda topildi — ro'yxatdan o'z guruhingizni tanlang",
      });
    }
    const student = matched[0];
    const studentGroupTitle = groupsMap[student.group_id]?.title || student.guruh || (allowedGroupIds.length === 1 ? (mid.groupTitle || student.group_id) : student.group_id);

    // Geofence: faqat belgilangan hudud
    const center = mid.center || {};
    const distance = Math.round(haversineM(Number(center.lat), Number(center.lng), lat, lng));
    const radius = Math.max(MIN_RADIUS_M, Number(mid.radiusM) || 150);
    if (distance > radius) {
      return res.status(403).json({
        ok: false,
        error: 'out_of_area',
        message: `Siz belgilangan hududdan tashqaridasiz (${distance} m, ruxsat ${radius} m). Auditoriyaga yaqinlashib qayta urinib ko'ring.`,
        distance,
        radius,
      });
    }

    // Urinish: bir talaba = bitta urinish (topshirilgan bo'lsa qayta kirish yo'q)
    const attemptsSnap = await fb.get(`midterm_attempts/${midtermId}`);
    const attempts = attemptsSnap.exists() ? attemptsSnap.val() || {} : {};
    const existing = Object.entries(attempts).find(([, a]) => a && a.studentId === student.id);
    if (existing && (existing[1].submitted || existing[1].disqualified)) {
      return res.status(409).json({ ok: false, error: 'already_submitted', message: 'Siz bu nazoratni allaqachon topshirgansiz' });
    }

    const token = existing ? existing[0] : crypto.randomBytes(16).toString('hex');
    if (existing) {
      // Mavjud urinish ustidan yozmaymiz — qOrder, qIndex, qDeadline va javoblar saqlanadi!
      await fb.update(`midterm_attempts/${midtermId}/${token}`, {
        groupId: existing[1].groupId || student.group_id,
        groupTitle: existing[1].groupTitle || studentGroupTitle,
        lastJoinAt: now,
        lat,
        lng,
        accuracy,
        distance,
        ip: req.ip || '',
      });
    } else {
      const attempt = {
        token,
        studentId: student.id,
        name: `${student.ism || ''} ${student.familiya || ''}`.trim(),
        groupId: student.group_id,
        groupTitle: studentGroupTitle,
        joinedAt: now,
        lat,
        lng,
        accuracy,
        distance,
        ip: req.ip || '',
        submitted: false,
        startedAt: 0,
        deadline: 0,
        exits: 0,
        answers: {},
        disqualified: false,
        zeroed: false,
      };
      await fb.set(`midterm_attempts/${midtermId}/${token}`, attempt);
    }

    return res.json({
      ok: true,
      url: `/midterm/exam/${encodeURIComponent(midtermId)}/${token}`,
      title: mid.title || 'Oraliq nazorat',
      distance,
      radius,
    });
  } catch (err) {
    console.error('[MIDTERM] join error:', err);
    return res.status(500).json({ ok: false, error: 'server', message: 'Server xatosi — qayta urinib ko\'ring' });
  }
});

// ══════════════════════════════════════════════════════════════════
// 3. Imtihon sahifasi va baholash
// ══════════════════════════════════════════════════════════════════
const EXAM_TYPES = ['single_choice', 'true_false', 'multiple_select', 'short_answer'];

function buildExamQuestions(questions) {
  const out = [];
  (questions || []).forEach((q, index) => {
    const meta = practiceOptionMeta(q);
    const type = EXAM_TYPES.includes(q?.type) ? q.type : 'single_choice';
    const text = String(q?.text || '').trim();
    if (!text) return;
    if (type === 'short_answer') {
      out.push({ index, text, type, options: [] });
      return;
    }
    if (meta.texts.filter((t) => String(t).trim()).length < 2) return;
    out.push({ index, text, type, options: meta.texts });
  });
  return out;
}

async function loadAttempt(midtermId, token) {
  const [midSnap, attSnap] = await Promise.all([
    fb.get(`midterms/${midtermId}`),
    fb.get(`midterm_attempts/${midtermId}/${token}`),
  ]);
  if (!midSnap.exists() || !attSnap.exists()) return null;
  return { mid: midSnap.val() || {}, attempt: attSnap.val() || {} };
}

/** Faqat imtihonda ko'rsatilgan savollarga tegishli, xavfsiz javoblar (kanonik original indeksga aylantiriladi). */
function sanitizeAnswers(raw, exam, attempt = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  exam.forEach((eq) => {
    let v = src[eq.index] !== undefined ? src[eq.index] : src[String(eq.index)];
    if (v === undefined && Array.isArray(raw)) {
      const found = raw.find((item) => item && Number(item.index) === Number(eq.index));
      if (found) v = found.answer !== undefined ? found.answer : found.value;
    }
    if (v === undefined || v === null) return;
    const perm = attempt ? getQuestionOptOrder(attempt, eq) : null;
    const cleaned = sanitizeSingle(eq, v, perm);
    if (cleaned !== undefined) out[eq.index] = cleaned;
  });
  return out;
}

/** Javoblarni baholash (submit va diskvalifikatsiya uchun umumiy). */
function gradeAnswers(questions, exam, answers) {
  const given = answers && typeof answers === 'object' ? answers : {};
  let correct = 0;
  const detail = exam.map((eq) => {
    const meta = practiceOptionMeta(questions[eq.index]);
    const value = given[eq.index];
    let ok = false;
    if (eq.type === 'short_answer') {
      const norm = String(value == null ? '' : value)
        .replace(/[‘’ʼʻ`´]/g, "'")
        .toLowerCase()
        .trim()
        .replace(/\s+/g, ' ');
      const accepted = String(meta.shortAnswer || '')
        .split('|')
        .map((a) => a.replace(/[‘’ʼʻ`´]/g, "'").toLowerCase().trim().replace(/\s+/g, ' '))
        .filter(Boolean);
      ok = !!norm && accepted.includes(norm);
    } else if (eq.type === 'multiple_select') {
      const have = Array.isArray(value)
        ? [...new Set(value.map((v) => Math.floor(+v)).filter((v) => Number.isInteger(v)))].sort((a, b) => a - b)
        : [];
      const want = [...meta.correctMulti].sort((a, b) => a - b);
      ok = want.length > 0 && want.length === have.length && want.every((v, i) => v === have[i]);
    } else {
      ok = Number.isInteger(+value) && Number(value) === meta.correctIdx;
    }
    if (ok) correct += 1;
    return { index: eq.index, ok };
  });
  const total = exam.length;
  return { correct, total, percent: total ? Math.round((correct / total) * 100) : 0, detail };
}

/** Imtihon savollarini midterm hujjatidan yuklash. */
async function loadExam(mid) {
  const testSnap = await fb.get(`users/${mid.testOwnerId || mid.ownerId}/tests/${mid.testKey}`);
  if (!testSnap.exists()) return null;
  const test = testSnap.val() || {};
  const questions = Array.isArray(test.questions) ? test.questions : [];
  const exam = buildExamQuestions(questions);
  return { questions, exam };
}

// ── Oraliq nazoratda shohsupa (+7) bonusi BERILMAYDI — faqat haqiqiy ballar tartibi ──
function buildMidtermScoreboard(attemptsObj, resolveGroup) {
  return Object.values(attemptsObj || {})
    .filter((a) => a && a.submitted && !a.disqualified)
    .sort((a, b) => (Number(b.correct) || 0) - (Number(a.correct) || 0)
      || (Number(b.percent) || 0) - (Number(a.percent) || 0)
      || (Number(a.submittedAt) || 0) - (Number(b.submittedAt) || 0))
    .map((a, i) => {
      const grp = typeof resolveGroup === 'function'
        ? resolveGroup(a)
        : { groupId: a.groupId || '', groupTitle: a.groupTitle || '' };
      const correct = Number(a.correct) || 0;
      const total = Number(a.total) || 0;
      const percent = Number(a.percent) || 0;
      return {
        rank: i + 1,
        studentId: a.studentId || '',
        name: a.name || '—',
        groupId: grp.groupId,
        groupTitle: grp.groupTitle,
        correct,
        total,
        percent,
        score10: a.score10 != null ? Number(a.score10) : calcScore10(correct, total),
      };
    });
}

function attemptDeadline(mid, attempt) {
  const fromAttempt = Number(attempt && attempt.deadline) || 0;
  if (fromAttempt) return fromAttempt;
  return Number(mid && mid.closesAt) || 0;
}

function clampSecPerQ(value) {
  const n = Math.round(Number(value) || 60);
  return Math.max(MIN_SEC_PER_Q, Math.min(MAX_SEC_PER_Q, n));
}

/** Fisher–Yates — crypto bilan aralashtirish (har talabaga har xil tartib). */
function shuffleCopy(arr) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = crypto.randomBytes(2).readUInt16BE(0) % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function isValidPerm(perm, len) {
  if (!Array.isArray(perm) || perm.length !== len) return false;
  const seen = new Set();
  for (let i = 0; i < len; i += 1) {
    const n = Number(perm[i]);
    if (!Number.isInteger(n) || n < 0 || n >= len || seen.has(n)) return false;
    seen.add(n);
  }
  return seen.size === len;
}

function deterministicPerm(len, seedStr) {
  const arr = Array.from({ length: len }, (_, i) => i);
  const hash = crypto.createHash('sha256').update(String(seedStr || '')).digest();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const val = hash.readUInt16BE((i * 2) % (hash.length - 1));
    const j = val % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Har bir talaba va har bir savol uchun A-D variantlar o'rnini crypto-random
 * aralashtiradi; oldingi urinish/talabalardagi tartib qaytarilmasligini afzal ko'radi.
 * Variantlarning original indekslari saqlanadi, shuning uchun to'g'ri javob ko'chib yuradi.
 */
function buildAttemptOptOrder(exam, order, existingAttemptsMap = {}, prevOptOrder = {}, currentToken = '') {
  const out = {};
  (order || []).forEach((qIdx) => {
    const eq = (exam || []).find((e) => Number(e.index) === Number(qIdx));
    if (!eq || eq.type === 'short_answer' || !Array.isArray(eq.options) || eq.options.length < 2) return;
    const len = eq.options.length;
    const base = Array.from({ length: len }, (_, i) => i);
    const permUsage = new Map();
    const firstSlotUsage = new Map();
    Object.values(existingAttemptsMap || {}).forEach((a) => {
      if (!a || (currentToken && a.token === currentToken)) return;
      const p = a.optOrder && (a.optOrder[eq.index] || a.optOrder[String(eq.index)]);
      if (isValidPerm(p, len)) {
        const k = p.map(Number).join(',');
        permUsage.set(k, (permUsage.get(k) || 0) + 1);
        firstSlotUsage.set(Number(p[0]), (firstSlotUsage.get(Number(p[0])) || 0) + 1);
      }
    });
    const prevP = prevOptOrder && (prevOptOrder[eq.index] || prevOptOrder[String(eq.index)]);
    const prevKey = isValidPerm(prevP, len) ? prevP.map(Number).join(',') : '';

    const candidatesMap = new Map();
    if (len === 2) {
      shuffleCopy([[0, 1], [1, 0]]).forEach((p) => candidatesMap.set(p.join(','), p));
    } else {
      for (let i = 0; i < 16; i += 1) {
        const p = shuffleCopy(base);
        const k = p.join(',');
        if (!candidatesMap.has(k)) candidatesMap.set(k, p);
      }
    }

    let bestPerm = null;
    let bestScore = Infinity;
    for (const [k, p] of candidatesMap.entries()) {
      const score = (k === prevKey ? 1000 : 0)
        + (permUsage.get(k) || 0) * 10
        + (firstSlotUsage.get(p[0]) || 0);
      if (score < bestScore) {
        bestScore = score;
        bestPerm = p;
      }
    }
    out[eq.index] = bestPerm || shuffleCopy(base);
  });
  return out;
}

function getQuestionOptOrder(attempt, eq) {
  if (!eq || eq.type === 'short_answer' || !Array.isArray(eq.options) || eq.options.length < 2) return [];
  const stored = attempt?.optOrder?.[eq.index] ?? attempt?.optOrder?.[String(eq.index)];
  if (isValidPerm(stored, eq.options.length)) return stored.map(Number);
  return deterministicPerm(eq.options.length, `${attempt?.token || ''}:${Number(attempt?.restarts) || 0}:${eq.index}`);
}

/** Talabaga ko'rsatiladigan savol — variantlar talabaga xos tartibda aralashtiriladi, to'g'ri javob yuborilmaydi. */
function publicQuestion(exam, originalIndex, attempt = null) {
  const eq = (exam || []).find((e) => Number(e.index) === Number(originalIndex));
  if (!eq) return null;
  if (eq.type === 'short_answer' || !Array.isArray(eq.options) || eq.options.length < 2) {
    return { index: eq.index, text: eq.text, type: eq.type, options: [] };
  }
  const perm = getQuestionOptOrder(attempt, eq);
  return {
    index: eq.index,
    text: eq.text,
    type: eq.type,
    options: perm.map((origIdx) => eq.options[origIdx]),
  };
}

/** Kanonik (original) saqlangan javobni talabaning aralashtirilgan UI indeksiga qaytaradi. */
function getClientSavedAnswer(exam, originalIndex, attempt) {
  const eq = (exam || []).find((e) => Number(e.index) === Number(originalIndex));
  if (!eq || !attempt || !attempt.answers) return null;
  const saved = attempt.answers[eq.index] !== undefined ? attempt.answers[eq.index] : attempt.answers[String(eq.index)];
  if (saved === undefined || saved === null) return null;
  if (eq.type === 'short_answer') return typeof saved === 'string' ? saved : null;
  const perm = getQuestionOptOrder(attempt, eq);
  if (eq.type === 'multiple_select') {
    if (!Array.isArray(saved)) return null;
    const mapped = saved.map((orig) => perm.indexOf(Number(orig))).filter((pos) => pos >= 0);
    return mapped.length ? mapped : null;
  }
  const pos = perm.indexOf(Number(saved));
  return pos >= 0 ? pos : null;
}

/**
 * Har savolga alohida vaqt + blokli mini-tanaffus: qIndex/onBreak/breakDeadline/qDeadline ni
 * server vaqti bo'yicha yurgizadi. Vaqti o'tgan savollar o'tkazib yuboriladi (orqaga yo'q).
 */
function reconcilePlan(attempt, exam, secs, now, mid = {}) {
  const order = Array.isArray(attempt.qOrder) && attempt.qOrder.length
    ? attempt.qOrder.map(Number)
    : (exam || []).map((e) => Number(e.index));
  const breakEvery = clampBreakEvery(attempt.breakEvery ?? mid.breakEvery);
  const breakSeconds = clampBreakSeconds(attempt.breakSeconds ?? mid.breakSeconds, breakEvery);
  let qIndex = Number(attempt.qIndex) || 0;
  let onBreak = !!attempt.onBreak;
  let breakDeadline = Number(attempt.breakDeadline) || 0;
  let qStartedAt = Number(attempt.qStartedAt) || Number(attempt.startedAt) || now;
  let qDeadline = Number(attempt.qDeadline) || (qStartedAt + secs * 1000);
  let changed = !Array.isArray(attempt.qOrder) || !attempt.qOrder.length || (!onBreak && !Number(attempt.qDeadline));

  while (qIndex < order.length) {
    if (onBreak) {
      if (now < breakDeadline) break;
      onBreak = false;
      qStartedAt = breakDeadline > 0 ? breakDeadline : now;
      qDeadline = qStartedAt + secs * 1000;
      breakDeadline = 0;
      changed = true;
    } else {
      if (now <= qDeadline) break;
      qIndex += 1;
      changed = true;
      if (qIndex >= order.length) break;
      if (breakEvery > 0 && breakSeconds > 0 && qIndex % breakEvery === 0) {
        onBreak = true;
        breakDeadline = qDeadline + breakSeconds * 1000;
        qStartedAt = breakDeadline;
        qDeadline = breakDeadline + secs * 1000;
      } else {
        qStartedAt = qDeadline;
        qDeadline = qStartedAt + secs * 1000;
      }
    }
  }
  return {
    order,
    qIndex,
    onBreak,
    breakDeadline,
    breakEvery,
    breakSeconds,
    qStartedAt,
    qDeadline,
    changed,
    finished: qIndex >= order.length,
  };
}

function planUpdateFields(plan, secs) {
  return {
    qOrder: plan.order,
    qIndex: plan.qIndex,
    onBreak: plan.onBreak,
    breakDeadline: plan.breakDeadline,
    qStartedAt: plan.qStartedAt,
    qDeadline: plan.qDeadline,
    secondsPerQuestion: secs,
  };
}

function sanitizeSingle(eq, raw, perm = null) {
  if (!eq || raw === undefined) return undefined;
  if (eq.type === 'short_answer') {
    if (typeof raw !== 'string') return undefined;
    const s = raw.slice(0, 200);
    return s.trim() ? s : undefined;
  }
  const map = isValidPerm(perm, eq.options.length) ? perm.map(Number) : eq.options.map((_, i) => i);
  if (eq.type === 'multiple_select') {
    if (!Array.isArray(raw)) return undefined;
    const arr = [...new Set(
      raw
        .map((x) => Math.floor(+x))
        .filter((n) => Number.isInteger(n) && n >= 0 && n < map.length)
        .map((pos) => map[pos])
    )];
    return arr.length ? arr : undefined;
  }
  const n = Math.floor(+raw);
  return Number.isInteger(n) && n >= 0 && n < map.length ? map[n] : undefined;
}

/**
 * Urinishni yakunlash. Diskvalifikatsiya qilingan urinish darhol yopiladi va
 * ishlangan ball/foiz saqlanmaydi (yozilmaydi).
 */
async function finalizeAttempt(id, token, mid, attempt, opts = {}) {
  const disqualified = !!opts.disqualified;
  const reason = String(opts.reason || attempt.reason || '');
  const loadedExam = await loadExam(mid);
  const exam = loadedExam ? loadedExam.exam : [];
  const order = Array.isArray(attempt.qOrder) && attempt.qOrder.length
    ? attempt.qOrder.map(Number)
    : exam.map((e) => Number(e.index));
  const subset = exam.filter((e) => order.includes(Number(e.index)));
  if (disqualified) {
    const patch = {
      submitted: true,
      submittedAt: Date.now(),
      disqualified: true,
      zeroed: true,
      reason: reason || 'left_app_3x',
      total: subset.length,
      correct: null,
      percent: null,
      score10: null,
      detail: [],
      qIndex: order.length,
    };
    await fb.update(`midterm_attempts/${id}/${token}`, patch);
    return { correct: null, total: patch.total, percent: null, score10: null, zeroed: true, disqualified: true };
  }
  const graded = gradeAnswers(loadedExam ? loadedExam.questions : [], subset, attempt.answers || {});
  const score10 = calcScore10(graded.correct, subset.length);
  const patch = {
    submitted: true,
    submittedAt: Date.now(),
    disqualified: false,
    zeroed: false,
    total: subset.length,
    correct: graded.correct,
    percent: graded.percent,
    score10,
    detail: graded.detail,
    qIndex: order.length,
  };
  await fb.update(`midterm_attempts/${id}/${token}`, patch);
  return { correct: patch.correct, total: patch.total, percent: patch.percent, score10, zeroed: false, disqualified: false };
}

// ── POST /api/midterm/start — talaba «Boshlash»ni bosadi ──
router.post('/api/midterm/start', async (req, res) => {
  try {
    const body = req.body || {};
    const id = clean(body.id, 120);
    const token = clean(body.token, 64);
    if (!id || !/^[a-f0-9]{32}$/.test(token)) {
      return res.status(400).json({ ok: false, error: 'invalid_request', message: "So'rov xato" });
    }
    const loaded = await loadAttempt(id, token);
    if (!loaded) return res.status(404).json({ ok: false, error: 'not_found', message: 'Imtihon topilmadi' });
    const { mid, attempt } = loaded;
    if (attempt.submitted) return res.status(409).json({ ok: false, error: 'already_submitted', message: 'Allaqachon topshirilgan' });
    if (mid.status !== 'open') return res.status(410).json({ ok: false, error: 'closed', message: 'Nazorat yopilgan' });

    const now = Date.now();
    if (attempt.startedAt && attempt.deadline && now > Number(attempt.deadline) + 60000) {
      return res.status(410).json({ ok: false, error: 'time_over', message: 'Vaqt tugagan — o\'qituvchiga murojaat qiling' });
    }

    const loadedExam = await loadExam(mid);
    if (!loadedExam || !loadedExam.exam.length) {
      return res.status(404).json({ ok: false, error: 'no_questions', message: 'Testda savollar yo\'q' });
    }
    const exam = loadedExam.exam;
    const secs = clampSecPerQ(mid.secondsPerQuestion || (Number(mid.minutesPerQuestion) || 1) * 60);

    if (attempt.startedAt) {
      // Davom etish: mavjud reja (savollar tartibi) o'zgarmaydi.
      const plan = reconcilePlan(attempt, exam, secs, now, mid);
      if (plan.changed) {
        await fb.update(`midterm_attempts/${id}/${token}`, planUpdateFields(plan, secs));
      }
      if (plan.finished) {
        const r = await finalizeAttempt(id, token, mid, { ...attempt, ...plan, qOrder: plan.order });
        return res.json({ ok: true, done: true, ...r });
      }
      return res.json({
        ok: true,
        resumed: true,
        deadline: Number(attempt.deadline) || 0,
        exits: attempt.exits || 0,
        maxExits: MAX_EXITS,
        onBreak: plan.onBreak,
        breakDeadline: plan.breakDeadline,
        breakSeconds: plan.breakSeconds,
        qIndex: plan.qIndex,
        qTotal: plan.order.length,
        qDeadline: plan.qDeadline,
        secondsPerQuestion: secs,
        zeroed: !!attempt.zeroed,
      });
    }

    // 200 talik bankdan eng kam tushgan savollar bo'yicha teng taqsimlash; A-D variantlar ham har talabada aralashtiriladi.
    const bank = exam.map((e) => Number(e.index));
    const want = Math.max(1, Math.min(Number(mid.questionCount) || bank.length, bank.length, MAX_QUESTIONS_PER_ATTEMPT));
    const allAttSnap = await fb.get(`midterm_attempts/${id}`).catch(() => null);
    const existingAttempts = allAttSnap && allAttSnap.exists() ? allAttSnap.val() || {} : {};
    const order = selectBalancedQuestions(bank, want, existingAttempts, token);
    const optOrder = buildAttemptOptOrder(exam, order, existingAttempts, {}, token);
    const breakEvery = clampBreakEvery(mid.breakEvery);
    const breakSeconds = clampBreakSeconds(mid.breakSeconds, breakEvery);
    const numBreaks = countScheduledBreaks(want, breakEvery);
    const totalMs = (want * secs + numBreaks * breakSeconds) * 1000;
    const deadline = now + totalMs;
    const patch = {
      startedAt: now,
      deadline,
      qOrder: order,
      optOrder,
      qIndex: 0,
      onBreak: false,
      breakDeadline: 0,
      breakEvery,
      breakSeconds,
      qStartedAt: now,
      qDeadline: now + secs * 1000,
      secondsPerQuestion: secs,
      questionCount: want,
      total: want,
    };
    await fb.update(`midterm_attempts/${id}/${token}`, patch);
    return res.json({
      ok: true,
      startedAt: now,
      deadline,
      exits: 0,
      maxExits: MAX_EXITS,
      onBreak: false,
      breakDeadline: 0,
      breakSeconds,
      qIndex: 0,
      qTotal: want,
      qDeadline: patch.qDeadline,
      secondsPerQuestion: secs,
      zeroed: !!attempt.zeroed,
    });
  } catch (err) {
    console.error('[MIDTERM] start error:', err);
    return res.status(500).json({ ok: false, error: 'server', message: 'Server xatosi' });
  }
});

// ── GET /api/midterm/question — faqat joriy savol (boshqa savollar ochilmaydi) ──
router.get('/api/midterm/question', async (req, res) => {
  try {
    const id = clean(req.query.id, 120);
    const token = clean(req.query.token, 64);
    const loaded = id && /^[a-f0-9]{32}$/.test(token) ? await loadAttempt(id, token) : null;
    if (!loaded) return res.status(404).json({ ok: false, error: 'not_found' });
    const { mid, attempt } = loaded;
    if (attempt.submitted) {
      const dq = !!attempt.disqualified;
      return res.json({
        ok: true, done: true, submitted: true,
        disqualified: dq, zeroed: !!attempt.zeroed,
        percent: dq ? null : (Number(attempt.percent) || 0),
        correct: dq ? null : (Number(attempt.correct) || 0),
        score10: dq ? null : (attempt.score10 != null ? Number(attempt.score10) : calcScore10(attempt.correct, attempt.total)),
        total: Number(attempt.total) || 0,
      });
    }
    if (!attempt.startedAt) return res.status(409).json({ ok: false, error: 'not_started' });
    if (mid.status !== 'open') return res.status(410).json({ ok: false, error: 'closed' });
    const loadedExam = await loadExam(mid);
    if (!loadedExam) return res.status(404).json({ ok: false, error: 'not_found' });
    const secs = clampSecPerQ(attempt.secondsPerQuestion || mid.secondsPerQuestion || 60);
    const now = Date.now();
    const plan = reconcilePlan(attempt, loadedExam.exam, secs, now, mid);
    if (plan.changed) {
      await fb.update(`midterm_attempts/${id}/${token}`, planUpdateFields(plan, secs));
    }
    if (plan.finished) {
      const r = await finalizeAttempt(id, token, mid, { ...attempt, qOrder: plan.order });
      return res.json({ ok: true, done: true, ...r });
    }
    if (plan.onBreak) {
      return res.json({
        ok: true,
        onBreak: true,
        breakDeadline: plan.breakDeadline,
        breakSeconds: plan.breakSeconds,
        qIndex: plan.qIndex,
        qTotal: plan.order.length,
        question: null,
        qDeadline: plan.qDeadline,
        secondsPerQuestion: secs,
        serverNow: now,
        zeroed: !!attempt.zeroed,
        exits: Number(attempt.exits) || 0,
        maxExits: MAX_EXITS,
      });
    }
    return res.json({
      ok: true,
      onBreak: false,
      qIndex: plan.qIndex,
      qTotal: plan.order.length,
      question: publicQuestion(loadedExam.exam, plan.order[plan.qIndex], attempt),
      savedAnswer: getClientSavedAnswer(loadedExam.exam, plan.order[plan.qIndex], attempt),
      qDeadline: plan.qDeadline,
      secondsPerQuestion: secs,
      serverNow: now,
      zeroed: !!attempt.zeroed,
      exits: Number(attempt.exits) || 0,
      maxExits: MAX_EXITS,
    });
  } catch (err) {
    console.error('[MIDTERM] question error:', err);
    return res.status(500).json({ ok: false, error: 'server' });
  }
});

// ── POST /api/midterm/advance — javobni saqlab keyingi savolga o'tish ──
// Orqaga qaytish yo'q: qIndex faqat oldinga siljiydi, vaqt serverda tekshiriladi.
router.post('/api/midterm/advance', async (req, res) => {
  try {
    const body = req.body || {};
    const id = clean(body.id, 120);
    const token = clean(body.token, 64);
    const loaded = id && /^[a-f0-9]{32}$/.test(token) ? await loadAttempt(id, token) : null;
    if (!loaded) return res.status(404).json({ ok: false, error: 'not_found' });
    const { mid, attempt } = loaded;
    if (attempt.submitted) {
      const dq = !!attempt.disqualified;
      return res.json({
        ok: true, done: true, submitted: true,
        disqualified: dq, zeroed: !!attempt.zeroed,
        percent: dq ? null : (Number(attempt.percent) || 0),
        correct: dq ? null : (Number(attempt.correct) || 0),
        score10: dq ? null : (attempt.score10 != null ? Number(attempt.score10) : calcScore10(attempt.correct, attempt.total)),
        total: Number(attempt.total) || 0,
      });
    }
    if (!attempt.startedAt) return res.status(409).json({ ok: false, error: 'not_started' });
    if (mid.status !== 'open') return res.status(410).json({ ok: false, error: 'closed' });

    const loadedExam = await loadExam(mid);
    if (!loadedExam) return res.status(404).json({ ok: false, error: 'not_found' });
    const exam = loadedExam.exam;
    const secs = clampSecPerQ(attempt.secondsPerQuestion || mid.secondsPerQuestion || 60);
    const now = Date.now();
    const prevQIndex = Number(attempt.qIndex) || 0;
    const prevQDeadline = Number(attempt.qDeadline) || 0;
    const plan = reconcilePlan(attempt, exam, secs, now, mid);

    const answers = { ...(attempt.answers || {}) };
    let answerUpdated = false;
    const sentIndex = Number(body.qIndex);
    if (body.answer !== undefined && Number.isInteger(sentIndex)) {
      const targetIndex = sentIndex === plan.qIndex && !plan.onBreak
        ? plan.qIndex
        : (sentIndex === prevQIndex && !attempt.onBreak && now <= prevQDeadline + 2500 ? prevQIndex : -1);
      if (targetIndex >= 0 && targetIndex < plan.order.length) {
        const deadlineForTarget = targetIndex === plan.qIndex ? plan.qDeadline : prevQDeadline;
        const eq = exam.find((e) => Number(e.index) === Number(plan.order[targetIndex]));
        if (eq && now <= deadlineForTarget + 2500) {
          const value = sanitizeSingle(eq, body.answer, getQuestionOptOrder(attempt, eq));
          if (value === undefined) delete answers[eq.index];
          else answers[eq.index] = value;
          answerUpdated = true;
        }
      }
    }

    if (plan.changed || answerUpdated) {
      await fb.update(`midterm_attempts/${id}/${token}`, {
        ...planUpdateFields(plan, secs),
        ...(answerUpdated ? { answers } : {}),
      });
    }
    if (plan.finished) {
      const r = await finalizeAttempt(id, token, mid, { ...attempt, answers, qOrder: plan.order });
      return res.json({ ok: true, done: true, ...r });
    }

    // Takroriy so'rov (ikki marta bosish) yoki tanaffus holati — joriy holatni qaytaramiz.
    if (plan.onBreak || (Number.isInteger(sentIndex) && sentIndex !== plan.qIndex)) {
      if (plan.onBreak) {
        return res.json({
          ok: true,
          onBreak: true,
          breakDeadline: plan.breakDeadline,
          breakSeconds: plan.breakSeconds,
          qIndex: plan.qIndex,
          qTotal: plan.order.length,
          question: null,
          qDeadline: plan.qDeadline,
          secondsPerQuestion: secs,
          zeroed: !!attempt.zeroed,
          exits: Number(attempt.exits) || 0,
          maxExits: MAX_EXITS,
          serverNow: now,
        });
      }
      return res.json({
        ok: true,
        onBreak: false,
        qIndex: plan.qIndex,
        qTotal: plan.order.length,
        question: publicQuestion(exam, plan.order[plan.qIndex], attempt),
        savedAnswer: getClientSavedAnswer(exam, plan.order[plan.qIndex], attempt),
        qDeadline: plan.qDeadline,
        secondsPerQuestion: secs,
        zeroed: !!attempt.zeroed,
        exits: Number(attempt.exits) || 0,
        maxExits: MAX_EXITS,
        serverNow: now,
      });
    }

    const nextIndex = plan.qIndex + 1;
    if (nextIndex >= plan.order.length) {
      await fb.update(`midterm_attempts/${id}/${token}`, { answers });
      const r = await finalizeAttempt(id, token, mid, { ...attempt, answers, qOrder: plan.order });
      return res.json({ ok: true, done: true, ...r });
    }

    if (plan.breakEvery > 0 && plan.breakSeconds > 0 && nextIndex % plan.breakEvery === 0) {
      const breakDeadline = now + plan.breakSeconds * 1000;
      const qStartedAt = breakDeadline;
      const qDeadline = breakDeadline + secs * 1000;
      await fb.update(`midterm_attempts/${id}/${token}`, {
        answers,
        qIndex: nextIndex,
        onBreak: true,
        breakDeadline,
        qStartedAt,
        qDeadline,
        savedAt: now,
      });
      return res.json({
        ok: true,
        onBreak: true,
        breakDeadline,
        breakSeconds: plan.breakSeconds,
        qIndex: nextIndex,
        qTotal: plan.order.length,
        question: null,
        qDeadline,
        secondsPerQuestion: secs,
        zeroed: !!attempt.zeroed,
        exits: Number(attempt.exits) || 0,
        maxExits: MAX_EXITS,
        serverNow: now,
      });
    }

    const qStartedAt = now;
    const qDeadline = now + secs * 1000;
    await fb.update(`midterm_attempts/${id}/${token}`, {
      answers, qIndex: nextIndex, onBreak: false, breakDeadline: 0, qStartedAt, qDeadline, savedAt: now,
    });
    return res.json({
      ok: true,
      onBreak: false,
      qIndex: nextIndex,
      qTotal: plan.order.length,
      question: publicQuestion(exam, plan.order[nextIndex], attempt),
      savedAnswer: null,
      qDeadline,
      secondsPerQuestion: secs,
      zeroed: !!attempt.zeroed,
      exits: Number(attempt.exits) || 0,
      maxExits: MAX_EXITS,
      serverNow: now,
    });
  } catch (err) {
    console.error('[MIDTERM] advance error:', err);
    return res.status(500).json({ ok: false, error: 'server' });
  }
});

// ── POST /api/midterm/resume-break — mini-tanaffusni yakunlab keyingi blokni ochish ──
router.post('/api/midterm/resume-break', async (req, res) => {
  try {
    const body = req.body || {};
    const id = clean(body.id, 120);
    const token = clean(body.token, 64);
    const loaded = id && /^[a-f0-9]{32}$/.test(token) ? await loadAttempt(id, token) : null;
    if (!loaded) return res.status(404).json({ ok: false, error: 'not_found' });
    const { mid, attempt } = loaded;
    if (attempt.submitted) {
      const dq = !!attempt.disqualified;
      return res.json({
        ok: true, done: true, submitted: true,
        disqualified: dq, zeroed: !!attempt.zeroed,
        percent: dq ? null : (Number(attempt.percent) || 0),
        correct: dq ? null : (Number(attempt.correct) || 0),
        score10: dq ? null : (attempt.score10 != null ? Number(attempt.score10) : calcScore10(attempt.correct, attempt.total)),
        total: Number(attempt.total) || 0,
      });
    }
    if (attempt.disqualified) return res.status(409).json({ ok: false, error: 'disqualified' });
    if (!attempt.startedAt) return res.status(409).json({ ok: false, error: 'not_started' });
    if (mid.status !== 'open') return res.status(410).json({ ok: false, error: 'closed' });

    const loadedExam = await loadExam(mid);
    if (!loadedExam) return res.status(404).json({ ok: false, error: 'not_found' });
    const exam = loadedExam.exam;
    const secs = clampSecPerQ(attempt.secondsPerQuestion || mid.secondsPerQuestion || 60);
    const now = Date.now();
    const plan = reconcilePlan(attempt, exam, secs, now, mid);
    if (plan.finished) {
      const r = await finalizeAttempt(id, token, mid, { ...attempt, qOrder: plan.order });
      return res.json({ ok: true, done: true, ...r });
    }
    const qStartedAt = plan.onBreak ? now : plan.qStartedAt;
    const qDeadline = plan.onBreak ? (now + secs * 1000) : plan.qDeadline;
    await fb.update(`midterm_attempts/${id}/${token}`, {
      qOrder: plan.order,
      qIndex: plan.qIndex,
      onBreak: false,
      breakDeadline: 0,
      qStartedAt,
      qDeadline,
      secondsPerQuestion: secs,
    });
    return res.json({
      ok: true,
      onBreak: false,
      qIndex: plan.qIndex,
      qTotal: plan.order.length,
      question: publicQuestion(exam, plan.order[plan.qIndex], attempt),
      savedAnswer: getClientSavedAnswer(exam, plan.order[plan.qIndex], attempt),
      qDeadline,
      secondsPerQuestion: secs,
      zeroed: !!attempt.zeroed,
      exits: Number(attempt.exits) || 0,
      maxExits: MAX_EXITS,
      serverNow: now,
    });
  } catch (err) {
    console.error('[MIDTERM] resume-break error:', err);
    return res.status(500).json({ ok: false, error: 'server' });
  }
});

// ── POST /api/midterm/answer — javoblarni avtomatik saqlash (resume uchun) ──
router.post('/api/midterm/answer', async (req, res) => {
  try {
    const body = req.body || {};
    const id = clean(body.id, 120);
    const token = clean(body.token, 64);
    const loaded = id && /^[a-f0-9]{32}$/.test(token) ? await loadAttempt(id, token) : null;
    if (!loaded) return res.status(404).json({ ok: false, error: 'not_found' });
    const { mid, attempt } = loaded;
    if (attempt.submitted) return res.status(409).json({ ok: false, error: 'already_submitted' });
    if (attempt.disqualified) return res.status(409).json({ ok: false, error: 'disqualified' });
    if (!attempt.startedAt) return res.status(409).json({ ok: false, error: 'not_started', message: 'Avval «Boshlash»ni bosing' });
    if (mid.status !== 'open') return res.status(410).json({ ok: false, error: 'closed' });

    const loadedExam = await loadExam(mid);
    if (!loadedExam) return res.status(404).json({ ok: false, error: 'not_found' });
    const exam = loadedExam.exam;
    const secs = clampSecPerQ(attempt.secondsPerQuestion || mid.secondsPerQuestion || 60);
    const now = Date.now();
    const plan = reconcilePlan(attempt, exam, secs, now, mid);
    if (plan.changed) {
      await fb.update(`midterm_attempts/${id}/${token}`, planUpdateFields(plan, secs));
    }
    if (plan.finished) {
      const r = await finalizeAttempt(id, token, mid, { ...attempt, qOrder: plan.order });
      return res.json({ ok: true, done: true, ...r });
    }
    if (plan.onBreak) {
      return res.status(409).json({ ok: false, error: 'on_break', onBreak: true, breakDeadline: plan.breakDeadline, qIndex: plan.qIndex });
    }

    // Eski format (barcha javoblar bir yo'la) — faqat tanlangan savollar doirasida.
    if (body.answers && typeof body.answers === 'object' && body.qIndex === undefined) {
      const subset = exam.filter((e) => plan.order.includes(Number(e.index)));
      const answers = { ...(attempt.answers || {}), ...sanitizeAnswers(body.answers, subset, attempt) };
      await fb.update(`midterm_attempts/${id}/${token}`, { answers, savedAt: now });
      return res.json({ ok: true, savedAt: now });
    }

    const sentIndex = Number(body.qIndex);
    if (Number.isInteger(sentIndex) && sentIndex !== plan.qIndex) {
      return res.status(409).json({ ok: false, error: 'stale_question', qIndex: plan.qIndex, qDeadline: plan.qDeadline });
    }
    if (now > plan.qDeadline + 2000) {
      return res.status(409).json({ ok: false, error: 'question_expired', qIndex: plan.qIndex, qDeadline: plan.qDeadline });
    }

    const eq = exam.find((e) => Number(e.index) === Number(plan.order[plan.qIndex]));
    if (!eq) return res.status(404).json({ ok: false, error: 'not_found' });
    const value = sanitizeSingle(eq, body.answer, getQuestionOptOrder(attempt, eq));
    const answers = { ...(attempt.answers || {}) };
    if (value === undefined) delete answers[eq.index];
    else answers[eq.index] = value;
    await fb.update(`midterm_attempts/${id}/${token}`, { answers, savedAt: now });
    return res.json({ ok: true, savedAt: now, qIndex: plan.qIndex, zeroed: !!attempt.zeroed });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'server' });
  }
});

// ── POST /api/midterm/exit — testdan/ilovadan chiqish:
// 1-2-martada: oldingi javoblar 0 qilinadi va yangi tasodifiy savollar bilan qayta boshlanadi;
// 3-martada: urinish darhol yopilib diskvalifikatsiya qilinadi (ishlangan ball yozilmaydi). ──
router.post('/api/midterm/exit', async (req, res) => {
  try {
    const body = req.body || {};
    const id = clean(body.id, 120);
    const token = clean(body.token, 64);
    const clientEventId = clean(body.clientEventId, 64);
    const loaded = id && /^[a-f0-9]{32}$/.test(token) ? await loadAttempt(id, token) : null;
    if (!loaded) return res.status(404).json({ ok: false, error: 'not_found' });
    const { mid, attempt } = loaded;
    if (attempt.submitted || attempt.disqualified) {
      return res.json({
        ok: true,
        done: true,
        submitted: true,
        disqualified: !!attempt.disqualified,
        zeroed: !!attempt.zeroed,
        exits: Number(attempt.exits) || 0,
        maxExits: MAX_EXITS,
        percent: null,
        correct: null,
        score10: null,
      });
    }
    if (!attempt.startedAt) return res.json({ ok: true, exits: 0, ignored: true });

    // Bir xil brauzer chiqish hodisasi (visibilitychange + pagehide) ikki marta sanalmasin
    if (clientEventId && attempt.lastExitEventId === clientEventId) {
      return res.json({
        ok: true,
        deduped: true,
        restarted: !!attempt.restarts && !attempt.disqualified,
        exits: Number(attempt.exits) || 0,
        restarts: Number(attempt.restarts ?? attempt.exits) || 0,
        maxExits: MAX_EXITS,
        zeroed: !!attempt.zeroed,
        disqualified: !!attempt.disqualified,
      });
    }

    const now = Date.now();
    const exits = (Number(attempt.exits) || 0) + 1;
    if (exits >= MAX_EXITS) {
      await fb.update(`midterm_attempts/${id}/${token}`, {
        exits,
        zeroed: true,
        disqualified: true,
        reason: 'left_app_3x',
        lastExitAt: now,
        lastExitEventId: clientEventId || '',
      });
      const r = await finalizeAttempt(id, token, mid, { ...attempt, exits, zeroed: true }, {
        disqualified: true,
        reason: 'left_app_3x',
      });
      return res.json({
        ok: true,
        done: true,
        submitted: true,
        exits,
        maxExits: MAX_EXITS,
        zeroed: true,
        disqualified: true,
        percent: null,
        correct: null,
        score10: null,
        total: r.total,
      });
    }

    // 1- va 2-marta chiqishda oldingi javoblarni tozalab, yangi tasodifiy savollar bilan qayta boshlaymiz
    const loadedExam = await loadExam(mid);
    const exam = loadedExam ? loadedExam.exam : [];
    const secs = clampSecPerQ(attempt.secondsPerQuestion || mid.secondsPerQuestion || 60);
    const bank = exam.map((e) => Number(e.index));
    const want = bank.length
      ? Math.max(1, Math.min(Number(attempt.questionCount || mid.questionCount) || bank.length, bank.length, MAX_QUESTIONS_PER_ATTEMPT))
      : 0;
    const allAttSnap = await fb.get(`midterm_attempts/${id}`).catch(() => null);
    const existingAttempts = allAttSnap && allAttSnap.exists() ? allAttSnap.val() || {} : {};
    const prevOrder = Array.isArray(attempt.qOrder) ? attempt.qOrder.map(Number) : [];
    const newOrder = bank.length ? selectFreshRestartQuestions(bank, want, existingAttempts, prevOrder, token) : prevOrder;
    const newOptOrder = bank.length ? buildAttemptOptOrder(exam, newOrder, existingAttempts, attempt.optOrder || {}, token) : {};
    const breakEvery = clampBreakEvery(attempt.breakEvery ?? mid.breakEvery);
    const breakSeconds = clampBreakSeconds(attempt.breakSeconds ?? mid.breakSeconds, breakEvery);
    const numBreaks = countScheduledBreaks(newOrder.length || want, breakEvery);
    const totalMs = ((newOrder.length || want || 1) * secs + numBreaks * breakSeconds) * 1000;
    const deadline = now + totalMs;

    await fb.remove(`midterm_attempts/${id}/${token}/answers`).catch(() => {});
    await fb.remove(`midterm_attempts/${id}/${token}/optOrder`).catch(() => {});
    await fb.update(`midterm_attempts/${id}/${token}`, {
      exits,
      restarts: exits,
      zeroed: false,
      disqualified: false,
      reason: 'restarted_after_exit',
      answers: {},
      qOrder: newOrder,
      optOrder: newOptOrder,
      qIndex: 0,
      onBreak: false,
      breakDeadline: 0,
      qStartedAt: now,
      qDeadline: now + secs * 1000,
      deadline,
      secondsPerQuestion: secs,
      lastExitAt: now,
      lastRestartAt: now,
      lastExitEventId: clientEventId || '',
    });
    return res.json({
      ok: true,
      done: false,
      restarted: true,
      exits,
      restarts: exits,
      maxExits: MAX_EXITS,
      zeroed: false,
      disqualified: false,
      qIndex: 0,
      qTotal: newOrder.length,
    });
  } catch (err) {
    console.error('[MIDTERM] exit error:', err);
    return res.status(500).json({ ok: false, error: 'server' });
  }
});

router.get('/midterm/exam/:id/:token', async (req, res) => {
  try {
    const id = clean(req.params.id, 120);
    const token = clean(req.params.token, 64);
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(id) || !/^[a-f0-9]{32}$/.test(token)) {
      return res.status(404).render('error', { title: '404', message: 'Imtihon topilmadi', status: 404 });
    }
    const loaded = await loadAttempt(id, token);
    if (!loaded) return res.status(404).render('error', { title: '404', message: 'Imtihon topilmadi', status: 404 });
    const { mid, attempt } = loaded;

    if (attempt.submitted || attempt.disqualified) {
      const dq = !!attempt.disqualified;
      return res.render('midterm/exam', {
        title: `${mid.title || 'Oraliq nazorat'} — Deborah`,
        mid,
        midtermId: id,
        attempt,
        questions: [],
        savedAnswer: null,
        done: true,
        disqualified: dq,
        zeroed: !!attempt.zeroed,
        reason: attempt.reason || '',
        exits: Number(attempt.exits) || 0,
        maxExits: MAX_EXITS,
        result: dq
          ? { percent: null, correct: null, score10: null, total: attempt.total || 0 }
          : {
              percent: Number(attempt.percent) || 0,
              correct: attempt.correct || 0,
              score10: attempt.score10 != null ? Number(attempt.score10) : calcScore10(attempt.correct, attempt.total),
              total: attempt.total || 0,
            },
        closesAt: mid.closesAt || 0,
        csrfToken: res.locals.csrfToken || '',
      });
    }

    const effClose = attempt.startedAt && attempt.deadline
      ? Math.max(Number(mid.closesAt) || 0, Number(attempt.deadline))
      : Number(mid.closesAt) || 0;
    if (mid.status !== 'open' || (effClose && Date.now() > effClose + 120000)) {
      return res.status(410).render('error', { title: 'Vaqt tugadi', message: 'Bu oraliq nazorat yopilgan', status: 410 });
    }

    const loadedExam = await loadExam(mid);
    if (!loadedExam) {
      return res.status(404).render('error', { title: '404', message: 'Test topilmadi', status: 404 });
    }
    const exam = loadedExam.exam;
    if (!exam.length) {
      return res.status(404).render('error', { title: '404', message: 'Testda savollar yo\'q', status: 404 });
    }
    const secs = clampSecPerQ(mid.secondsPerQuestion || (Number(mid.minutesPerQuestion) || 1) * 60);
    const plannedCount = Math.max(1, Math.min(Number(mid.questionCount) || exam.length, exam.length, MAX_QUESTIONS_PER_ATTEMPT));
    const breakEvery = clampBreakEvery(attempt.breakEvery ?? mid.breakEvery);
    const breakSeconds = clampBreakSeconds(attempt.breakSeconds ?? mid.breakSeconds, breakEvery);

    if (attempt.startedAt) {
      const now = Date.now();
      const plan = reconcilePlan(attempt, exam, secs, now, mid);
      if (plan.changed) {
        await fb.update(`midterm_attempts/${id}/${token}`, planUpdateFields(plan, secs));
      }
      if (plan.finished) {
        const r = await finalizeAttempt(id, token, mid, { ...attempt, qOrder: plan.order });
        return res.render('midterm/exam', {
          title: `${mid.title || 'Oraliq nazorat'} — Deborah`,
          mid,
          midtermId: id,
          attempt,
          current: null,
          savedAnswer: null,
          qIndex: plan.order.length,
          qTotal: plan.order.length,
          onBreak: false,
          breakDeadline: 0,
          breakEvery,
          breakSeconds,
          done: true,
          disqualified: !!r.disqualified,
          zeroed: !!r.zeroed,
          reason: 'time_over',
          exits: Number(attempt.exits) || 0,
          maxExits: MAX_EXITS,
          result: r.disqualified
            ? { percent: null, correct: null, score10: null, total: r.total }
            : { percent: r.percent, correct: r.correct, score10: r.score10, total: r.total },
          closesAt: mid.closesAt || 0,
          csrfToken: res.locals.csrfToken || '',
        });
      }
      return res.render('midterm/exam', {
        title: `${mid.title || 'Oraliq nazorat'} — Deborah`,
        mid,
        midtermId: id,
        attempt,
        current: plan.onBreak ? null : publicQuestion(exam, plan.order[plan.qIndex], attempt),
        savedAnswer: plan.onBreak ? null : getClientSavedAnswer(exam, plan.order[plan.qIndex], attempt),
        qIndex: plan.qIndex,
        qTotal: plan.order.length,
        qDeadline: plan.onBreak ? plan.breakDeadline : plan.qDeadline,
        onBreak: plan.onBreak,
        breakDeadline: plan.breakDeadline,
        breakEvery,
        breakSeconds,
        secondsPerQuestion: secs,
        done: false,
        disqualified: !!attempt.disqualified,
        zeroed: !!attempt.zeroed,
        started: true,
        exits: Number(attempt.exits) || 0,
        maxExits: MAX_EXITS,
        durationMin: Number(mid.durationMin) || 80,
        deadline: attemptDeadline(mid, attempt),
        result: null,
        closesAt: mid.closesAt || 0,
        csrfToken: res.locals.csrfToken || '',
      });
    }

    return res.render('midterm/exam', {
      title: `${mid.title || 'Oraliq nazorat'} — Deborah`,
      mid,
      midtermId: id,
      attempt,
      current: null,
      savedAnswer: null,
      qIndex: 0,
      qTotal: plannedCount,
      qDeadline: 0,
      onBreak: false,
      breakDeadline: 0,
      breakEvery,
      breakSeconds,
      questionCount: plannedCount,
      secondsPerQuestion: secs,
      done: false,
      disqualified: !!attempt.disqualified,
      zeroed: !!attempt.zeroed,
      started: false,
      exits: Number(attempt.exits) || 0,
      maxExits: MAX_EXITS,
      durationMin: Number(mid.durationMin) || 80,
      deadline: 0,
      result: null,
      closesAt: mid.closesAt || 0,
      csrfToken: res.locals.csrfToken || '',
    });
  } catch (err) {
    console.error('[MIDTERM] exam error:', err);
    return res.status(500).render('error', { title: '500', message: 'Server xatosi', status: 500 });
  }
});

router.post('/api/midterm/submit', async (req, res) => {
  try {
    const body = req.body || {};
    const id = clean(body.id, 120);
    const token = clean(body.token, 64);
    const rawAnswers = body.answers && typeof body.answers === 'object' ? body.answers : {};
    if (!id || !/^[a-f0-9]{32}$/.test(token)) {
      return res.status(400).json({ ok: false, error: 'invalid_request', message: 'So\'rov xato' });
    }
    const loaded = await loadAttempt(id, token);
    if (!loaded) return res.status(404).json({ ok: false, error: 'not_found', message: 'Imtihon topilmadi' });
    const { mid, attempt } = loaded;
    if (attempt.submitted) {
      return res.status(409).json({ ok: false, error: 'already_submitted', message: 'Allaqachon topshirilgan' });
    }
    if (attempt.disqualified) {
      return res.status(409).json({ ok: false, error: 'disqualified', message: 'Urinish diskvalifikatsiya qilingan' });
    }
    if (!attempt.startedAt) {
      return res.status(409).json({ ok: false, error: 'not_started', message: 'Avval «Boshlash»ni bosing' });
    }
    if (mid.status !== 'open') {
      return res.status(410).json({ ok: false, error: 'closed', message: 'Nazorat yopilgan' });
    }
    const deadline = attemptDeadline(mid, attempt);
    if (deadline && Date.now() > deadline + 120000) {
      return res.status(410).json({ ok: false, error: 'time_over', message: 'Vaqt tugagan — o\'qituvchiga murojaat qiling' });
    }

    const loadedExam = await loadExam(mid);
    if (!loadedExam) return res.status(404).json({ ok: false, error: 'not_found' });
    // Autosave qilingan javoblar asos; faqat talabaga tushgan random savollar (qOrder) baholanadi.
    const order = Array.isArray(attempt.qOrder) && attempt.qOrder.length
      ? attempt.qOrder.map(Number)
      : loadedExam.exam.map((e) => Number(e.index));
    const subset = loadedExam.exam.filter((e) => order.includes(Number(e.index)));
    const merged = { ...(attempt.answers || {}), ...sanitizeAnswers(rawAnswers, subset, attempt) };
    const graded = gradeAnswers(loadedExam.questions, subset, merged);
    const score10 = calcScore10(graded.correct, subset.length);

    await fb.update(`midterm_attempts/${id}/${token}`, {
      answers: merged,
      submitted: true,
      submittedAt: Date.now(),
      ...graded,
      score10,
      disqualified: false,
      zeroed: false,
    });

    return res.json({
      ok: true,
      ...graded,
      score10,
      zeroed: false,
    });
  } catch (err) {
    console.error('[MIDTERM] submit error:', err);
    return res.status(500).json({ ok: false, error: 'server', message: 'Server xatosi' });
  }
});

export default router;
