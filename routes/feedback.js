/**
 * Deborah — Fikr-mulohaza (feedback) marshrutlari
 * ------------------------------------------------------------------
 * O'yin davomida fikr so'ralmaydi. Faqat yakunda:
 *   • oraliq nazorat → imtihon tugagach (exam sahifasida)
 *   • cast → sessiya tugagach (/feedback/cast/:sessionId havolasi)
 *
 * Saqlash siyosati services/feedback.js da: 30 kun faol → arxiv → 1 yildan keyin tozalash.
 */
import { Router } from 'express';
import { fb } from '../firebase/admin.js';
import { requireAuth } from '../middleware/auth.js';
import {
  saveFeedback,
  listFeedback,
  restoreFeedback,
  deleteFeedback,
  FEEDBACK_VISIBLE_DAYS,
  FEEDBACK_ARCHIVE_DAYS,
} from '../services/feedback.js';

const router = Router();

const RATING_LABELS = { 1: 'Yomon', 2: 'Qoniqarli emas', 3: 'O\'rtacha', 4: 'Yaxshi', 5: 'Ajoyib' };

function clean(v, n) {
  return String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, n);
}

async function loadCastSession(sessionId) {
  const snap = await fb.get(`cast_sessions/${sessionId}`).catch(() => null);
  if (!snap || !snap.exists()) return null;
  const raw = snap.val() || {};
  const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : raw;
  return {
    id: sessionId,
    title: meta.title || meta.name || sessionId,
    ownerId: meta.ownerId || meta.owner || meta.teacherId || '',
  };
}

// ── POST /api/feedback — yakuniy fikr (midterm: token bilan, cast: sessiya kodi bilan) ──
router.post('/api/feedback', async (req, res) => {
  try {
    const body = req.body || {};
    const scope = body.scope === 'cast' ? 'cast' : 'midterm';
    const refId = clean(body.refId, 140);
    if (!refId) return res.status(400).json({ ok: false, error: 'ref_required', message: 'Nazorat/sessiya aniqlanmadi' });
    if (!Number(body.rating)) return res.status(400).json({ ok: false, error: 'rating_required', message: 'Baho (1-5) tanlang' });

    if (scope === 'midterm') {
      const token = clean(body.token, 64);
      if (!/^[a-f0-9]{32}$/.test(token)) {
        return res.status(403).json({ ok: false, error: 'forbidden', message: 'Fikr yuborish uchun imtihon havolasi kerak' });
      }
      const [midSnap, attSnap] = await Promise.all([
        fb.get(`midterms/${refId}`),
        fb.get(`midterm_attempts/${refId}/${token}`),
      ]);
      if (!midSnap.exists() || !attSnap.exists()) {
        return res.status(404).json({ ok: false, error: 'not_found', message: 'Urinish topilmadi' });
      }
      const mid = midSnap.val() || {};
      const att = attSnap.val() || {};
      if (!att.submitted && !att.disqualified) {
        return res.status(409).json({ ok: false, error: 'not_finished', message: 'Fikr faqat yakunda qabul qilinadi' });
      }
      const saved = await saveFeedback({
        scope: 'midterm',
        refId,
        refTitle: mid.title || mid.testName || 'Oraliq nazorat',
        ownerId: mid.ownerId || '',
        studentId: att.studentId || '',
        name: att.name || '',
        rating: body.rating,
        comment: body.comment,
      });
      return res.json({ ok: true, id: saved.id, updated: saved.updated, message: 'Fikringiz uchun rahmat!' });
    }

    // cast
    const session = await loadCastSession(refId);
    if (!session) return res.status(404).json({ ok: false, error: 'not_found', message: 'Sessiya topilmadi' });
    const name = clean(body.name, 80);
    if (name.length < 2) return res.status(400).json({ ok: false, error: 'name_required', message: 'Ismingizni kiriting' });
    const saved = await saveFeedback({
      scope: 'cast',
      refId,
      refTitle: session.title,
      ownerId: session.ownerId,
      studentId: `cast:${name.toLowerCase()}`,
      name,
      rating: body.rating,
      comment: body.comment,
    });
    return res.json({ ok: true, id: saved.id, updated: saved.updated, message: 'Fikringiz uchun rahmat!' });
  } catch (err) {
    console.error('[FEEDBACK] save error:', err);
    return res.status(500).json({ ok: false, error: 'server', message: 'Server xatosi' });
  }
});

