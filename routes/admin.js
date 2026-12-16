/**
 * Deborah — Admin Panel Routes
 * Users, Fans (Mock), PRE Tests, Results, Stats
 */

import { Router } from 'express';
import { fb } from '../firebase/admin.js';
import { requireAdmin, requireAdminMfaStepUp } from '../middleware/auth.js';
// AUTH A-30: privileged action audit (admin:action)
import { AUDIT_ACTIONS, logAuthEvent } from '../src/modules/auth/audit.js';
import { recordMetric } from '../src/telemetry/index.js';
import { DB_PATHS } from '../utils/constants.js';
import crypto from 'crypto';
import { safeKey } from '../utils/helpers.js';
import { getMfaStatus } from '../src/modules/auth/mfa-totp.js';
import { ADMIN_MFA_ACCOUNT } from '../src/modules/auth/admin-security.js';
// AUTH A-19/B-15: teacher approval + B-34 signup review queue + teacher invites
import teacherRoutes from './admin/teachers.js';
import teacherInviteRoutes from './admin/teacher-invites.js';
// BUG-029: Barcha funksiyalar — bir ko'rinish indeks (sidebar'dan avto-katalog)
import adminIndexRoutes from './admin/index.js';
import signupReviewRoutes from './admin/signup-reviews.js';
// Student management — talaba/guruh boshqaruvi
import studentRoutes from './admin/students.js';
// Subtest + Mock yakuniy banklari boshqaruvi (/admin/yakuniy)
import examBankAdminRoutes from './admin/exam-banks.js';
// C4-08: institution governance — policy CRUD, publish, diff, migration preview, audit export
import {
  createInstitutionPolicy,
  updateDraftPolicy,
  publishPolicy,
  deprecatePolicy,
  bumpPolicyVersion,
  diffPolicies,
  resolveEffectivePolicy,
  assertInstitutionPolicyNotBypassed,
  isApprovedPreset,
  migrationPreviewForSavedPresets,
  pinSessionPolicy,
  governanceAuditExport,
  isSameTenant,
  INSTITUTION_POLICY_ROOT,
  INSTITUTION_POLICY_PATH,
} from '../services/cast/institution-policy.js';
import { PRESET_REGISTRY } from '../services/cast/presets.js';

const router = Router();

router.use(requireAdmin);
router.use(teacherRoutes);
router.use(teacherInviteRoutes);
router.use(adminIndexRoutes); // GET /admin/index — BUG-029
router.use(signupReviewRoutes);
router.use(studentRoutes);
router.use(examBankAdminRoutes);

