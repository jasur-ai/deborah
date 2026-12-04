/**
 * Deborah — Talabaning birinchi kirishda Email va Parolni o'rnatish sahifasi
 * --------------------------------------------------------------------------
 * Avto-berilgan login (masalan `s82ii_03`) va boshlang'ich parol (`dddddddd`)
 * bilan kirgan talaba shu sahifada o'z shaxsiy Email manzilini hamda yangi
 * Parolini kiritib oladi.
 */

import { Router } from 'express';
import { fb } from '../firebase/admin.js';
import { requireAuth } from '../middleware/auth.js';
import { hashPassword } from '../utils/helpers.js';
import { evaluatePassword } from '../src/modules/auth/password-policy.js';
import { indexEmail } from '../src/modules/auth/email-verify.js';
import { audit, AUDIT_ACTIONS } from '../src/modules/auth/audit.js';

const router = Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

router.get('/user/complete-account', requireAuth, async (req, res) => {
  try {
    const sessUser = req.session.user;
    const uSnap = await fb.get(`users/${sessUser.safeKey}`);
    if (!uSnap.exists()) return res.redirect('/#auth');
    const u = uSnap.val() || {};

    if (!u.must_setup_credentials) {
      if (req.session.user) req.session.user.mustSetupCredentials = false;
      return res.redirect('/user/panel');
    }

    let student = null;
    if (u.student_id) {
      const sSnap = await fb.get(`students/${u.student_id}`).catch(() => null);
      if (sSnap && sSnap.exists()) student = sSnap.val();
    }

    return res.render('user/complete-account', {
      title: 'Hisobni faollashtirish — Deborah',
      login: u.username || sessUser.username,
      fullName: u.name || (student ? `${student.ism || ''} ${student.familiya || ''}`.trim() : sessUser.username),
      guruh: (student && student.guruh) || '',
      currentEmail: u.email || '',
      csrfToken: res.locals.csrfToken || req.session.csrfToken || '',
    });
  } catch (err) {
    console.error('[STUDENT-SETUP] page error:', err);
    return res.status(500).render('error', { title: '500', message: 'Server xatosi', status: 500 });
  }
});

router.post('/user/api/complete-account', requireAuth, async (req, res) => {
  try {
    const sessUser = req.session.user;
    const uKey = sessUser.safeKey;
    const uSnap = await fb.get(`users/${uKey}`);
    if (!uSnap.exists()) return res.status(401).json({ ok: false, error: 'not_found', message: 'Foydalanuvchi topilmadi' });
    const u = uSnap.val() || {};

    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase().slice(0, 120);
    const newPassword = String(body.newPassword || '');
    const confirmPassword = String(body.confirmPassword || '');

    if (!EMAIL_RE.test(email)) {
      return res.status(400).json({ ok: false, error: 'email_invalid', message: 'To\'g\'ri email manzilini kiriting (masalan: ism@gmail.com)' });
    }
    if (!newPassword) {
      return res.status(400).json({ ok: false, error: 'password_required', message: 'Yangi parolni kiriting' });
    }
    if (confirmPassword && newPassword !== confirmPassword) {
      return res.status(400).json({ ok: false, error: 'password_mismatch', message: 'Parollar bir-biriga mos emas' });
    }

    // Kamida 8 belgi, kamida 1 harf va 1 raqam (boshlang'ich 'dddddddd' kabi parol o'tmaydi)
    const pol = evaluatePassword(newPassword, { mfa: true, requireStrong: false });
    if (!pol.ok) {
      const msg = pol.reason === 'passwordMin'
        ? 'Parol kamida 8 ta belgidan iborat bo\'lsin'
        : 'Yangi parolda kamida bitta harf va bitta raqam bo\'lishi shart';
      return res.status(400).json({ ok: false, error: pol.reason || 'password_weak', message: msg });
    }

    // Email boshqa akkauntda band emasligini tekshiramiz
    const allUsersSnap = await fb.get('users');
    const allUsers = allUsersSnap.exists() ? (allUsersSnap.val() || {}) : {};
    const conflict = Object.entries(allUsers).find(([k, other]) =>
      k !== uKey && other && typeof other.email === 'string' && other.email.trim().toLowerCase() === email);
    if (conflict) {
      return res.status(409).json({ ok: false, error: 'email_taken', message: 'Bu email boshqa hisobga ulangan — boshqa email kiriting' });
    }

    const now = Date.now();
    const newHash = await hashPassword(newPassword);

    await fb.update(`users/${uKey}`, {
      email,
      email_status: 'pending',
      password: newHash,
      password_updated_at: now,
      must_setup_credentials: false,
      updated_at: now,
    });
    await indexEmail(email, uKey).catch(() => {});

    if (u.student_id) {
      await fb.update(`students/${u.student_id}`, {
        email,
        credentials_claimed: true,
        initial_password: '',
        claimed_at: now,
      }).catch(() => {});
    }

    req.session.user = {
      ...req.session.user,
      email,
      passwordUpdatedAt: now,
      mustSetupCredentials: false,
    };

    await audit({
      action: AUDIT_ACTIONS.PASSWORD_CHANGE || 'user:password:change',
      userId: uKey,
      resourceType: 'user',
      details: { source: 'student_complete_account' },
      ipAddress: req.ip,
    }).catch(() => {});

    return res.json({
      ok: true,
      message: 'Email va yangi parol muvaffaqiyatli saqlandi!',
      redirect: '/user/panel',
    });
  } catch (err) {
    console.error('[STUDENT-SETUP] save error:', err);
    return res.status(500).json({ ok: false, error: 'server', message: 'Server xatosi — qayta urinib ko\'ring' });
  }
});

export default router;
