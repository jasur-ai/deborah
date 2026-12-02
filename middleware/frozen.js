/**
 * Deborah — Muzlatilgan modullar (sodda rejim)
 * --------------------------------------------
 * 12/2026 (user qarori): mahsulot soddalashtirildi — hozir asosiy oqim
 * faqat SAVOLLAR (testlar) va CAST. Taqdimot/slayd, AI va boshqa ilg'or
 * modullar alohida "Muzlatilgan" bo'limga ko'chirildi va hamma uchun
 * o'chirildi.
 *
 * Yoqish/o'chirish yagona joydan: `simpleMode` feature flag
 * (src/config/features.js, env: FEATURE_SIMPLE_MODE).
 *
 * HTML so'rov → 410 + "muzlatilgan" sahifasi (tushunarli xabar).
 * API/JSON so'rov → 410 { ok:false, error:'frozen' }.
 */

import features from '../src/config/features.js';

/**
 * @param {string} label — bo'lim nomi (sahifada ko'rsatiladi)
 */
export function frozenModule(label = "Bu bo'lim") {
  return function frozenGuard(req, res, next) {
    if (!features.isEnabled('simpleMode')) return next();

    const original = String(req.originalUrl || req.url || '');
    const accept = String(req.get?.('accept') || '').toLowerCase();
    const wantsJson =
      original.startsWith('/api/') ||
      accept.includes('application/json') ||
      req.xhr === true;

    if (wantsJson) {
      return res.status(410).json({
        ok: false,
        error: 'frozen',
        message: "Bu bo'lim vaqtincha muzlatilgan. Hozir faqat testlar va Cast ishlaydi.",
      });
    }

    return res.status(410).render('frozen', {
      title: "Muzlatilgan bo'lim — Deborah",
      label,
      status: 410,
    });
  };
}

export default frozenModule;
