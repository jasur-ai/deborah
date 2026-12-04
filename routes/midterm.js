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

const router = Router();

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // I/O/1/0 yo'q — qo'lda kiritish oson
const MAX_RADIUS_M = 5000;
const MIN_RADIUS_M = 30;
const MAX_DURATION_MIN = 240;
const MIN_DURATION_MIN = 5;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 12;
// 3 marta ilova/oynadan chiqib ketish → diskvalifikatsiya (user qarori)
const MAX_EXITS = 3;

/** Oddiy in-memory rate-limit (join urinishlari) — process-local, fail-soft. */
const joinRate = new Map();
function joinLimited(ip) {
  const now = Date.now();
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
  return u.role === 'admin' || midterm.ownerId === u.safeKey;
}

function teacherOwnsGroup(u, g) {
  if (!u || !g) return false;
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

function attemptSummary(attempts) {
  const list = Object.values(attempts || {}).filter(Boolean);
  const closed = list.filter((a) => a.submitted);
  // Diskvalifikatsiya qilingan urinishlar o'rtachaga kirmaydi (natija hisobga olinmaydi)
  const counted = closed.filter((a) => !a.disqualified);
  const avg = counted.length ? Math.round(counted.reduce((s, a) => s + (Number(a.percent) || 0), 0) / counted.length) : null;
  return { total: list.length, submitted: closed.length, avg };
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
    const [testsSnap, groupsSnap, studentsSnap, midSnap, attemptsSnap] = await Promise.all([
      fb.get(`users/${user.safeKey}/tests`),
      fb.get('groups'),
      fb.get('students'),
      fb.get('midterms'),
      fb.get('midterm_attempts'),
    ]);

    const tests = Object.entries(testsSnap.exists() ? testsSnap.val() || {} : {})
      .map(([key, t]) => ({
        key,
        name: t?.name || key,
        count: Array.isArray(t?.questions) ? t.questions.length : 0,
      }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'uz'));

    const students = studentsSnap.exists() ? studentsSnap.val() || {} : {};
    const perGroup = {};
    Object.values(students).forEach((s) => {
      if (s && s.group_id) perGroup[s.group_id] = (perGroup[s.group_id] || 0) + 1;
    });

    const groups = Object.entries(groupsSnap.exists() ? groupsSnap.val() || {} : {})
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
      .map(([id, m]) => ({
        id,
        ...m,
        summary: attemptSummary(attemptsAll[id]),
        disqualifiedCount: Object.values(attemptsAll[id] || {}).filter((a) => a && a.disqualified).length,
      }))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    res.render('user/midterm', {
      title: 'Oraliq nazorat — Deborah',
      username: user.username,
      user,
      ...shellCtx(user.role),
      tests,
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

    const testKey = clean(body.testKey, 64);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(testKey)) return res.status(400).json({ ok: false, error: 'test_required', message: 'Testni tanlang' });
    const testSnap = await fb.get(`users/${user.safeKey}/tests/${testKey}`);
    if (!testSnap.exists()) return res.status(404).json({ ok: false, error: 'test_not_found', message: 'Test topilmadi' });
    const test = testSnap.val() || {};

    const groupId = clean(body.groupId, 120);
    if (!groupId) return res.status(400).json({ ok: false, error: 'group_required', message: 'Guruhni tanlang' });
    const groupSnap = await fb.get(`groups/${groupId}`);
    if (!groupSnap.exists()) return res.status(404).json({ ok: false, error: 'group_not_found', message: 'Guruh topilmadi' });
    const group = groupSnap.val() || {};
    if (!teacherOwnsGroup(user, group)) {
      return res.status(403).json({ ok: false, error: 'group_forbidden', message: 'Bu guruh sizga biriktirilmagan' });
    }

    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ ok: false, error: 'location_required', message: 'Hudud markazini belgilang (joriy joylashuv yoki koordinata)' });
    }

    const radiusM = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, Math.round(Number(body.radiusM) || 150)));
    const durationMin = Math.max(MIN_DURATION_MIN, Math.min(MAX_DURATION_MIN, Math.round(Number(body.durationMin) || 45)));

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
    const doc = {
      id,
      title,
      code,
      testKey,
      testName: String(test.name || 'Test'),
      questionCount: Array.isArray(test.questions) ? test.questions.length : 0,
      ownerId: user.safeKey,
      ownerName: user.username,
      groupId,
      groupTitle: group.title || groupId,
      center: { lat, lng },
      radiusM,
      opensAt: now,
      closesAt: now + durationMin * 60 * 1000,
      durationMin,
      status: 'open',
      createdAt: now,
    };

    await fb.set(`midterms/${id}`, doc);
    await fb.set(`midterm_codes/${code}`, id);

    return res.json({ ok: true, id, code, joinUrl: `/midterm?code=${code}` });
  } catch (err) {
    console.error('[MIDTERM] create error:', err);
    return res.status(500).json({ ok: false, error: 'server', message: 'Server xatosi' });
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
    await recomputeBonus(id).catch(() => {});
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
    const attemptsSnap = await fb.get(`midterm_attempts/${id}`);
    const list = Object.values(attemptsSnap.exists() ? attemptsSnap.val() || {} : {})
      .filter(Boolean)
      .map((a) => ({
        name: a.name || '—',
        submitted: !!a.submitted,
        disqualified: !!a.disqualified,
        percent: a.submitted ? (Number(a.percent) || 0) : null,
        correct: a.correct ?? null,
        total: a.total ?? null,
        joinedAt: a.joinedAt || 0,
        submittedAt: a.submittedAt || 0,
        distance: a.distance ?? null,
      }))
      .sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0));
    const [bonusSnap, feedback] = await Promise.all([
      fb.get(`midterm_bonus/${id}`).catch(() => null),
      listFeedback({ scope: 'midterm', refId: id }).catch(() => []),
    ]);
    const bonus = bonusSnap && bonusSnap.exists() ? (bonusSnap.val() || {}).awards || [] : [];
    return res.json({
      ok: true,
      attempts: list,
      summary: attemptSummary(attemptsSnap.exists() ? attemptsSnap.val() : {}),
      bonus,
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

    if (mid.status !== 'open') {
      return res.status(403).json({ ok: false, error: 'closed', message: 'Bu nazorat yopilgan' });
    }
    if (mid.opensAt && now < mid.opensAt) {
      return res.status(403).json({ ok: false, error: 'not_started', message: 'Nazorat hali boshlanmagan' });
    }
    if (mid.closesAt && now > mid.closesAt) {
      return res.status(403).json({ ok: false, error: 'closed', message: 'Nazorat vaqti tugagan' });
    }

    // Guruh ro'yxati — faqat biriktirilgan talaba
    const studentsSnap = await fb.get('students');
    const students = studentsSnap.exists() ? studentsSnap.val() || {} : {};
    const groupStudents = Object.entries(students)
      .filter(([, s]) => s && s.group_id === mid.groupId)
      .map(([id, s]) => ({ id, ...s }));

    const student = groupStudents.find((s) => nameMatches(name, s));
    if (!student) {
      return res.status(403).json({
        ok: false,
        error: 'not_in_group',
        message: 'Siz bu guruhga biriktirilmagan ekansiz — ism-familiyani guruh ro\'yxatidagidek kiriting yoki o\'qituvchiga murojaat qiling',
      });
    }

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
    if (existing && existing[1].submitted) {
      return res.status(409).json({ ok: false, error: 'already_submitted', message: 'Siz bu nazoratni allaqachon topshirgansiz' });
    }

    const token = existing ? existing[0] : crypto.randomBytes(16).toString('hex');
    const attempt = {
      token,
      studentId: student.id,
      name: `${student.ism || ''} ${student.familiya || ''}`.trim(),
      groupId: mid.groupId,
      joinedAt: existing ? (existing[1].joinedAt || now) : now,
      lat,
      lng,
      accuracy,
      distance,
      ip: req.ip || '',
      submitted: false,
      startedAt: existing ? (existing[1].startedAt || 0) : 0,
      deadline: existing ? (existing[1].deadline || 0) : 0,
      exits: existing ? (existing[1].exits || 0) : 0,
      answers: existing ? (existing[1].answers || {}) : {},
      disqualified: false,
    };
    await fb.set(`midterm_attempts/${midtermId}/${token}`, attempt);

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

/** Faqat imtihonda ko'rsatilgan savollarga tegishli, xavfsiz javoblar. */
function sanitizeAnswers(raw, exam) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  exam.forEach((eq) => {
    const v = src[eq.index] !== undefined ? src[eq.index] : src[String(eq.index)];
    if (v === undefined || v === null) return;
    if (eq.type === 'short_answer') {
      const s = String(v).slice(0, 200);
      if (s.trim()) out[eq.index] = s;
      return;
    }
    if (eq.type === 'multiple_select') {
      if (!Array.isArray(v)) return;
      const arr = [...new Set(v.map((x) => Math.floor(+x)).filter((n) => Number.isInteger(n) && n >= 0 && n < eq.options.length))];
      if (arr.length) out[eq.index] = arr;
      return;
    }
    const n = Math.floor(+v);
    if (Number.isInteger(n) && n >= 0 && n < eq.options.length) out[eq.index] = n;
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
  const testSnap = await fb.get(`users/${mid.ownerId}/tests/${mid.testKey}`);
  if (!testSnap.exists()) return null;
  const test = testSnap.val() || {};
  const questions = Array.isArray(test.questions) ? test.questions : [];
  const exam = buildExamQuestions(questions);
  return { questions, exam };
}

// ── Shohsupa bonusi: eng yuqori 7 talaba avtomatik ball oladi ──
const BONUS_TOP = 7;
const BONUS_POINTS = [7, 6, 5, 4, 3, 2, 1]; // 1-o'rin → 7 ball ... 7-o'rin → 1 ball

async function recomputeBonus(midtermId) {
  const [attSnap, bonusSnap, studentsSnap] = await Promise.all([
    fb.get(`midterm_attempts/${midtermId}`),
    fb.get('midterm_bonus'),
    fb.get('students'),
  ]);
  const attempts = attSnap.exists() ? attSnap.val() || {} : {};
  const ranked = Object.values(attempts)
    .filter((a) => a && a.submitted && !a.disqualified)
    .sort((a, b) => (Number(b.percent) || 0) - (Number(a.percent) || 0)
      || (Number(a.submittedAt) || 0) - (Number(b.submittedAt) || 0))
    .slice(0, BONUS_TOP);

  const awards = ranked.map((a, i) => ({
    studentId: a.studentId || '',
    name: a.name || '—',
    percent: Number(a.percent) || 0,
    rank: i + 1,
    points: BONUS_POINTS[i] || 1,
  }));
  await fb.set(`midterm_bonus/${midtermId}`, { updatedAt: Date.now(), awards });

  // Barcha nazoratlar bo'yicha jami bonusni qayta hisoblash
  const allBonuses = bonusSnap.exists() ? bonusSnap.val() || {} : {};
  allBonuses[midtermId] = { awards };
  const totals = {};
  Object.values(allBonuses).forEach((b) => {
    (b && b.awards ? b.awards : []).forEach((a) => {
      if (!a || !a.studentId) return;
      totals[a.studentId] = (totals[a.studentId] || 0) + (Number(a.points) || 0);
    });
  });
  const students = studentsSnap.exists() ? studentsSnap.val() || {} : {};
  await Promise.all(Object.keys(students).map((sid) => fb.update(`students/${sid}`, {
    bonus_points: totals[sid] || 0,
  }).catch(() => {})));
  return awards;
}

function attemptDeadline(mid, attempt) {
  const fromAttempt = Number(attempt && attempt.deadline) || 0;
  if (fromAttempt) return fromAttempt;
  return Number(mid && mid.closesAt) || 0;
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
    if (attempt.startedAt && attempt.deadline) {
      return res.json({ ok: true, resumed: true, deadline: Number(attempt.deadline), exits: attempt.exits || 0, maxExits: MAX_EXITS });
    }

    const durationMs = (Number(mid.durationMin) || 45) * 60 * 1000;
    const globalClose = Number(mid.closesAt) || 0;
    const deadline = globalClose ? Math.min(globalClose, now + durationMs) : now + durationMs;
    await fb.update(`midterm_attempts/${id}/${token}`, { startedAt: now, deadline });
    return res.json({ ok: true, startedAt: now, deadline, exits: 0, maxExits: MAX_EXITS });
  } catch (err) {
    console.error('[MIDTERM] start error:', err);
    return res.status(500).json({ ok: false, error: 'server', message: 'Server xatosi' });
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
    const answers = sanitizeAnswers(body.answers, loadedExam.exam);
    await fb.update(`midterm_attempts/${id}/${token}`, { answers, savedAt: Date.now() });
    return res.json({ ok: true, savedAt: Date.now() });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'server' });
  }
});

