/**
 * Deborah — Role-Aware Shell (RBAC for the frontend shell)
 *
 * Prompt 68 — teacher, student, admin, proctor, marker va board journeylarini
 * yagona accessible shell'da tugatish (research.md §4.3 rollar, §28 a11y).
 *
 * SECURITY:
 *   - UI permission (sidebar nav) hech qachon backend authorization o'rnini
 *     bosmaydi — requireRole faqat SAHIFA ko'rinishini nazorat qiladi, har bir
 *     API write path o'z server-side guard'iga ega (authorization.js ABAC).
 *   - Ruxsatsiz HTML so'rov → 404 (sahifa "yo'q" bo'lib ko'rinadi, 403 emas —
 *     xuddi VIP tizimidagi kabi stealth tamoyil).
 *   - API so'rov → 403 JSON.
 *   - admin barcha rol workspace'larini preview qila oladi (superuser bypass).
 */

import { icon } from '../utils/icons.js';

// ── Role definitions ──
export const ROLES = {
  admin: { label: 'Administrator', icon: 'shield', color: 'var(--accent)' },
  teacher: { label: "O'qituvchi", icon: 'bookOpen', color: 'var(--accent-glow)' },
  // AUTH A-19: teacher approval state machine — hali tasdiqlanmagan/rejected.
  // Bu rollar hech qanday workspace'ga kirmaydi (requireRole bloklaydi);
  // faqat /user/teacher-approval status sahifasiga kirishi mumkin.
  teacher_pending: { label: "O'qituvchi (ariza)", icon: 'clock', color: 'var(--amber)' },
  teacher_rejected: { label: "O'qituvchi (rad etilgan)", icon: 'alertTriangle', color: 'var(--danger)' },
  student: { label: 'Talaba', icon: 'user', color: 'var(--green)' },
  proctor: { label: 'Proktor', icon: 'monitor', color: 'var(--cyan)' },
  marker: { label: 'Baholovchi', icon: 'clipboard', color: 'var(--purple)' },
  board: { label: "Hay'at", icon: 'award', color: 'var(--gold)' },
  // AUTH B-36 §09: co-teacher — faqat o'z kursida amal qiladi (scope),
  // admin emas; teacher workspace'iga kirmaydi (requireRole bloklaydi).
  co_teacher: { label: 'Hamkor o\'qituvchi', icon: 'userPlus', color: 'var(--accent-glow)' },
};

// AUTH A-19: approval state'lari — faqat admin transition qila oladi.
export const TEACHER_APPROVAL_STATES = ['teacher_pending', 'teacher', 'teacher_rejected'];

/** Haqiqiy teacher (tasdiqlangan) — test yaratish/cast/student data uchun. */
export function isApprovedTeacher(role) {
  return role === 'teacher';
}

export const ROLE_LIST = Object.keys(ROLES);

