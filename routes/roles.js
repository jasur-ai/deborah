/**
 * Deborah — Role Workspace Routes (Prompt 68)
 *
 * teacher / student / proctor / marker / board scoped screens in the shared
 * role-aware shell. Security:
 *   - requireRole() — HTML ruxsatsiz → stealth 404, API → 403 JSON.
 *   - UI nav faqat ko'rinishni boshqaradi; har API write path server-side
 *     guard'larga ega (authorization.js ABAC, tenant scope).
 *   - Secret DTO (parol xesh, token) view'larga yuborilmaydi.
 *
 * I18N (S34h): role sahifalari sidebar/nav uchun user settings lang'ini
 * (uz / uz-cyrl / ru / en) resolve qiladi; /student esa to'liq 4 tilda.
 */

import { Router } from 'express';
import { requireRole, ROLE_NAV, can } from '../middleware/roles.js';
import { fb } from '../firebase/admin.js';
import { htmlLangOf } from '../data/panel-i18n.js';
import { USER_PAGES, pageLangResolve, PAGE_HTML_LANG } from '../data/user-pages-i18n.js';
import { hasActiveMfa } from '../src/modules/auth/mfa-totp.js';
import { mergeDuplicateGroups } from '../src/modules/groups/dedupe.js';
import { provisionStudentAccounts, compareStudentsInGroup } from '../src/modules/students/credentials.js';
import { getTeacherStudentBonuses } from '../src/modules/students/cast-bonus.js';
import { listAccessiblePublicTests } from '../src/modules/tests/visibility.js';
import { listUserCastGames } from '../services/cast/game-history.js';

const router = Router();

/** User settings'dagi tilni o'qib, rol sahifasi kontekstini yig'adi. */
async function langCtx(req) {
  const { resolveAuthLang, AUTH_COPY } = await import('../data/auth-i18n.js');
  let raw = 'uz';
  try {
    const k = req.session?.user?.safeKey;
    if (k) {
      const snap = await fb.get(`users/${k}/settings/lang`);
      if (snap.exists() && snap.val()) raw = snap.val();
    }
  } catch (_) { /* fail-soft → uz */ }
  const authLang = resolveAuthLang(raw);
  const pLang = pageLangResolve(raw);
  return {
    langRaw: raw,
    lang: authLang,          // auth copy tili
    pageLang: pLang,         // page copy tili
    htmlLang: PAGE_HTML_LANG[pLang] || htmlLangOf(pLang),
    fullCopy: AUTH_COPY[authLang] || AUTH_COPY.uz,
    copy: {
      sidebar: (AUTH_COPY[authLang] || AUTH_COPY.uz).sidebar,
      header: (AUTH_COPY[authLang] || AUTH_COPY.uz).header,
    },
    // ROLE_NAV label'larini tilga moslash — joriy til bo'yicha YASSI dict
    navCopy: Object.fromEntries(Object.entries(USER_PAGES.nav).map(([k, v]) => [k, v[pLang] || v.uz || ''])),
    navLang: pLang,
  };
}

/** EJS'ga rol kontekstini uzatish (hech qanday secret DTO yo'q). */
function roleLocals(role, active, extra = {}) {
  return {
    role,
    // roleLabel: sidebar AUTH copy bo'yicha tarjima qiladi (ru/en/uz-cyrl)
    navItems: ROLE_NAV[role] || ROLE_NAV.default,
    active, // sidebar uchun: workspace path (masalan '/teacher')
    title: extra.title,
    ...extra,
  };
}