// ── GET /feedback/cast/:sessionId — o'yin yakunidagi ommaviy forma ──
router.get('/feedback/cast/:sessionId', async (req, res) => {
  const sessionId = clean(req.params.sessionId, 140);
  const session = await loadCastSession(sessionId).catch(() => null);
  if (!session) {
    return res.status(404).render('error', { title: '404', message: 'Sessiya topilmadi', status: 404 });
  }
  res.render('feedback/cast', {
    title: 'Fikr-mulohaza — Deborah',
    session,
    prefillName: clean(req.query.name, 80),
    ratings: Object.entries(RATING_LABELS).map(([v, label]) => ({ value: Number(v), label })),
    csrfToken: res.locals.csrfToken || '',
  });
});

// ── GET /user/api/feedback — o'qituvchi o'z testlari fikrlarini ko'radi ──
router.get('/user/api/feedback', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const scope = req.query.scope === 'cast' ? 'cast' : 'midterm';
    const refId = clean(req.query.refId, 140);
    const isAdmin = user.role === 'admin';
    if (scope === 'midterm' && refId) {
      const snap = await fb.get(`midterms/${refId}`);
      if (!snap.exists()) return res.status(404).json({ ok: false, error: 'not_found' });
      const mid = snap.val() || {};
      if (!isAdmin && mid.ownerId !== user.safeKey) return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    if (scope === 'cast' && refId) {
      const session = await loadCastSession(refId);
      if (!session) return res.status(404).json({ ok: false, error: 'not_found' });
      if (!isAdmin && session.ownerId && session.ownerId !== user.safeKey && session.ownerId !== `user:${user.safeKey}`) {
        return res.status(403).json({ ok: false, error: 'forbidden' });
      }
    }
    const rows = await listFeedback({ scope, refId: refId || undefined });
    const visible = isAdmin
      ? rows
      : rows.filter((f) => f && (f.ownerId === user.safeKey || f.ownerId === `user:${user.safeKey}`));
    return res.json({ ok: true, feedback: visible, visibleDays: FEEDBACK_VISIBLE_DAYS });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'server' });
  }
});

// ── Admin: barcha fikrlar (30 kun faol + arxiv) ──
router.get('/admin/feedback', async (req, res) => {
  if (!req.session?.admin) return res.redirect('/admin/login');
  try {
    const archived = req.query.view === 'archive';
    const scope = req.query.scope === 'cast' ? 'cast' : (req.query.scope === 'midterm' ? 'midterm' : '');
    const all = await listFeedback({ scope: scope || undefined, includeArchived: true });
    const active = all.filter((f) => !f.archivedAt);
    const rows = archived ? all.filter((f) => f.archivedAt) : active;
    res.render('admin/feedback', {
      title: 'Fikr-mulohazalar',
      rows,
      activeCount: active.length,
      archiveCount: all.length - active.length,
      archived,
      scope: scope || 'all',
      visibleDays: FEEDBACK_VISIBLE_DAYS,
      archiveDays: FEEDBACK_ARCHIVE_DAYS,
      ratingLabels: RATING_LABELS,
      csrfToken: req.session?.csrfToken || '',
    });
  } catch (err) {
    console.error('[FEEDBACK] admin page error:', err);
    res.status(500).render('error', { title: '500', message: 'Server xatosi', status: 500 });
  }
});

router.post('/admin/api/feedback/:id/restore', async (req, res) => {
  if (!req.session?.admin) return res.status(403).json({ ok: false });
  try {
    await restoreFeedback(clean(req.params.id, 140));
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false });
  }
});

router.post('/admin/api/feedback/:id/delete', async (req, res) => {
  if (!req.session?.admin) return res.status(403).json({ ok: false });
  try {
    await deleteFeedback(clean(req.params.id, 140));
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false });
  }
});

export default router;