// ── Per-role sidebar navigation (shell items) ──
// Har item: { href, icon, label, section? } — section berilsa bo'lim sarlavhasi.
export const ROLE_NAV = {
  // 12/2026 (user qarori): admin panelda faqat KUZATUV, ARIZALAR va USERLAR.
  // VIP/AI/slayd/Claude/API Contracts va boshqa ilg'or modullar frontend'da
  // umuman ko'rsatilmaydi (marshrutlar 410 qaytaradi).
  admin: [
    { section: 'Kuzatuv' },
    { href: '/admin/dashboard', icon: 'grid', label: "Umumiy ko'rinish" },
    { href: '/admin/dashboard?tab=stats', icon: 'barChart', label: 'Statistika' },
    { href: '/admin/dashboard?tab=results', icon: 'trophy', label: "O'yin natijalari" },
    { href: '/admin/observability', icon: 'activity', label: 'Monitoring (SLO)' },
    { href: '/admin/audit', icon: 'fileText', label: 'Loglar / Audit' },
    { section: 'Arizalar' },
    { href: '/admin/teachers', icon: 'bookOpen', label: "O'qituvchi arizalari" },
    { href: '/admin/teacher-invites', icon: 'key', label: 'Taklif kodlari' },
    { section: 'Userlar' },
    { href: '/admin/users', icon: 'users', label: 'Foydalanuvchilar' },
    { href: '/admin/students', icon: 'user', label: 'Talabalar' },
    { section: 'Test bazasi' },
    { href: '/admin/yakuniy', icon: 'layers', label: 'Subtest va Mock' },
    { section: 'Testlar' },
    { href: '/admin/feedback', icon: 'clipboard', label: 'Fikr-mulohazalar' },
  ],
  // 12/2026 (user qarori): Kuzatuv va Imtihon MUZLATILDI (delete emas) —
  // sidebar'da ko'rsatilmaydi. O'rnida Talabalar, Testlarim, Cast, Oraliq nazorat.
  teacher: [
    { section: "O'qituvchi" },
    { href: '/teacher?tab=students', icon: 'users', label: 'Talabalar' },
    { href: '/teacher?tab=tests', icon: 'fileText', label: 'Testlarim' },
    { href: '/teacher?tab=cast', icon: 'play', label: 'Cast boshqaruv' },
    { href: '/user/games', icon: 'award', label: "O'yinlar" },
    { href: '/user/midterm', icon: 'target', label: 'Oraliq nazorat' },
  ],
  student: [
    { section: "Talaba" },
    { href: '/user/panel', icon: 'grid', label: 'Panelim' },
    { href: '/user/yakuniy?tab=subtest', icon: 'layers', label: 'Subtestlar' },
    { href: '/user/yakuniy?tab=mock', icon: 'target', label: 'Mock yakuniy' },
    { href: '/user/games', icon: 'award', label: "O'yinlar" },
    { href: '/user/portfolio', icon: 'award', label: 'Portfolio' },
    { href: '/user/security-profile', icon: 'shieldCheck', label: 'Xavfsizlik' },
  ],
  proctor: [
    { section: "Proktor" },
    { href: '/proctor', icon: 'monitor', label: 'Jonli monitoring' },
    { href: '/admin/camera-review', icon: 'camera', label: 'Kamera tekshiruvi' },
    { href: '/admin/command-center', icon: 'zap', label: 'Boshqaruv markazi' },
  ],
  // 12/2026: baholovchi ish maydoni va marking muzlatilgan (simple mode)
  marker: [
    { section: "Muzlatilgan" },
  ],
  board: [
    { section: "Hay'at" },
    { href: '/board', icon: 'award', label: 'Ratifikatsiya' },
    { href: '/admin/board', icon: 'shield', label: 'Board' },
    { href: '/admin/grading', icon: 'trendUp', label: 'Grading' },
  ],
  // AUTH A-19: pending/rejected teacher — faqat approval status sahifasi.
  // Boshqa hech narsa ko'rinmaydi (test yaratish/cast/student data YO'Q).
  teacher_pending: [
    { section: "Ariza holati" },
    { href: '/user/teacher-approval', icon: 'clock', label: "Ko'rib chiqilmoqda" },
  ],
  teacher_rejected: [
    { section: "Ariza holati" },
    { href: '/user/teacher-approval', icon: 'alertTriangle', label: 'Rad etilgan' },
  ],
  // AUTH B-36 §10: co-teacher — faqat o'z paneli; kursga kirish scope check.
  co_teacher: [
    { section: "Ish maydoni" },
    { href: '/user/panel', icon: 'grid', label: 'Panelim' },
    { href: '/user/create-test', icon: 'plus', label: 'Yangi test' },
    // 09/2026 user qarori: AI Studiya hamma userlarga (oddiy/VIP/teacher)
    { href: '/user/ai-studio', icon: 'sparkles', label: 'AI Studiya' },
  ],
};

// ── Default nav (fallback) ──
ROLE_NAV.default = ROLE_NAV.student;

/** Role label (fallback-safe). */
export function roleLabel(role) {
  return ROLES[role]?.label || ROLES.student.label;
}

