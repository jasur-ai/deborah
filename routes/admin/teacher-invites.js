/**
 * Deborah — Admin Teacher Invite / Promo Codes Routes
 *
 * Admin o'qituvchilar uchun bir martalik taklif kodlarini yaratadi,
 * ro'yxatini ko'radi va Faol / Nofaol holatini almashtiradi.
 *
 * Qoidalar:
 *   - DELETE endpointi YO'Q — kodlar o'chirilmaydi, faqat Ishlatildi / Ishlatilmadi
 *     va Faol / Nofaol holatlari boshqariladi.
 *   - router.use(requireAdmin) — faqat admin sessiya.
 */

import { Router } from 'express';
import { requireAdmin } from '../../middleware/auth.js';
import { adminCopyFor } from './teachers.js';
import {
  createTeacherInvite,
  listTeacherInvites,
  toggleTeacherInviteActive,
} from '../../src/modules/auth/teacher-invites.js';

const router = Router();
router.use(requireAdmin);

// ── Admin UI: Taklif kodlari sahifasi ──
router.get('/teacher-invites', async (req, res) => {
  try {
    const { invites, stats } = await listTeacherInvites();
    res.render('admin/teacher-invites', {
      title: 'Taklif kodlari',
      invites,
      stats,
      csrfToken: req.session?.csrfToken || '',
      adminCopy: await adminCopyFor(req),
    });
  } catch (err) {
    console.error('Admin teacher-invites view error:', err);
    res.status(500).send('Xatolik: ' + err.message);
  }
});

// ── API: Barcha taklif kodlari ro'yxati ──
router.get('/api/teacher-invites', async (_req, res) => {
  try {
    const { invites, stats } = await listTeacherInvites();
    res.json({ ok: true, invites, stats });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── API: Yangi taklif kodi yaratish ──
router.post('/api/teacher-invites/generate', async (req, res) => {
  try {
    const actor = req.session?.admin?.username || 'admin';
    const note = typeof req.body?.note === 'string' ? req.body.note : '';
    const result = await createTeacherInvite({ createdBy: actor, note });
    if (!result.ok) {
      return res.status(500).json({ ok: false, error: result.error || 'create_failed' });
    }
    res.status(201).json({ ok: true, invite: result.invite });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── API: Taklif kodini Faol / Nofaol qilish (ishlatilmagan kodlar uchun) ──
router.post('/api/teacher-invites/:code/toggle', async (req, res) => {
  try {
    if (typeof req.body?.active !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'active_boolean_required' });
    }
    const actor = req.session?.admin?.username || 'admin';
    const result = await toggleTeacherInviteActive({
      code: req.params.code,
      active: req.body.active,
      by: actor,
    });
    if (!result.ok) {
      if (result.error === 'not_found') return res.status(404).json({ ok: false, error: 'not_found' });
      if (result.error === 'already_used') return res.status(409).json({ ok: false, error: 'already_used' });
      return res.status(400).json({ ok: false, error: result.error });
    }
    res.json({ ok: true, invite: result.invite });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;