// ── POST /api/midterm/exit — ilova/oynadan chiqib ketishni qayd etish ──
// 3 marta chiqish → diskvalifikatsiya (javoblar saqlanadi, natija bekor).
router.post('/api/midterm/exit', async (req, res) => {
  try {
    const body = req.body || {};
    const id = clean(body.id, 120);
    const token = clean(body.token, 64);
    const loaded = id && /^[a-f0-9]{32}$/.test(token) ? await loadAttempt(id, token) : null;
    if (!loaded) return res.status(404).json({ ok: false, error: 'not_found' });
    const { mid, attempt } = loaded;
    if (attempt.submitted) return res.json({ ok: true, submitted: true, disqualified: !!attempt.disqualified, exits: attempt.exits || 0 });
    if (!attempt.startedAt) return res.json({ ok: true, exits: 0, ignored: true });

    const exits = Math.min(MAX_EXITS, (Number(attempt.exits) || 0) + 1);

    if (exits >= MAX_EXITS) {
      const loadedExam = await loadExam(mid);
      const graded = loadedExam
        ? gradeAnswers(loadedExam.questions, loadedExam.exam, attempt.answers || {})
        : { correct: 0, total: 0, percent: 0, detail: [] };
      await fb.update(`midterm_attempts/${id}/${token}`, {
        exits,
        disqualified: true,
        submitted: true,
        submittedAt: Date.now(),
        reason: 'left_app_3x',
        ...graded,
      });
      await recomputeBonus(id).catch(() => {});
      return res.json({ ok: true, disqualified: true, exits, maxExits: MAX_EXITS });
    }

    await fb.update(`midterm_attempts/${id}/${token}`, { exits, lastExitAt: Date.now() });
    return res.json({ ok: true, exits, maxExits: MAX_EXITS, exitsLeft: MAX_EXITS - exits });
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

    if (attempt.submitted) {
      return res.render('midterm/exam', {
        title: `${mid.title || 'Oraliq nazorat'} — Deborah`,
        mid,
        midtermId: id,
        attempt,
        questions: [],
        done: true,
        disqualified: !!attempt.disqualified,
        exits: Number(attempt.exits) || 0,
        maxExits: MAX_EXITS,
        result: { percent: Number(attempt.percent) || 0, correct: attempt.correct || 0, total: attempt.total || 0 },
        closesAt: mid.closesAt || 0,
        csrfToken: res.locals.csrfToken || '',
      });
    }

    if (mid.status !== 'open' || (mid.closesAt && Date.now() > Number(mid.closesAt) + 120000)) {
      return res.status(410).render('error', { title: 'Vaqt tugadi', message: 'Bu oraliq nazorat yopilgan', status: 410 });
    }

    const loadedExam = await loadExam(mid);
    if (!loadedExam) {
      return res.status(404).render('error', { title: '404', message: 'Test topilmadi', status: 404 });
    }
    const questions = loadedExam.exam;
    if (!questions.length) {
      return res.status(404).render('error', { title: '404', message: 'Testda savollar yo\'q', status: 404 });
    }

    return res.render('midterm/exam', {
      title: `${mid.title || 'Oraliq nazorat'} — Deborah`,
      mid,
      midtermId: id,
      attempt,
      questions,
      done: false,
      disqualified: !!attempt.disqualified,
      started: !!attempt.startedAt,
      savedAnswers: attempt.answers || {},
      exits: Number(attempt.exits) || 0,
      maxExits: MAX_EXITS,
      durationMin: Number(mid.durationMin) || 45,
      deadline: attemptDeadline(mid, attempt),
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
    const answers = Array.isArray(body.answers) ? body.answers : [];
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
    // Autosave qilingan javoblar asos; yuborilgani ustidan yozadi.
    const merged = { ...(attempt.answers || {}), ...sanitizeAnswers(answers, loadedExam.exam) };
    const graded = gradeAnswers(loadedExam.questions, loadedExam.exam, merged);

    await fb.update(`midterm_attempts/${id}/${token}`, {
      answers: merged,
      submitted: true,
      submittedAt: Date.now(),
      ...graded,
    });
    // Natija darhol o'qituvchiga ko'rinadi + shohsupa bonusi qayta hisoblanadi
    await recomputeBonus(id).catch(() => {});

    return res.json({ ok: true, ...graded });
  } catch (err) {
    console.error('[MIDTERM] submit error:', err);
    return res.status(500).json({ ok: false, error: 'server', message: 'Server xatosi' });
  }
});

export default router;
