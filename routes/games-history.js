/**
 * Deborah — "O'yinlar" (Cast o'yinlari tarixi va shoxsupa natijalari)
 * -------------------------------------------------------------------
 * Oddiy foydalanuvchilar (talaba) ham, o'qituvchilar ham o'tkazgan Cast
 * o'yinlarini shu yerda ko'radi:
 *  - 1 oy (30 kun) faol bazada
 *  - keyin 1 yil (365 kun) arxivda
 *  - so'ngra avtomatik o'chiriladi
 */

import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { listUserCastGames, getCastGameDetail } from '../services/cast/game-history.js';

const router = Router();

function guardActiveUser(req, res, next) {
  const role = req.session?.user?.role;
  if (!role || role === 'teacher_pending' || role === 'teacher_rejected') {
    if (req.path.startsWith('/user/api/')) {
      return res.status(403).json({ ok: false, error: "Hisob faollashtirilmagan" });
    }
    return res.redirect('/teacher/pending');
  }
  return next();
}

router.get('/user/games', requireAuth, guardActiveUser, async (req, res) => {
  try {
    const rawFilter = String(req.query.filter || 'all');
    const filter = ['all', 'active', 'archived'].includes(rawFilter) ? rawFilter : 'all';
    const { games, counts } = await listUserCastGames(req.session.user, { filter });
    const initialGameId = String(req.query.game || '').trim();
    return res.render('user/games', {
      title: "O'yinlar",
      user: req.session.user,
      activeNav: 'games',
      games,
      counts,
      currentFilter: filter,
      initialGameId,
    });
  } catch (err) {
    console.error('[GamesHistory] GET /user/games error:', err.message);
    return res.status(500).render('error', {
      title: 'Xatolik',
      message: "O'yinlar tarixini yuklashda xatolik yuz berdi.",
    });
  }
});

router.get('/user/api/games', requireAuth, guardActiveUser, async (req, res) => {
  try {
    const rawFilter = String(req.query.filter || 'all');
    const filter = ['all', 'active', 'archived'].includes(rawFilter) ? rawFilter : 'all';
    const result = await listUserCastGames(req.session.user, { filter });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/user/api/games/:id', requireAuth, guardActiveUser, async (req, res) => {
  try {
    const { status, game } = await getCastGameDetail(req.params.id, req.session.user);
    if (status === 403) {
      return res.status(403).json({ ok: false, error: "Bu o'yin natijalarini ko'rishga ruxsat yo'q" });
    }
    if (status === 404 || !game) {
      return res.status(404).json({ ok: false, error: "O'yin topilmadi" });
    }
    return res.json({ ok: true, game });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;