// ── Dashboard ──
async function computeAdminOverview() {
  const [
    usersSnap,
    gamesSnap,
    fansSnap,
    resultsSnap,
    castHistSnap,
    castSessSnap,
    midtermsSnap,
    midtermAttSnap,
    examBanksSnap,
    examResultsPubSnap,
    studentsSnap,
    groupsSnap,
    publicTestsSnap,
  ] = await Promise.all([
    fb.get(DB_PATHS.USERS).catch(() => null),
    fb.get(DB_PATHS.GAME_SESSIONS).catch(() => null),
    fb.get(DB_PATHS.MOCK_FANS).catch(() => null),
    fb.get(DB_PATHS.RESULTS).catch(() => null),
    fb.get('cast_game_history').catch(() => null),
    fb.get('cast_sessions').catch(() => null),
    fb.get('midterms').catch(() => null),
    fb.get('midterm_attempts').catch(() => null),
    fb.get('exam_banks').catch(() => null),
    fb.get('exam_bank_results/public').catch(() => null),
    fb.get('students').catch(() => null),
    fb.get('groups').catch(() => null),
    fb.get(DB_PATHS.PUBLIC_TESTS).catch(() => null),
  ]);

  const users = usersSnap?.exists?.() ? (usersSnap.val() || {}) : {};
  const games = gamesSnap?.exists?.() ? (gamesSnap.val() || {}) : {};
  const fans = fansSnap?.exists?.() ? (fansSnap.val() || {}) : {};
  const results = resultsSnap?.exists?.() ? (resultsSnap.val() || {}) : {};
  const castHistory = castHistSnap?.exists?.() ? (castHistSnap.val() || {}) : {};
  const castSessions = castSessSnap?.exists?.() ? (castSessSnap.val() || {}) : {};
  const midterms = midtermsSnap?.exists?.() ? (midtermsSnap.val() || {}) : {};
  const midtermAttempts = midtermAttSnap?.exists?.() ? (midtermAttSnap.val() || {}) : {};
  const examBanks = examBanksSnap?.exists?.() ? (examBanksSnap.val() || {}) : {};
  const examResultsPub = examResultsPubSnap?.exists?.() ? (examResultsPubSnap.val() || {}) : {};
  const students = studentsSnap?.exists?.() ? (studentsSnap.val() || {}) : {};
  const groups = groupsSnap?.exists?.() ? (groupsSnap.val() || {}) : {};
  const publicTests = publicTestsSnap?.exists?.() ? (publicTestsSnap.val() || {}) : {};

  let totalTests = 0;
  let studentsCount = 0;
  let teachersCount = 0;
  let teacherPendingCount = 0;
  let blockedCount = 0;
  let vipCount = 0;
  let newLast7d = 0;
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

  Object.values(users).forEach((u) => {
    if (!u || typeof u !== 'object') return;
    totalTests += u.tests ? Object.keys(u.tests).length : 0;
    const r = u.role || 'student';
    if (r === 'teacher') teachersCount += 1;
    else if (r === 'teacher_pending') teacherPendingCount += 1;
    else if (r === 'student') studentsCount += 1;
    if (u.status === 'blocked') blockedCount += 1;
    if (u.isVip) vipCount += 1;
    if (Number(u.created_at || 0) >= weekAgo) newLast7d += 1;
  });

  let activeLegacyGames = 0;
  Object.values(games).forEach((g) => {
    if (g?.state?.status && g.state.status !== 'ended') activeLegacyGames += 1;
  });

  let liveCastSessions = 0;
  Object.values(castSessions).forEach((s) => {
    const ph = s?.state?.phase || s?.meta?.status;
    if (ph && ph !== 'ENDED' && ph !== 'ended') liveCastSessions += 1;
  });

  let activeCastGames = 0;
  let archivedCastGames = 0;
  let castPlayersTotal = 0;
  const mergedRecentGames = [];

  Object.entries(castHistory).forEach(([id, rec]) => {
    if (!rec || typeof rec !== 'object') return;
    if (rec.status === 'archived') archivedCastGames += 1;
    else activeCastGames += 1;
    const pCount = Number(rec.playerCount || (Array.isArray(rec.players) ? rec.players.length : 0));
    castPlayersTotal += pCount;
    mergedRecentGames.push({
      id,
      source: 'cast_history',
      code: rec.joinCode || id,
      testName: rec.title || 'Cast o‘yini',
      host: rec.ownerName || rec.ownerId || '',
      date: Number(rec.endedAt || rec.createdAt || 0),
      totalPlayers: pCount,
      questionCount: Number(rec.questionCount || 0),
      status: rec.status || 'active',
      leaderboard: (Array.isArray(rec.podium) ? rec.podium : []).map((p) => ({
        name: p.displayAlias || 'Ishtirokchi',
        score: Number(p.score || 0),
        rank: p.rank || 0,
      })),
    });
  });

  let legacyPlayersTotal = 0;
  Object.entries(results).forEach(([code, r]) => {
    if (!r || typeof r !== 'object') return;
    const pCount = Number(r.totalPlayers || 0);
    legacyPlayersTotal += pCount;
    mergedRecentGames.push({
      id: code,
      source: 'legacy',
      code,
      testName: r.test_name || 'Test',
      host: r.host || '',
      date: Number(r.date || 0),
      totalPlayers: pCount,
      questionCount: 0,
      status: 'legacy',
      leaderboard: Array.isArray(r.leaderboard) ? r.leaderboard : [],
    });
  });

  mergedRecentGames.sort((a, b) => (b.date || 0) - (a.date || 0));

  let openMidterms = 0;
  let closedMidterms = 0;
  Object.values(midterms).forEach((m) => {
    if (!m || typeof m !== 'object') return;
    if (m.status === 'open') openMidterms += 1;
    else if (m.status === 'closed') closedMidterms += 1;
  });

  let totalMidtermAttempts = 0;
  Object.values(midtermAttempts).forEach((byMid) => {
    if (byMid && typeof byMid === 'object') {
      totalMidtermAttempts += Object.keys(byMid).length;
    }
  });

  let totalBankQuestions = 0;
  let totalSubtestSlices = 0;
  Object.values(examBanks).forEach((b) => {
    if (!b || typeof b !== 'object') return;
    const qLen = Array.isArray(b.questions) ? b.questions.length : (Number(b.count) || 0);
    totalBankQuestions += qLen;
    totalSubtestSlices += qLen > 0 ? Math.ceil(qLen / 25) : 0;
  });

  let totalBankPublicEntries = 0;
  Object.values(examResultsPub).forEach((byTarget) => {
    if (byTarget && typeof byTarget === 'object') {
      totalBankPublicEntries += Object.keys(byTarget).length;
    }
  });

  const fanStats = Object.entries(fans).map(([k, f]) => ({
    name: f?.name || k,
    count: f?.count || (f?.questions?.length || 0),
    attempts: f?.attempts || 0,
  }));

  const userCount = Object.keys(users).length;
  const totalCastGames = Object.keys(castHistory).length;
  const totalResults = totalCastGames + Object.keys(results).length;
  const totalPlayers = castPlayersTotal + legacyPlayersTotal;
  const activeGames = activeLegacyGames + liveCastSessions;

  return {
    users,
    stats: {
      usersCount: userCount,
      studentsCount,
      teachersCount,
      teacherPendingCount,
      blockedCount,
      vipCount,
      newLast7d,
      gamesCount: Math.max(Object.keys(games).length, totalCastGames) + (Object.keys(castSessions).length > 0 ? 0 : 0),
      castGamesCount: totalCastGames,
      activeCastGames,
      archivedCastGames,
      liveCastSessions,
      testsCount: totalTests,
      publicTestsCount: Object.keys(publicTests).length,
      fansCount: Object.keys(fans).length,
      midtermsCount: Object.keys(midterms).length,
      openMidterms,
      closedMidterms,
      totalMidtermAttempts,
      examBanksCount: Object.keys(examBanks).length,
      totalBankQuestions,
      totalSubtestSlices,
      totalBankPublicEntries,
      studentsRegistryCount: Object.keys(students).length,
      groupsCount: Object.keys(groups).length,
      resultsCount: totalResults,
      totalPlayers,
      activeGames,
    },
    apiStats: {
      userCount,
      totalTests,
      publicTestsCount: Object.keys(publicTests).length,
      activeGames,
      liveCastSessions,
      castGamesCount: totalCastGames,
      activeCastGames,
      archivedCastGames,
      resultsCount: totalResults,
      totalPlayers,
      avgPlayers: totalResults > 0 ? Math.round((totalPlayers / totalResults) * 10) / 10 : 0,
      fansCount: Object.keys(fans).length,
      fanStats,
      roleBreakdown: {
        student: studentsCount,
        teacher: teachersCount,
        teacherPending: teacherPendingCount,
        blocked: blockedCount,
        vip: vipCount,
        newLast7d,
      },
      midterms: {
        total: Object.keys(midterms).length,
        open: openMidterms,
        closed: closedMidterms,
        attempts: totalMidtermAttempts,
      },
      yakuniy: {
        banks: Object.keys(examBanks).length,
        subtests: totalSubtestSlices,
        mocks: Object.keys(examBanks).length,
        questions: totalBankQuestions,
        publicRecords: totalBankPublicEntries,
      },
      registry: {
        students: Object.keys(students).length,
        groups: Object.keys(groups).length,
      },
      recentGames: mergedRecentGames.slice(0, 10),
    },
    mergedRecentGames,
  };
}

router.get('/dashboard', async (req, res) => {
  try {
    const [overview, adminMfaActive] = await Promise.all([
      computeAdminOverview(),
      getMfaStatus(ADMIN_MFA_ACCOUNT).then((s) => s.status === 'active').catch(() => false),
    ]);
    const users = overview.users;
    const stats = overview.stats;

    res.render('admin/dashboard', {
      title: 'Admin Panel',
      stats,
      users: Object.entries(users)
        .sort((a, b) => (b[1].created_at || 0) - (a[1].created_at || 0))
        // STYLE S33.03: password hash/client hech qachon API'ga chiqmaydi
        .map(([key, u]) => ({
          key,
          username: u.username || key,
          name: u.name || u.username || key,
          email: u.email || null,
          role: u.role || 'student',
          status: u.status || 'active',
          created_at: u.created_at || 0,
          tests: u.tests ? Object.keys(u.tests).length : 0,
          isVip: !!u.isVip,
          vipGrantedBy: u.vipGrantedBy || null,
          vipGrantedAt: u.vipGrantedAt || null,
        })),
      fans: [],
      preGroups: [],
      results: [],
      // 12/2026: faqat faol pane'lar — VIP/governance kabi muzlatilgan tablar
      // query orqali ham ochilmaydi.
      activeTab: ['danger', 'fans', 'pre', 'results', 'stats'].includes(req.query.tab) ? req.query.tab : 'danger',
      csrfToken: req.session?.csrfToken || '',
      adminMfaActive,
      // AUTH D-10 §13: 4 til admin copy (AUTH_COPY[lang].admin)
      adminCopy: await adminCopyFor(req),
    });
  } catch (err) {
    console.error('Admin dashboard error:', err);
    res.render('admin/dashboard', {
      title: 'Admin Panel',
      stats: { usersCount: 0, gamesCount: 0, testsCount: 0, fansCount: 0 },
      users: [], fans: [], preGroups: [], results: [],
      activeTab: 'danger',
      adminMfaActive: true,
      error: err.message,
      adminCopy: await adminCopyFor(req),
    });
  }
});

