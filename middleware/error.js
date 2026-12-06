/**
 * Deborah — Error Handling Middleware
 */

/**
 * 404 Not Found handler
 */
export function notFound(req, res, next) {
  res.status(404).render('error', {
    title: '404 — Sahifa topilmadi',
    message: 'So\'ralgan sahifa mavjud emas',
    status: 404,
  });
}

/**
 * Global error handler
 */
export function errorHandler(err, req, res, next) {
  console.error('❌ Error:', err.message);
  console.error(err.stack);

  const status = err.status || 500;
  const message = err.expose ? err.message : 'Serverda xatolik yuz berdi';

  // API / landing JSON errors
  if (req.path.startsWith('/api/') || req.get('x-landing') === '1' || req.xhr || res._landingJson) {
    return res.status(status).json({ ok: false, error: message, status });
  }

  // Page errors
  // S34.03: opaque reference ID — support uchun, secret detail oshkor qilmaydi
  const refId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  if (process.env.NODE_ENV !== 'production') {
    console.error(`[Error ${refId}]`, err.message);
  }
  res.status(status).render('error', {
    title: `${status} — Xatolik`,
    message,
    status,
    refId,
    // S16.08: raw stack faqat dev rejimida (render'da ishlatiladi)
    stack: process.env.NODE_ENV === 'production' ? null : err.stack,
    isDev: process.env.NODE_ENV !== 'production',
  });
}

/**
 * CSRF validation middleware (simple token-based)
 */
export function validateCsrf(req, res, next) {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const token = req.body?._csrf || req.headers['x-csrf-token'];
    if (!token || token !== req.session?.csrfToken) {
      const accept = String(req.headers.accept || '');
      const authFormPaths = ['/admin/login', '/user/login', '/user/register', '/user/reset'];
      if (
        accept.includes('text/html') &&
        !req.xhr &&
        req.get('x-landing') !== '1' &&
        !req.originalUrl.startsWith('/api/') &&
        authFormPaths.includes(req.path)
      ) {
        const backPath = req.path;
        return res.status(403).render('error', {
          title: '403 — Sessiya yangilandi',
          message: "Xavfsizlik belgisi eskirgan (CSRF). Iltimos, sahifani yangilab qayta urinib ko'ring.",
          status: 403,
        }, (err, html) => {
          if (!err && html) return res.status(403).send(html);
          return res.status(403).send(
            '<!DOCTYPE html><html lang="uz"><head><meta charset="utf-8"><title>Sessiya yangilandi</title></head>' +
            '<body style="font-family:sans-serif;background:#111318;color:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px">' +
            '<div style="max-width:420px;background:#1c202a;border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:24px;text-align:center">' +
            '<h2 style="margin:0 0 10px">Sessiya yangilandi</h2>' +
            '<p style="color:#94a3b8;font-size:14px;line-height:1.5">Xavfsizlik belgisi eskirgan. Sahifani yangilab qayta kiring.</p>' +
            '<a href="' + backPath + '" style="display:inline-block;margin-top:12px;padding:10px 18px;background:#0284c7;color:#fff;text-decoration:none;border-radius:10px;font-weight:700">Sahifani yangilash</a>' +
            '</div></body></html>'
          );
        });
      }
      return res.status(403).json({ error: 'CSRF token validation failed' });
    }
  }
  next();
}