/** Resolve current role from session (admin bypass). */
export function resolveRole(req) {
  if (req?.session?.admin) return 'admin';
  if (req?.session?.user) return req.session.user.role || 'student';
  return null;
}

/**
 * requireRole(...roles) — middleware.
 * HTML: ruxsatsiz → 404 stealth. API: → 403 JSON. admin → always allowed.
 * AUTH A-19: teacher_pending/teacher_rejected hech qachon workspace'ga kira
 * olmaydi — test yaratish, cast, student data blok (stop condition §29).
 */
export function requireRole(...allowed) {
  return (req, res, next) => {
    const role = resolveRole(req);
    if (role === 'admin') return next();
    if (role && allowed.includes(role)) return next();

    // AUTH A-19 §14: tasdiqlanmagan teacher — hech qachon workspace'ga kirmaydi.
    if (role === 'teacher_pending' || role === 'teacher_rejected') {
      // API/HTML uchun bir xil stealth: 404 HTML / 403 JSON.
      const isApi = req.originalUrl?.startsWith('/api/') || req.path?.startsWith('/api/');
      if (isApi || req.xhr || req.accepts(['html','json']) === 'json') { // BUG-041/076: */* brauzer JSON olib qolmasin
        return res.status(403).json({ error: 'Ruxsat etilmagan rol' });
      }
      return res.status(404).render('error', {
        title: '404 — Sahifa topilmadi',
        message: "So'ralgan sahifa mavjud emas",
        status: 404,
      });
    }

    const isApi = req.originalUrl?.startsWith('/api/') || req.path?.startsWith('/api/');

    // Login qilmagan — login sahifasiga (yoki API uchun 401 JSON).
    if (!role) {
      if (isApi || req.xhr || req.accepts(['html','json']) === 'json') { // BUG-041/076: */* brauzer JSON olib qolmasin
        return res.status(401).json({ error: 'Avtorizatsiya talab qilinadi', redirect: '/user/login' });
      }
      return res.redirect('/user/login');
    }

    // Login qilgan, lekin rolsiz — stealth 404 (sahifa "yo'q" ko'rinadi).
    if (isApi || req.xhr || req.accepts(['html','json']) === 'json') { // BUG-041/076: */* brauzer JSON olib qolmasin
      return res.status(403).json({ error: 'Ruxsat etilmagan rol' });
    }
    return res.status(404).render('error', {
      title: '404 — Sahifa topilmadi',
      message: "So'ralgan sahifa mavjud emas",
      status: 404,
    });
  };
}

/**
 * Simple role→permission helper (thin mirror of authorization.js defaults).
 * UI-ga ma'lumot ko'rsatish uchun; backend guard'lar bundan mustaqil.
 */
export function can(role, action) {
  const PERMISSIONS = {
    admin: '*',
    teacher: ['test:create', 'test:read', 'test:update', 'test:publish', 'course:read', 'user:read', 'grade:read', 'grade:override'],
    student: ['test:read', 'course:read', 'attempt:create', 'result:read'],
    proctor: ['attempt:read', 'attempt:pause', 'attempt:terminate'],
    marker: ['grade:read', 'grade:score', 'workitem:read'],
    board: ['result:ratify', 'result:read', 'grade:read'],
  };
  const perms = PERMISSIONS[role] || [];
  return perms === '*' || perms.includes(action);
}

/** Build sidebar nav HTML (server-side) — icon helper orqali. */
export function renderRoleNav(role, activePath = '') {
  const items = ROLE_NAV[role] || ROLE_NAV.default;
  let html = '';
  for (const item of items) {
    if (item.section) {
      html += `<div class="shell-nav-sec">${item.section}</div>`;
      continue;
    }
    const isActive = activePath === item.href || (item.href.length > 1 && activePath.startsWith(item.href));
    html += `<a href="${item.href}" class="shell-nav-link${isActive ? ' active' : ''}">${icon(item.icon, 16)}<span>${item.label}</span></a>`;
  }
  return html;
}

export default { ROLES, ROLE_NAV, ROLE_LIST, roleLabel, resolveRole, requireRole, can, renderRoleNav };
