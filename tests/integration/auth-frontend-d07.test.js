/**
 * AUTH D-07 — Login frontend render kontrakti (server tomoni)
 * -------------------------------------------------------------
 * Server-rendered login sahifasi invariantlari:
 *   - CSRF hidden input, inline error containerlar, lockout box,
 *     aria-live, auth.js yuklanishi
 *   - XSS: prevUsername to'liq escape qilinadi (inline JS chiqmaydi)
 *   - Xato login → #auth-alert.err + field-level markup (enumeration-safe)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { snapshotDb, restoreDb, startServer, stopServer } from '../helpers/setup.js';

let serverUrl;

beforeAll(async () => {
  snapshotDb();
  serverUrl = await startServer();
}, 90000);

afterAll(async () => {
  await stopServer();
  restoreDb();
});

/** CSRF token + cookie'ni olish (sessiya bilan bog'langan). */
async function getCsrf(path = '/?lang=uz') {
  const res = await fetch(`${serverUrl}${path}`);
  const html = await res.text();
  const m = html.match(/name="_csrf" value="([^"]+)"/) || html.match(/window\.__CSRF_TOKEN = '([^']+)'/);
  const sc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const sid = sc.find((c) => c.startsWith('connect.sid=')) || '';
  const cookie = (sid || res.headers.get('set-cookie') || '').split(';')[0];
  return { csrf: m ? m[1] : null, cookie, res };
}

/** CSRF'li POST — cookie + body bilan. */
async function postForm(path, cookie, body) {
  return fetch(`${serverUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie,
    },
    redirect: 'manual',
    body: new URLSearchParams(body).toString(),
  });
}

describe('AUTH D-07 — login frontend render kontrakti', () => {
  it('GET /user/login (landing redirect) + /user/register — CSRF, inline error, lockout, aria-live', async () => {
    const res = await fetch(`${serverUrl}/user/login`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('name="_csrf"');
    expect(html).toContain('id="fLogin"');
    expect(html).toContain('id="doneLogin"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('/js/landing.js');

    const regHtml = await (await fetch(`${serverUrl}/user/register`)).text();
    expect(regHtml).toContain('id="form-reg"');
    expect(regHtml).toContain('id="lockout-countdown"');
    expect(regHtml).toContain('data-inline-error="reg-username"');
    expect(regHtml).toContain('data-inline-error="reg-password"');
    expect(regHtml).toContain('aria-live="assertive"');
    expect(regHtml).toContain('/js/auth.js');
    expect(regHtml).not.toContain('var total = parseInt');
  });

  it('data-copy EJS-escape: register strength JSON attribute valid parse qilinadi', async () => {
    const res = await fetch(`${serverUrl}/user/register`);
    const html = await res.text();
    const m = html.match(/id="pw-strength-hint"[^>]*data-labels='([^']*)'/);
    expect(m, `pw-strength data-labels topilmadi`).toBeTruthy();
    const decoded = m[1].replace(/&#39;/g, "'").replace(/&#34;/g, '"');
    const labels = JSON.parse(decoded);
    expect(Array.isArray(labels)).toBe(true);
    expect(labels.length).toBe(5);
  });

  it('XSS: prevUsername escape qilinadi — inline <script> chiqmaydi', async () => {
    const { csrf, cookie } = await getCsrf();
    const res = await postForm('/user/login', cookie, {
      _csrf: csrf, lang: 'uz', mode: 'reg', consent: 'on',
      email: `d07xss_${Date.now()}@test.uz`,
      username: '<script>alert(1)</script>',
      password: 'ValidPass123!',
    });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain('&lt;script&gt;alert(1)');
  });

  it('Xato login → landing #auth error redirect yoki #auth-alert.err', async () => {
    const { csrf, cookie } = await getCsrf();
    const res = await postForm('/user/login', cookie, {
      _csrf: csrf, lang: 'uz', mode: 'login',
      username: 'no_such_user_d07',
      password: 'wrong-pass-123',
    });
    expect([200, 302]).toContain(res.status);
    if (res.status === 302) {
      const loc = res.headers.get('location') || '';
      expect(loc).toContain('error=');
      expect(loc).not.toContain('/user/panel');
    } else {
      const html = await res.text();
      expect(html).toMatch(/id="auth-alert"[^>]*class="msg err"/);
      expect(html).toMatch(/data-field="(both|username|password)"/);
    }
  });
});