// ── Teacher Workspace (Overview / Courses / Assessments / Grading / Muhitlarim) ──
// S22 matritsa: monitoring = FAQAT o'zi yaratgan muhitlar; tayyor mock/subtest
// kutubxonasi teacher'ga ko'rinmaydi (imtihon tayyorlash maxsadi bilan).
router.get('/teacher', requireRole('teacher'), async (req, res) => {
  const role = 'teacher';
  // 12/2026: o'qituvchi paneli — Talabalar, Testlarim, Cast boshqaruv.
  // Kuzatuv va Imtihon DELETE qilinmadi, MUZLATILDI: eski havolalar ishlaydi,
  // lekin bo'lim o'rniga "muzlatilgan" ekrani ko'rsatiladi.
  const TAB_ALIAS = {
    overview: 'frozen',
    courses: 'tests',
    assessments: 'tests',
    grading: 'tests',
    ai: 'tests',
    environments: 'cast',
  };
  const requested = String(req.query.tab || '');
  const frozenLabel = requested === 'monitor' || requested === 'overview' ? 'Kuzatuv'
    : requested === 'exams' ? 'Imtihon'
      : '';
  const tab = frozenLabel
    ? 'frozen'
    : (TAB_ALIAS[requested] || (['students', 'tests', 'cast'].includes(requested) ? requested : 'students'));
  const canOverride = can(role, 'grade:override');
  const canPublish = can(role, 'test:publish');
  const username = req.session?.user?.username || '';
  const safeKey = req.session?.user?.safeKey || '';

  // Real ma'lumotlar: o'z testlari + o'zi host qilgan Cast sessiyalari + mashq tarixi
  // + o'ziga biriktirilgan guruhlar va ularning talabalari ("Talabalar" tabi).
  let ctx;
  let myTests = [];
  let sharedTeacherTests = [];
  let mySessions = [];
  let practiceCount = 0;
  let teacherGroups = [];
  let studentCount = 0;
  let mfaActive = false;
  try {
    const [
      ctxRes,
      testsSnap,
      sessionsSnap,
      histSnap,
      groupsSnap,
      studentsSnap,
      castBonusSnap,
      pubList,
      castHist,
      mfaRes,
    ] = await Promise.all([
      langCtx(req),
      fb.get(`users/${safeKey}/tests`),
      fb.get('game_sessions'),
      fb.get(`users/${safeKey}/practice_history`),
      fb.get('groups'),
      fb.get('students'),
      fb.get('cast_bonus'),
      listAccessiblePublicTests({ safeKey, role }, { excludeSelf: true }).catch(() => []),
      listUserCastGames(req.session.user, { filter: 'all' }).catch(() => ({ games: [] })),
      safeKey ? hasActiveMfa(safeKey).catch(() => false) : Promise.resolve(false),
    ]);
    ctx = ctxRes;
    mfaActive = !!mfaRes;

    const groupsObj = groupsSnap.exists() ? groupsSnap.val() || {} : {};
    const studentsObj = studentsSnap.exists() ? studentsSnap.val() || {} : {};
    const castBonusObj = castBonusSnap.exists() ? castBonusSnap.val() || {} : {};
    // Har bir o'qituvchi faqat o'zi qo'ygan / o'tkazgan Cast bonus ballarini ko'radi!
    const myBonuses = getTeacherStudentBonuses(castBonusObj, { safeKey, username });
    const owned = Object.entries(groupsObj).filter(([, g]) =>
      g && (g.teacherId === safeKey || g.teacherId === username));
    const studentsOfGroup = (gid) => Object.entries(studentsObj)
      .filter(([, s]) => s && s.group_id === gid)
      .map(([id, s]) => ({
        id,
        ism: s.ism || '',
        familiya: s.familiya || '',
        kurs: s.kurs || '',
        yonalish: s.yonalish || '',
        group_id: s.group_id || '',
        order_no: s.order_no || 0,
        login: s.login || '',
        initial_password: s.credentials_claimed ? '' : (s.initial_password || ''),
        credentials_claimed: !!s.credentials_claimed,
        email: s.email || '',
        bonus_points: myBonuses.get(id) || 0,
        sort_order: s.sort_order,
        created_at: s.created_at,
      }))
      .sort(compareStudentsInGroup);

    teacherGroups = owned
      .map(([id, g]) => ({
        id,
        title: g.title || id,
        kurs: g.kurs || '',
        yonalish: g.yonalish || '',
        students: studentsOfGroup(id),
      }))
      .sort((a, b) => String(a.title).localeCompare(String(b.title), 'uz'));
    studentCount = teacherGroups.reduce((sum, g) => sum + g.students.length, 0);
    if (testsSnap.exists()) {
      myTests = Object.entries(testsSnap.val() || {})
        .map(([key, v]) => ({
          key,
          name: v?.name || key,
          count: v?.questions?.length || 0,
          createdAt: v?.created_at || v?.created || 0,
          updatedAt: v?.updated_at || v?.created_at || v?.created || 0,
          subject: v?.subject || '',
          isPublic: !!v?.isPublic,
        }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 200);
    }
    try {
      sharedTeacherTests = (await Promise.all((pubList || []).map(async (p) => {
        if (!p || !p.authorUid || !p.testKey) return null;
        try {
          const tSnap = await fb.get(`users/${p.authorUid}/tests/${p.testKey}`);
          if (!tSnap.exists()) return null;
          const tv = tSnap.val() || {};
          if (tv.isPublic !== true) return null;
          return {
            key: p.testKey,
            ownerId: p.authorUid,
            authorName: p.authorName || p.authorUid,
            name: tv.name || p.name || p.testKey,
            count: Array.isArray(tv.questions) ? tv.questions.length : (p.count || 0),
            pubValue: `pub:${p.authorUid}__${p.testKey}`,
          };
        } catch (_) {
          return null;
        }
      }))).filter(Boolean);
      sharedTeacherTests.sort((a, b) => String(a.name).localeCompare(String(b.name), 'uz'));
    } catch (_) {}
    if (sessionsSnap.exists()) {
      mySessions = Object.entries(sessionsSnap.val() || {})
        .filter(([, v]) => v && typeof v.host === 'string' && v.host === username)
        .map(([code, v]) => ({
          code,
          testName: v.test_name || 'Test',
          players: Object.keys(v.players || {}).length,
          status: v?.state?.status || 'waiting',
          createdAt: v.created_at || 0,
        }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 30);
    }
    try {
      const seenCast = new Set(mySessions.map((s) => s.sessionId).filter(Boolean));
      const castSessions = (castHist.games || [])
        .filter((g) => g && g.sessionId && !seenCast.has(g.sessionId))
        .map((g) => ({
          sessionId: g.sessionId,
          isCastGame: true,
          code: g.joinCode || 'CAST',
          testName: g.title || 'Cast o‘yini',
          players: g.playerCount || 0,
          topScore: g.topScore || 0,
          status: g.lifecycle?.isArchived ? 'archived' : 'ended',
          createdAt: g.endedAt || g.createdAt || 0,
        }));
      mySessions = [...castSessions, ...mySessions]
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 40);
    } catch (_) {}
    if (histSnap.exists()) practiceCount = Object.keys(histSnap.val() || {}).length;
  } catch (_) {
    /* fb yo'q — bo'sh ko'rsatamiz */
    if (!ctx) ctx = await langCtx(req);
  }

  res.render('role/teacher', roleLocals(role, `/teacher?tab=${tab === 'frozen' ? 'students' : tab}`, {
    title: "O'qituvchi ish maydoni",
    tab,
    canOverride,
    canPublish,
    username,
    myTests,
    sharedTeacherTests,
    mySessions,
    practiceCount,
    teacherGroups,
    studentCount,
    frozenLabel,
    mfaActive,
    isVip: !!req.session?.user?.isVip,
    csrfToken: res.locals.csrfToken || req.session?.csrfToken || '',
    ...ctx,
  }));
});

// ── Student Workspace (Portfolio bo'limi olib tashlangan, 09/2026) ──
router.get('/student', requireRole('student'), async (req, res) => {
  const role = 'student';
  const ctx = await langCtx(req);
  const sc = USER_PAGES.student;
  res.render('role/student', roleLocals(role, '/student', {
    title: (sc.h1[ctx.pageLang] || 'Talaba ish maydoni') + ' — Deborah',
    canAttempt: can(role, 'attempt:create'),
    canReadResult: can(role, 'result:read'),
    username: req.session?.user?.username || '',
    pageCopy: sc,
    ...ctx,
  }));
});

// ── Proctor Workspace (Live monitoring) ──
router.get('/proctor', requireRole('proctor'), async (req, res) => {
  const role = 'proctor';
  const ctx = await langCtx(req);
  res.render('role/proctor', roleLocals(role, '/proctor', {
    title: 'Proktor — jonli monitoring',
    canPause: can(role, 'attempt:pause'),
    canTerminate: can(role, 'attempt:terminate'),
    username: req.session?.user?.username || '',
    ...ctx,
  }));
});

// ── Marker Workspace (Grading queue) ──
router.get('/marker', requireRole('marker'), async (req, res) => {
  const role = 'marker';
  const ctx = await langCtx(req);
  res.render('role/marker', roleLocals(role, '/marker', {
    title: 'Baholovchi — grading queue',
    canScore: can(role, 'grade:score'),
    username: req.session?.user?.username || '',
    ...ctx,
  }));
});

// ── Board Workspace (Ratification) ──
router.get('/board', requireRole('board'), async (req, res) => {
  const role = 'board';
  const ctx = await langCtx(req);
  res.render('role/board', roleLocals(role, '/board', {
    title: "Hay'at — ratifikatsiya",
    canRatify: can(role, 'result:ratify'),
    username: req.session?.user?.username || '',
    ...ctx,
  }));
});

export default router;