// AUTH D-10 §13: admin UI copy — 4 til (AUTH_COPY[lang].admin).
// users/audit JS `window.__ADMIN_COPY__` dan o'qiydi (yo'q bo'lsa fallback).
async function adminCopyFor(req) {
  try {
    const { resolveAuthLang, AUTH_COPY } = await import('../data/auth-i18n.js');
    return AUTH_COPY[resolveAuthLang(String(req.query.lang || 'uz'))]?.admin || {};
  } catch (_) {
    return {};
  }
}

// ── C-08: User Management sahifasi (ro'yxat, qidiruv, filter, pagination) ──
// Alohida sahifa — dashboard'dan ajratilgan (C-08 §06: views/admin/users.ejs)
// ── S22: Admin "Profilim" — session identiteti, MFA holati, oxirgi amallar ──
router.get('/profile', async (req, res) => {
  try {
    const admin = req.session?.admin || {};
    // Oxirgi o'z amallari (audit logdan)
    let recent = [];
    try {
      const snap = await fb.get('audit_logs');
      if (snap.exists()) {
        const all = typeof snap.val === 'function' ? snap.val() : {};
        recent = Object.values(all)
          .filter((e) => e && (e.actorId === admin.username || e.userId === admin.username))
          .sort((a, b) => (b.at || b.timestamp || 0) - (a.at || a.timestamp || 0))
          .slice(0, 10)
          .map((e) => ({ action: e.action || e.type || '-', at: e.at || e.timestamp || 0, outcome: e.outcome || '-' }));
      }
    } catch (_) {}
    res.render('admin/profile', {
      title: 'Profilim',
      csrfToken: req.session?.csrfToken || '',
      adminName: admin.username || 'admin',
      adminCopy: await adminCopyFor(req),
      profile: {
        username: admin.username || '-',
        // S30: MFA holati DB'dan (mfa_totp/admin) — sessiya flagidan mustaqil,
        // yangi sessiyada ham "MFA yoqilgan" to'g'ri ko'rinadi.
        mfaEnrolled: !!admin.mfaEnrolled || !!admin.mfa
          || (await getMfaStatus(ADMIN_MFA_ACCOUNT).then((s) => s.status === 'active').catch(() => false)),
        loginAt: admin.loginAt || admin.createdAt || null,
        loginIp: admin.loginIp || null,
        sessionExpires: req.session?.cookie?.expires || null,
      },
      recent,
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

router.get('/users', async (req, res) => {
  try {
    res.render('admin/users', {
      title: 'Foydalanuvchilar',
      csrfToken: req.session?.csrfToken || '',
      adminName: req.session?.admin?.username || 'admin',
      adminCopy: await adminCopyFor(req),
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// ── C-09: Audit dashboard sahifasi (auth_audit ro'yxati + aggregate'lar) ──
router.get('/audit', async (req, res) => {
  try {
    res.render('admin/audit', {
      title: 'Audit jurnali',
      csrfToken: req.session?.csrfToken || '',
      adminName: req.session?.admin?.username || 'admin',
      adminCopy: await adminCopyFor(req),
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// ── AUTH D-32 §26 + E-07: Email cost dashboard (email_cost/{YYYY-MM}/{provider} + budget) ──
router.get('/email-cost', async (req, res) => {
  try {
    const snap = await fb.get('email_cost');
    const raw = snap.exists() ? snap.val() || {} : {};
    const rows = [];
    let totalCost = 0;
    let totalCount = 0;
    for (const [month, providers] of Object.entries(raw)) {
      for (const [provider, rec] of Object.entries(providers || {})) {
        const cost = Number(rec.cost || 0);
        const count = Number(rec.count || 0);
        totalCost += cost;
        totalCount += count;
        rows.push({ month, provider, cost, count, updatedAt: rec.updatedAt || 0 });
      }
    }
    rows.sort((a, b) => (b.month + '|' + b.provider).localeCompare(a.month + '|' + a.provider));
    const { budgetStatus, getBudgetAlerts } = await import('../src/modules/email/budget.js');
    const { activeProvider, getProviderOrder } = await import('../src/modules/email/provider.js');
    const [status, alerts] = await Promise.all([budgetStatus(), getBudgetAlerts()]);
    res.render('admin/email-cost', {
      title: 'Email xarajat',
      rows,
      totalCost: Math.round(totalCost * 1000) / 1000,
      totalCount,
      monthCost: status.monthCost,
      budget: status.budget,
      budgetSource: status.budgetSource,
      overBudget: status.level === 'exceeded',
      level: status.level, // ok | warn | exceeded (E-07)
      pct: status.pct,
      warnThresholdPct: status.warnThresholdPct,
      alerts,
      month: status.month,
      csrfToken: req.session?.csrfToken || '',
      budgetMsg: req.query.budget === 'saved' ? 'saved' : req.query.budget === 'invalid' ? 'invalid' : '',
      activeEmailProvider: activeProvider(),
      providerOrder: getProviderOrder(),
      testStatus: req.query.test === 'ok' ? 'ok' : req.query.test === 'fail' ? 'fail' : '',
      testProvider: String(req.query.provider || '').slice(0, 32),
      testErr: String(req.query.err || '').slice(0, 180),
      adminName: req.session?.admin?.username || 'admin',
      adminCopy: await adminCopyFor(req),
    });
  } catch (err) {
    console.error('Email cost dashboard error:', err);
    res.status(500).send(err.message);
  }
});

// ── E-07: Monthly report CSV download (admin) ──
router.get('/email-cost/report.csv', async (req, res) => {
  try {
    const { monthlyReportCsv } = await import('../src/modules/email/budget.js');
    const csv = await monthlyReportCsv(String(req.query.month || '').slice(0, 7) || null);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="email-cost-${Date.now()}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// ── E-07: Budget config (admin) — DB'ga yozadi, env faqat default ──
router.post('/email-cost/budget', async (req, res) => {
  try {
    const { setBudgetConfig } = await import('../src/modules/email/budget.js');
    const result = await setBudgetConfig(req.body?.amount, req.session?.admin?.username || 'admin');
    res.redirect(`/admin/email-cost?budget=${result.ok ? 'saved' : 'invalid'}`);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// ── Admin Email Sinov: haqiqiy provayder (Resend / Webhook / Brevo / ...) orqali sinov xati ──
router.post('/email-cost/test', async (req, res) => {
  try {
    const to = String(req.body?.to || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) {
      return res.redirect('/admin/email-cost?test=fail&err=Email+manzil+notogri');
    }
    const { sendEmail } = await import('../src/modules/email/provider.js');
    const from = process.env.EMAIL_FROM || 'Deborah <no-reply@deborah.uz>';
    const result = await sendEmail({
      from,
      to,
      subject: 'Deborah — Email ulanish sinovi',
      html: `<p>Assalomu alaykum! Bu <strong>Deborah</strong> tizimidan yuborilgan sinov xati.</p><p>Vaqt: ${new Date().toISOString()}</p>`,
      text: `Assalomu alaykum! Bu Deborah tizimidan yuborilgan sinov xati. Vaqt: ${new Date().toISOString()}`,
      tag: 'admin_test',
    });
    const prov = encodeURIComponent(result.provider || '');
    if (result.ok) {
      return res.redirect(`/admin/email-cost?test=ok&provider=${prov}`);
    }
    const err = encodeURIComponent(String(result.error || 'Yuborib bolmadi').slice(0, 140));
    return res.redirect(`/admin/email-cost?test=fail&provider=${prov}&err=${err}`);
  } catch (err) {
    const msg = encodeURIComponent(String(err.message || 'error').slice(0, 140));
    return res.redirect(`/admin/email-cost?test=fail&err=${msg}`);
  }
});

// ── C-11: Roster import sahifasi (HEMIS Excel/CSV — staging→mapping→diff→commit) ──
router.get('/roster', async (req, res) => {
  try {
    const { ROSTER_COPY, resolveRosterLang } = await import('../data/roster-i18n.js');
    const lang = resolveRosterLang(String(req.query.lang || 'uz'));
    res.render('admin/roster', {
      title: 'Roster import',
      csrfToken: req.session?.csrfToken || '',
      adminName: req.session?.admin?.username || 'admin',
      rosterCopy: ROSTER_COPY[lang] || ROSTER_COPY.uz,
      rosterLang: lang,
    });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// ── C-09 §06: Audit ro'yxati — filter (action/method/outcome), qidiruv, pagination ──
router.get('/api/audit', async (req, res) => {
  try {
    const { listAuthAudit } = await import('../src/modules/auth/audit.js');
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 25));
    const now = Date.now();
    const range = String(req.query.range || '24h');
    const rangeMs = range === '7d' ? 7 * 86400000 : range === '30d' ? 30 * 86400000 : 24 * 3600000;
    const result = await listAuthAudit({
      action: String(req.query.action || ''),
      method: String(req.query.method || ''),
      outcome: String(req.query.outcome || ''),
      q: String(req.query.q || ''),
      from: now - rangeMs,
      to: now,
      page,
      pageSize,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── C-09 §07: Aggregate'lar — login rate, lockout, teacher, risk, HIBP, abuse ──
router.get('/api/audit/aggregates', async (req, res) => {
  try {
    const { auditAggregates } = await import('../src/modules/auth/audit.js');
    const now = Date.now();
    const range = String(req.query.range || '24h');
    const rangeMs = range === '7d' ? 7 * 86400000 : range === '30d' ? 30 * 86400000 : 24 * 3600000;
    const agg = await auditAggregates({ from: now - rangeMs, to: now });
    // Login success/fail rate (%) — aggregate'lar uchun
    const totalAuth = agg.login_success + agg.login_fail;
    agg.login_fail_rate = totalAuth ? Math.round((agg.login_fail / totalAuth) * 100) : 0;
    res.json(agg);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * AUTH D-10 §26: CSV hujayra — formula-injection himoyasi (OWASP / ODF 1.2).
 * `=`/`+`/`-`/`@` (boshlang'ich bo'shliq/tab bilan ham) bilan boshlanadigan
 * qiymatlar Excel'da formula sifatida ishga tushishi mumkin — `'` prefiks
 * qo'shib, matn sifatida ochilishi kafolatlanadi. Boshqa hamma belgilar
 * o'zgarishsiz (ip_hash/action/actor_id allaqachon PII-minimal).
 */
function csvCell(value) {
  let s = String(value == null ? '' : value);
  if (/^[\t\r\x20]*[=+\-@]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

// ── C-09 §09: Security report eksport CSV (PII minimal — hash'lar) ──
router.get('/api/audit/export', async (req, res) => {
  try {
    const { listAuthAudit } = await import('../src/modules/auth/audit.js');
    const now = Date.now();
    const rangeMs = 30 * 86400000; // retention: 30 kun (C-09 §11)
    const result = await listAuthAudit({
      from: now - rangeMs, to: now, page: 1, pageSize: 100000,
    });
    // PII minimal: ts, action, outcome, method, actor_id, ip_hash — detail'da
    // parol/token/OTP bo'lmasligi kafolat (logAuthEvent redaction).
    const header = ['ts', 'action', 'outcome', 'method', 'actor_id', 'ip_hash'];
    const rows = result.items.map((e) => [
      new Date(e.ts).toISOString(), e.action, e.outcome, e.method, e.actor_id, e.ip_hash,
    ]);
    const csv = [header, ...rows]
      .map((r) => r.map(csvCell).join(','))
      .join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="auth-audit-${Date.now()}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API: Load fans ──
router.get('/api/fans', async (req, res) => {
  try {
    const snap = await fb.get(DB_PATHS.MOCK_FANS);
    const fans = snap.val() || {};
    const list = Object.entries(fans)
      .sort((a, b) => (a[1].name || '').localeCompare(b[1].name || ''))
      .map(([key, f]) => ({
        key, name: f.name || key,
        count: f.count || (f.questions ? f.questions.length : 0),
        createdAt: f.createdAt || 0,
      }));
    res.json({ fans: list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API: Save fan ──
router.post('/api/fans/save', async (req, res) => {
  try {
    const { name, questions } = req.body;
    if (!name || !questions?.length) return res.status(400).json({ error: 'Invalid data' });
    const fanKey = safeKey(name) + '_' + Date.now().toString(36);
    const slim = questions.map(q => ({
      num: q.num, text: q.text, correctLetter: q.correctLetter, correctText: q.correctText,
      options: q.options.map(o => ({ text: o.text, letter: o.letter, isCorrect: o.isCorrect }))
    }));
    await fb.set(`${DB_PATHS.MOCK_FANS}/${fanKey}`, { name: name.trim(), count: slim.length, questions: slim, createdAt: Date.now() });
    res.json({ success: true, key: fanKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Strict key validation so empty or traversal keys can never delete a collection root
function isValidDbKey(k) {
  return typeof k === 'string' && /^[A-Za-z0-9_.-]{1,120}$/.test(k);
}

// ── API: Delete fan ──
router.post('/api/fans/delete', async (req, res) => {
  try {
    const key = String(req.body?.key || '').trim();
    if (!isValidDbKey(key)) return res.status(400).json({ error: 'Invalid key' });
    await fb.remove(`${DB_PATHS.MOCK_FANS}/${key}`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API: Update fan questions ──
router.post('/api/fans/update', async (req, res) => {
  try {
    const { key, questions } = req.body;
    const slim = questions.map(q => ({
      num: q.num, text: q.text, correctLetter: q.correctLetter,
      correctText: q.correctText,
      options: q.options.map(o => ({ text: o.text, letter: o.letter, isCorrect: o.isCorrect }))
    }));
    await fb.set(`${DB_PATHS.MOCK_FANS}/${key}/questions`, slim);
    await fb.set(`${DB_PATHS.MOCK_FANS}/${key}/count`, slim.length);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API: Load PRE groups ──
router.get('/api/pre-groups', async (req, res) => {
  try {
    const snap = await fb.get(DB_PATHS.PRE_GROUPS);
    const groups = snap.val() || {};
    const list = Object.entries(groups)
      .sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0))
      .map(([key, g]) => ({
        key, title: g.title || key, chunks: g.chunks || [],
        total: g.total || 0, count: g.count || 0, createdAt: g.createdAt || 0,
      }));
    res.json({ groups: list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API: Save PRE test (supports editKey for editing existing groups) ──
router.post('/api/pre-groups/save', async (req, res) => {
  try {
    const { title, chunks, editKey } = req.body;
    if (!title || !chunks?.length) return res.status(400).json({ error: 'Invalid data' });

    let groupKey = editKey || null;

    if (!groupKey) {
      const groupsSnap = await fb.get(DB_PATHS.PRE_GROUPS);
      const groups = groupsSnap.val() || {};
      for (const [k, g] of Object.entries(groups)) {
        if (g.title === title.trim()) { groupKey = k; break; }
      }
    }

    if (!groupKey) groupKey = safeKey(title) + '_' + Date.now().toString(36);

    const chunkList = chunks.map(c => ({
      id: c.id || Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: c.name || `Subtest ${(c.index || 0) + 1}`,
      questions: c.questions || [],
      count: c.questions?.length || 0,
    }));

    const total = chunkList.reduce((sum, c) => sum + c.count, 0);

    await fb.set(`${DB_PATHS.PRE_GROUPS}/${groupKey}`, {
      title: title.trim(), chunks: chunkList, total, count: chunkList.length,
      createdAt: Date.now(), authorUid: DB_PATHS.PRE_AUTHOR_UID,
    });

    res.json({ success: true, key: groupKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API: Delete PRE group ──
router.post('/api/pre-groups/delete', async (req, res) => {
  try {
    const key = String(req.body?.key || '').trim();
    if (!isValidDbKey(key)) return res.status(400).json({ error: 'Invalid key' });
    await fb.remove(`${DB_PATHS.PRE_GROUPS}/${key}`);
    res.json({ success: true });
  }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ── API: Delete user ──
router.post('/api/users/delete', requireAdminMfaStepUp, async (req, res) => {
  try {
    const key = String(req.body?.key || '').trim();
    if (!isValidDbKey(key)) return res.status(400).json({ error: 'Invalid key' });
    await fb.remove(`${DB_PATHS.USERS}/${key}`);
    try {
      const { revokeByUser } = await import('../src/modules/auth/session-manager.js');
      await revokeByUser(key, { reason: 'admin_delete' });
    } catch (_) { /* session revoke fail-soft */ }
    // AUTH A-30 §10: privileged action audit (kim, qachon, nima, IP hash)
    logAuthEvent({
      action: AUDIT_ACTIONS.ADMIN_ACTION,
      outcome: 'success',
      method: 'admin',
      actorId: req.session?.admin?.username || null,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: { action: 'user:delete', resource: key },
    }).catch(() => {});
    res.json({ success: true });
  }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ── API: Get results (Cast history + legacy results merged) ──
router.get('/api/results', async (req, res) => {
  try {
    const [snap, castSnap] = await Promise.all([
      fb.get(DB_PATHS.RESULTS).catch(() => null),
      fb.get('cast_game_history').catch(() => null),
    ]);
    const legacy = snap?.exists?.() ? (snap.val() || {}) : {};
    const castHist = castSnap?.exists?.() ? (castSnap.val() || {}) : {};
    const list = [];

    Object.entries(castHist).forEach(([id, rec]) => {
      if (!rec || typeof rec !== 'object') return;
      list.push({
        id,
        source: 'cast_history',
        code: rec.joinCode || id,
        testName: rec.title || 'Cast o‘yini',
        host: rec.ownerName || rec.ownerId || '',
        date: Number(rec.endedAt || rec.createdAt || 0),
        totalPlayers: Number(rec.playerCount || (Array.isArray(rec.players) ? rec.players.length : 0)),
        questionCount: Number(rec.questionCount || 0),
        status: rec.status || 'active',
        leaderboard: (Array.isArray(rec.podium) ? rec.podium : []).map((p) => ({
          name: p.displayAlias || 'Ishtirokchi',
          score: Number(p.score || 0),
        })),
      });
    });

    Object.entries(legacy).forEach(([code, r]) => {
      if (!r || typeof r !== 'object') return;
      list.push({
        id: code,
        source: 'legacy',
        code,
        testName: r.test_name || 'Test',
        host: r.host || '',
        date: Number(r.date || 0),
        totalPlayers: Number(r.totalPlayers || 0),
        questionCount: 0,
        status: 'legacy',
        leaderboard: Array.isArray(r.leaderboard) ? r.leaderboard : [],
      });
    });

    list.sort((a, b) => (b.date || 0) - (a.date || 0));
    res.json({ results: list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API: Delete result ──
router.post('/api/results/delete', async (req, res) => {
  try {
    const code = String(req.body?.code || '').trim();
    const id = String(req.body?.id || '').trim();
    const source = String(req.body?.source || '').trim();
    const target = id || code;
    if (!isValidDbKey(target)) return res.status(400).json({ error: 'Invalid code' });
    if (source === 'cast_history') {
      await fb.remove(`cast_game_history/${target}`);
    } else {
      await fb.remove(`${DB_PATHS.RESULTS}/${target}`);
    }
    res.json({ success: true });
  }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ── API: Get stats ──
router.get('/api/stats', async (req, res) => {
  try {
    const overview = await computeAdminOverview();
    res.json(overview.apiStats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── AUTH C-02 §09/§10: Lockout support — block / unblock / unlock ──
// (reauth + MFA step-up + audit — privileged actions)

// Support manual unlock: lockout'ni erta olib tashlash (permanent blok emas)
router.post('/api/users/unlock', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { supportUnlock } = await import('../src/modules/auth/lockout.js');
    const key = String(req.body?.key || '').trim();
    if (!key) return res.status(400).json({ error: 'key required' });
    const result = await supportUnlock(key, {
      actorId: req.session?.admin?.username || 'admin',
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
    if (!result.ok) return res.status(409).json({ error: result.error, code: result.code || 'LOCKED' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin permanent blok: users.status = 'blocked' (C-08 §29: sabab MAJBURIY)
router.post('/api/users/block', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { adminBlockUser } = await import('../src/modules/auth/lockout.js');
    const key = String(req.body?.key || '').trim();
    if (!key) return res.status(400).json({ error: 'key required' });
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    if (!reason) return res.status(400).json({ error: 'reason required' }); // §29
    await adminBlockUser(key, {
      actorId: req.session?.admin?.username || 'admin',
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      reason,
    });
    // C-08 §07: blok → barcha sessiyalar revoke (login blok + faol sessiyalar)
    try {
      const { revokeByUser } = await import('../src/modules/auth/session-manager.js');
      await revokeByUser(key, { reason: 'admin_block' });
    } catch (_) { /* session revoke fail-soft */ }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin blokni olib tashlash
router.post('/api/users/unblock', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { adminUnblockUser } = await import('../src/modules/auth/lockout.js');
    const key = String(req.body?.key || '').trim();
    if (!key) return res.status(400).json({ error: 'key required' });
    await adminUnblockUser(key, {
      actorId: req.session?.admin?.username || 'admin',
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API: Get all users (VIP tab + C-08 user management) ──
// C-08: email/role/status/name qo'shildi (admin PII minimal — email
// admin'ga ko'rinadi, guide §28). Qidiruv (username/email) + filter
// (role/status) + pagination (page/pageSize) client'da emas — server'da.
// S25: O'qituvchilar VIP user EMAS — VIP bo'limidan xodim rollari chiqariladi,
// ular /admin/teachers'da alohida boshqariladi (user qarori 2026-08-29).
const VIP_STAFF_ROLES = new Set(['teacher', 'teacher_pending', 'teacher_rejected', 'co_teacher', 'board']);

router.get('/api/users', async (req, res) => {
  try {
    const usersSnap = await fb.get(DB_PATHS.USERS);
    const users = usersSnap.val() || {};
    const entries = Object.entries(users)
      .sort((a, b) => (b[1].created_at || 0) - (a[1].created_at || 0));

    // C-08 §06: qidiruv (username/email, case-insensitive)
    const q = String(req.query.q || '').trim().toLowerCase();
    const role = String(req.query.role || '').trim();
    const status = String(req.query.status || '').trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 25));

    let filtered = entries;
    if (q) {
      filtered = filtered.filter(([, u]) => {
        const uname = String(u.username || '').toLowerCase();
        const email = String(u.email || '').toLowerCase();
        return uname.includes(q) || email.includes(q);
      });
    }
    if (role) filtered = filtered.filter(([, u]) => (u.role || 'student') === role);
    if (status) filtered = filtered.filter(([, u]) => (u.status || 'active') === status);
    // S22: VIP filtri (?vip=true|false) — VIP userlar bo'limi uchun
    // S25: VIP = talaba bo'lgan user — xodim (o'qituvchi) rollari chiqariladi
    if (req.query.vip === 'true') filtered = filtered.filter(([, u]) => !!u.isVip && !VIP_STAFF_ROLES.has(u.role || 'student'));
    else if (req.query.vip === 'false') filtered = filtered.filter(([, u]) => !u.isVip);
    // S25: ?excludeStaff=true — VIP boshqaruv tabi (o'qituvchilarga VIP berilmaydi)
    if (req.query.excludeStaff === 'true') filtered = filtered.filter(([, u]) => !VIP_STAFF_ROLES.has(u.role || 'student'));

    const total = filtered.length;
    const pageItems = filtered.slice((page - 1) * pageSize, page * pageSize);
    const list = pageItems.map(([key, u]) => ({
      key,
      username: u.username || key,
      name: u.name || u.username || key,
      email: u.email || null,
      role: u.role || 'student',
      status: u.status || 'active',
      tests: u.tests ? Object.keys(u.tests).length : 0,
      created_at: u.created_at || 0,
      lastLoginAt: u.last_login || u.last_login_at || 0,
      isVip: !!u.isVip,
      vipGrantedAt: u.vipGrantedAt || null,
      vipGrantedBy: u.vipGrantedBy || null,
      vipRevokedAt: u.vipRevokedAt || null,
    }));
    res.json({ users: list, total, page, pageSize });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── C-08 §10: rol o'zgartirish (student↔teacher, admin only) ──
// role_version oshiriladi → eski sessiyalar bekor (A-02 regenerate),
// session revoke (B-25) + audit role_changed. Blok sabab majburiy emas
// bu yerda (rol o'zgarishi emas, blok — §29 faqat blok uchun).
router.post('/api/users/role', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { revokeByUser } = await import('../src/modules/auth/session-manager.js');
    const key = String(req.body?.key || '').trim();
    const newRole = String(req.body?.role || '').trim();
    if (!key) return res.status(400).json({ error: 'key required' });
    // Faqat Talaba (student) va O'qituvchi (teacher) rollari faol — qolgan rollar muzlatilgan
    const allowed = ['student', 'teacher'];
    if (!allowed.includes(newRole)) {
      return res.status(400).json({ error: 'invalid role' });
    }

    const snap = await fb.get(`users/${key}`);
    if (!snap.exists()) return res.status(404).json({ error: 'not found' });
    const oldRole = snap.val().role || 'student';
    if (oldRole === newRole) {
      return res.json({ success: true, unchanged: true }); // idempotent
    }

    await fb.set(`users/${key}/role`, newRole);
    // A-02: rol versiyasi — eski sessiyalar qayta o'qiladi (revoke bilan birga)
    const roleVersion = (typeof snap.val().role_version === 'number' ? snap.val().role_version : 0) + 1;
    await fb.set(`users/${key}/role_version`, roleVersion);
    // B-25 §07: barcha sessiyalarni bekor qilish — "user qayta kiring"
    await revokeByUser(key, { reason: 'role_changed' });

    logAuthEvent({
      action: AUDIT_ACTIONS.ADMIN_ACTION,
      outcome: 'success',
      method: 'admin',
      actorId: req.session?.admin?.username || null,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: { action: 'role:change', resource: key, from: oldRole, to: newRole },
    }).catch(() => {});
    try { recordMetric('auth.admin_user_role_change', 1, { type: 'counter' }); } catch (_) {}
    res.json({ success: true, from: oldRole, to: newRole });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── C-08 §11: barcha sessiyalarni yakunlash (B-25 revokeByUser) ──
router.post('/api/users/revoke-sessions', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { revokeByUser } = await import('../src/modules/auth/session-manager.js');
    const key = String(req.body?.key || '').trim();
    if (!key) return res.status(400).json({ error: 'key required' });
    const result = await revokeByUser(key, { reason: 'admin_revoke' });
    logAuthEvent({
      action: AUDIT_ACTIONS.ADMIN_ACTION,
      outcome: 'success',
      method: 'admin',
      actorId: req.session?.admin?.username || null,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: { action: 'user:revoke-sessions', resource: key, count: result.count },
    }).catch(() => {});
    res.json({ success: true, count: result.count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── VIP Management Page ──
router.get('/vip', async (req, res) => {
  try {
    const usersSnap = await fb.get(DB_PATHS.USERS);
    const users = usersSnap.val() || {};
    
    // S25: VIP ro'yxati = faqat talabalar; o'qituvchilar alohida bo'limda
    let staffExcluded = 0;
    const nonStaff = Object.entries(users).filter(([, u]) => {
      const isStaff = VIP_STAFF_ROLES.has(u.role || 'student');
      if (isStaff) staffExcluded++;
      return !isStaff;
    });
    res.render('admin/vip', {
      title: 'VIP Foydalanuvchilar',
      staffExcluded,
      users: nonStaff
        .sort((a, b) => (b[1].created_at || 0) - (a[1].created_at || 0))
        .map(([key, u]) => ({
          key,
          username: u.username || key,
          isVip: !!u.isVip,
          created_at: u.created_at || 0,
          vipGrantedAt: u.vipGrantedAt || null,
          vipGrantedBy: u.vipGrantedBy || null,
          vipRevokedAt: u.vipRevokedAt || null,
          vipPlainPassword: u.vipPlainPassword || null,
        })),
    });
  } catch (err) {
    console.error('VIP page error:', err);
    res.render('admin/vip', { title: 'VIP Foydalanuvchilar', users: [], error: err.message });
  }
});

// ── API: Grant VIP ──
router.post('/api/vip/grant', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) return res.status(400).json({ error: 'Username required' });

    const userKey = safeKey(username);
    const snap = await fb.get(`${DB_PATHS.USERS}/${userKey}`);
    
    if (!snap.exists()) {
      return res.status(404).json({ error: 'Bunday foydalanuvchi topilmadi' });
    }

    // S25: o'qituvchi/xodim VIP bo'la olmaydi — alohida bo'limda boshqariladi
    const targetRole = snap.val()?.role || 'student';
    if (VIP_STAFF_ROLES.has(targetRole)) {
      return res.status(400).json({ error: "O'qituvchilar VIP bo'la olmaydi — 'O'qituvchilar' bo'limida alohida boshqariladi" });
    }

    // Generate random password for VIP user
    // Generate random VIP management password (stored separately, does NOT change user's login password)
    const vipPass = Math.random().toString(36).slice(2, 8) + Math.random().toString(36).slice(2, 6);

    await fb.update(`${DB_PATHS.USERS}/${userKey}`, {
      isVip: true,
      vipGrantedAt: Date.now(),
      vipGrantedBy: req.session.admin?.username || 'admin',
      vipPlainPassword: vipPass,
      // NOTE: password field is NOT overwritten — user keeps their original login password
    });

    // STYLE S33.03: plain password client'ga hech qachon qaytmaydi —
    // admin UI'da credential oshkor etilmaydi (faqat success status).
    res.json({ success: true, username });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API: Revoke VIP ──
router.post('/api/vip/revoke', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) return res.status(400).json({ error: 'Username required' });

    const userKey = safeKey(username);
    const snap = await fb.get(`${DB_PATHS.USERS}/${userKey}`);
    
    if (!snap.exists()) {
      return res.status(404).json({ error: 'Bunday foydalanuvchi topilmadi' });
    }

    await fb.update(`${DB_PATHS.USERS}/${userKey}`, {
      isVip: false,
      vipRevokedAt: Date.now(),
      // Keep vipGrantedAt/vipGrantedBy for audit trail
    });

    res.json({ success: true, username });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// C4-08 — Institution governance API
// Tenant scope: ushbu instance'da admin bitta institution'ni boshqaradi;
// tenantId default 'default' — cross-tenant access tekshiruvlari ishga tushadi.
// ═══════════════════════════════════════════════════════════════
const INSTITUTION_TENANT = () => req => (req.session?.admin?.tenantId || 'default');

async function readPolicies(tenantId) {
  const root = `${INSTITUTION_POLICY_ROOT()}/${tenantId}`;
  const snap = await fb.get(root);
  return snap.exists() ? snap.val() : {};
}

// ── List policies + effective + presets ──
router.get('/api/cast/policies', async (req, res) => {
  try {
    const tenantId = INSTITUTION_TENANT()(req);
    const policies = await readPolicies(tenantId);
    const list = Object.values(policies);
    const effective = resolveEffectivePolicy(list);
    res.json({
      tenantId,
      policies: list.map((p) => ({
        policyId: p.policyId,
        name: p.name,
        version: p.version,
        status: p.status,
        effectiveDate: p.effectiveDate || null,
        publishedAt: p.publishedAt || null,
        approvedPresets: p.approvedPresets || [],
        lockedFields: p.lockedFields || {},
        limits: p.limits || {},
        isEffective: effective ? effective.policyId === p.policyId && p.version === effective.version : false,
      })),
      effective: effective ? { policyId: effective.policyId, version: effective.version } : null,
      presets: Object.values(PRESET_REGISTRY).map((p) => ({ id: p.id, version: p.version, labelKey: p.labelKey })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Get single policy (full detail) ──
router.get('/api/cast/policies/:policyId', async (req, res) => {
  try {
    const tenantId = INSTITUTION_TENANT()(req);
    const snap = await fb.get(`${INSTITUTION_POLICY_PATH(tenantId, req.params.policyId)}`);
    if (!snap.exists()) return res.status(404).json({ error: 'Policy topilmadi' });
    const policy = snap.val();
    // Cross-tenant guard (item 14)
    if (!isSameTenant(policy, tenantId)) return res.status(403).json({ error: 'Cross-tenant access bloklandi' });
    res.json({ policy });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Create draft policy (item 1, 5) ──
router.post('/api/cast/policies', async (req, res) => {
  try {
    const tenantId = INSTITUTION_TENANT()(req);
    const { name, approvedPresets, lockedFields, limits, effectiveDate } = req.body || {};
    // Locked field katalog'da bo'lmagan path'lar rad etiladi (item 4)
    const unknown = [...Object.keys(lockedFields || {}), ...Object.keys(limits || {})]
      .filter((p) => !['scoring.maxSpeedWeight', 'join.maxPlayers', 'leaderboard.anonymizeLowRanks', 'leaderboard.visibility', 'leaderboard.finalVisibility', 'moderation.publicChat', 'moderation.directMessages', 'moderation.questionWall', 'moderation.openTextVisibility', 'moderation.publicIdentity', 'join.identity', 'recording.enabled', 'media.externalImages', 'ai.mayExecuteLiveActions', 'ai.cohostMode', 'personalProgress.visibility'].includes(p));
    if (unknown.length > 0) {
      return res.status(400).json({ error: 'Noma lum governance field: ' + unknown.join(', ') });
    }
    if (approvedPresets && approvedPresets.length > 0) {
      const bad = approvedPresets.filter((id) => !PRESET_REGISTRY[id]);
      if (bad.length > 0) return res.status(400).json({ error: 'Noma lum preset: ' + bad.join(', ') });
    }
    const policy = createInstitutionPolicy({
      tenantId,
      name,
      approvedPresets,
      lockedFields,
      limits,
      effectiveDate: effectiveDate || null,
      createdBy: req.session?.admin?.username || null,
    });
    await fb.set(INSTITUTION_POLICY_PATH(tenantId, policy.policyId), policy);
    res.json({ success: true, policy });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Update draft policy (item 5) ──
router.put('/api/cast/policies/:policyId', async (req, res) => {
  try {
    const tenantId = INSTITUTION_TENANT()(req);
    const path = INSTITUTION_POLICY_PATH(tenantId, req.params.policyId);
    const snap = await fb.get(path);
    if (!snap.exists()) return res.status(404).json({ error: 'Policy topilmadi' });
    const policy = snap.val();
    if (!isSameTenant(policy, tenantId)) return res.status(403).json({ error: 'Cross-tenant access bloklandi' });
    const { name, approvedPresets, lockedFields, limits, effectiveDate } = req.body || {};
    let next = updateDraftPolicy(
      policy,
      {
        ...(name ? { name } : {}),
        ...(approvedPresets ? { approvedPresets } : {}),
        ...(lockedFields ? { lockedFields } : {}),
        ...(limits ? { limits } : {}),
        ...(effectiveDate !== undefined ? { effectiveDate } : {}),
      },
      req.session?.admin?.username || null
    );
    await fb.set(path, next);
    res.json({ success: true, policy: next });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Publish (admin + confirmation, item 6) ──
router.post('/api/cast/policies/:policyId/publish', async (req, res) => {
  try {
    const tenantId = INSTITUTION_TENANT()(req);
    const path = INSTITUTION_POLICY_PATH(tenantId, req.params.policyId);
    const snap = await fb.get(path);
    if (!snap.exists()) return res.status(404).json({ error: 'Policy topilmadi' });
    const policy = snap.val();
    if (!isSameTenant(policy, tenantId)) return res.status(403).json({ error: 'Cross-tenant access bloklandi' });
    const next = publishPolicy(policy, {
      by: req.session?.admin?.username || null,
      confirm: !!(req.body && req.body.confirm === true),
    });
    await fb.set(path, next);
    res.json({ success: true, policy: next });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── Deprecate (item 5) ──
router.post('/api/cast/policies/:policyId/deprecate', async (req, res) => {
  try {
    const tenantId = INSTITUTION_TENANT()(req);
    const path = INSTITUTION_POLICY_PATH(tenantId, req.params.policyId);
    const snap = await fb.get(path);
    if (!snap.exists()) return res.status(404).json({ error: 'Policy topilmadi' });
    const policy = snap.val();
    if (!isSameTenant(policy, tenantId)) return res.status(403).json({ error: 'Cross-tenant access bloklandi' });
    const next = deprecatePolicy(policy, { by: req.session?.admin?.username || null });
    await fb.set(path, next);
    res.json({ success: true, policy: next });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── Bump version (item 7) ──
router.post('/api/cast/policies/:policyId/version', async (req, res) => {
  try {
    const tenantId = INSTITUTION_TENANT()(req);
    const path = INSTITUTION_POLICY_PATH(tenantId, req.params.policyId);
    const snap = await fb.get(path);
    if (!snap.exists()) return res.status(404).json({ error: 'Policy topilmadi' });
    const policy = snap.val();
    if (!isSameTenant(policy, tenantId)) return res.status(403).json({ error: 'Cross-tenant access bloklandi' });
    const { name, lockedFields, limits, approvedPresets, effectiveDate } = req.body || {};
    const next = bumpPolicyVersion(policy, {
      name, lockedFields, limits, approvedPresets, effectiveDate,
      by: req.session?.admin?.username || null,
    });
    await fb.set(INSTITUTION_POLICY_PATH(tenantId, next.policyId), next);
    res.json({ success: true, policy: next });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── Diff (item 8) ──
router.post('/api/cast/policies/diff', async (req, res) => {
  try {
    const { policyA, policyB } = req.body || {};
    if (!policyA || !policyB) return res.status(400).json({ error: 'policyA va policyB talab qilinadi' });
    res.json({ diff: diffPolicies(policyA, policyB) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Migration preview (item 10) ──
// Saved teacher preset'larni policy bilan solishtiradi — qaysi preset
// locked field'ga mos kelmaydi. Endpoint GET: user saved presets'ni
// cast_saved_presets/{userId} dan o'qiydi.
router.get('/api/cast/policies/:policyId/migration-preview', async (req, res) => {
  try {
    const tenantId = INSTITUTION_TENANT()(req);
    const path = INSTITUTION_POLICY_PATH(tenantId, req.params.policyId);
    const snap = await fb.get(path);
    if (!snap.exists()) return res.status(404).json({ error: 'Policy topilmadi' });
    const policy = snap.val();
    if (!isSameTenant(policy, tenantId)) return res.status(403).json({ error: 'Cross-tenant access bloklandi' });
    const savedSnap = await fb.get('cast_saved_presets');
    const all = savedSnap.exists() ? savedSnap.val() : {};
    const saved = Object.entries(all).flatMap(([userId, presets]) =>
      Object.entries(presets || {}).map(([id, p]) => ({ id, userId, name: p.name || id, overrides: p.overrides || {} }))
    );
    res.json({ preview: migrationPreviewForSavedPresets(saved, policy) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Audit export (item 13) ──
router.get('/api/cast/policies/:policyId/audit', async (req, res) => {
  try {
    const tenantId = INSTITUTION_TENANT()(req);
    const path = INSTITUTION_POLICY_PATH(tenantId, req.params.policyId);
    const snap = await fb.get(path);
    if (!snap.exists()) return res.status(404).json({ error: 'Policy topilmadi' });
    const policy = snap.val();
    if (!isSameTenant(policy, tenantId)) return res.status(403).json({ error: 'Cross-tenant access bloklandi' });
    res.json({ audit: governanceAuditExport(policy) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
