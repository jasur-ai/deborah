/**
 * CSRF Token Freshness & Password-Change UX integration tests.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import supertest from 'supertest';
import { createApp } from '../../server.js';
import CONFIG from '../../src/config/env.js';
import { snapshotDb, restoreDb } from '../helpers/setup.js';
import { fb } from '../../firebase/admin.js';

let app;
let httpServer;
let ipSeq = 120;

function nextIp() {
  ipSeq += 1;
  return `198.51.100.${ipSeq}`;
}

function csrfFrom(html) {
  const m = String(html || '').match(/name="_csrf"\s+value="([^"]+)"/);
  return m ? m[1] : '';
}

describe('CSRF freshness & password change UX', () => {
  beforeAll(async () => {
    await snapshotDb();
    ({ app, httpServer } = await createApp());
    await new Promise((r) => httpServer.listen(0, r));
  });

  afterAll(async () => {
    await restoreDb();
    await new Promise((r) => httpServer.close(r));
  });

  it('GET /api/csrf-token returns active session token with no-store headers', async () => {
    const agent = supertest.agent(app);
    const loginPage = await agent.get('/');
    const htmlToken = csrfFrom(loginPage.text);
    expect(htmlToken.length).toBeGreaterThan(16);
    expect(loginPage.headers['cache-control']).toContain('no-store');

    const res = await agent.get('/api/csrf-token');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.body.ok).toBe(true);
    expect(res.body.csrfToken).toBe(htmlToken);
  });

  it('GET /, /admin/login include Cache-Control: no-store and GET /user/login redirects to /#auth', async () => {
    expect(fs.existsSync(path.resolve(process.cwd(), 'views/user/login.ejs'))).toBe(false);
    const agent = supertest.agent(app);
    for (const p of ['/', '/admin/login']) {
      const res = await agent.get(p);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toContain('no-store');
    }
    const redir = await agent.get('/user/login');
    expect(redir.status).toBe(302);
    expect(redir.headers.location).toBe('/#auth');

    const redirReg = await agent.get('/user/login?mode=reg');
    expect(redirReg.status).toBe(302);
    expect(redirReg.headers.location).toBe('/?mode=reg#auth');
  });

  it('POST /user/login with invalid CSRF returns JSON for API/XHR and HTML for browser navigation', async () => {
    const agent = supertest.agent(app);
    await agent.get('/');

    const jsonRes = await agent
      .post('/user/login')
      .set('Accept', 'application/json')
      .set('X-Landing', '1')
      .type('form')
      .send({ _csrf: 'bad-token', mode: 'login', username: 'test', password: 'Password1' });
    expect(jsonRes.status).toBe(403);
    expect(jsonRes.body.error).toBe('CSRF token validation failed');

    const htmlRes = await agent
      .post('/user/login')
      .set('Accept', 'text/html,application/xhtml+xml')
      .type('form')
      .send({ _csrf: 'bad-token', mode: 'login', username: 'test', password: 'Password1' });
    expect(htmlRes.status).toBe(403);
    expect(htmlRes.headers['content-type']).toContain('text/html');
    expect(htmlRes.text).toContain('Sessiya yangilandi');
  });

  it('POST /api/password/change succeeds for teacher with 8+ char letter+digit password and returns message', async () => {
    const agent = supertest.agent(app);
    const uname = `cpux_${Date.now() % 1000000}`;
    const regPage = await agent.get('/');
    const regCsrf = csrfFrom(regPage.text);

    const regRes = await agent
      .post('/user/login')
      .set('x-forwarded-for', nextIp())
      .type('form')
      .send({
        _csrf: regCsrf,
        lang: 'uz',
        mode: 'reg',
        consent: 'on',
        username: uname,
        email: `${uname}@test.uz`,
        password: 'StartPass99!Strong',
      });
    expect(regRes.status).toBe(302);
    await fb.set(`users/${uname}/role`, 'teacher');

    const panel = await agent.get('/user/panel');
    const tokM = panel.text.match(/window\.__CSRF_TOKEN = '([^']+)'/);
    const csrf = tokM ? tokM[1] : '';

    const chRes = await agent
      .post('/api/password/change')
      .set('x-csrf-token', csrf)
      .send({ newPassword: 'parol2026a' });
    expect(chRes.status).toBe(200);
    expect(chRes.body.ok).toBe(true);
    expect(chRes.body.message).toContain("o'zgartirildi");
  });

  it('admin views share unified obsidian shell + teachers removes Universitet/Fan/Tajriba & shows live sending state', async () => {
    const admin = supertest.agent(app);
    const lp = await admin.get('/admin/login');
    const loginCsrf = csrfFrom(lp.text);
    const loginRes = await admin
      .post('/admin/login')
      .type('form')
      .send({ username: CONFIG.ADMIN_USER, password: CONFIG.ADMIN_PASS, _csrf: loginCsrf });
    expect(loginRes.status).toBeLessThan(400);

    for (const p of ['/admin/dashboard', '/admin/observability', '/admin/audit', '/admin/teachers', '/admin/teacher-invites', '/admin/users', '/admin/students']) {
      const r = await admin.get(p);
      expect(r.status, p).toBe(200);
      expect(r.text, `${p} missing admin-mono.css?v=4`).toContain('/css/admin-mono.css?v=4');
      expect(r.text, `${p} missing admin-navbar`).toContain('class="admin-navbar"');
      expect(r.text, `${p} missing admin-sidebar`).toContain('id="admin-sidebar"');
    }

    const teachers = await admin.get('/admin/teachers?filter=all');
    expect(teachers.status).toBe(200);
    expect(teachers.text).toContain('Teacher arizalari');
    expect(teachers.text).toContain('id="t-pending-badge"');
    expect(teachers.text).toContain('t-mail-state--sending');
    expect(teachers.text).not.toContain('<th>Universitet</th>');
    expect(teachers.text).not.toContain('<th>Fan</th>');
    expect(teachers.text).not.toContain('<th>Tajriba</th>');
  });

  it('email provider supports HTTPS port-443 drivers (brevo, resend, webhook)', async () => {
    const { resolveProvider, getProviderOrder, sendEmail } = await import('../../src/modules/email/provider.js');
    expect(resolveProvider({ NODE_ENV: 'production', EMAIL_PROVIDER: 'brevo' })).toBe('brevo');
    expect(resolveProvider({ NODE_ENV: 'production', EMAIL_PROVIDER: 'resend' })).toBe('resend');
    expect(resolveProvider({ NODE_ENV: 'production', EMAIL_PROVIDER: 'webhook' })).toBe('webhook');
    expect(getProviderOrder({ EMAIL_PROVIDER: 'brevo' })[0]).toBe('brevo');

    const origFetch = globalThis.fetch;
    const origKey = process.env.BREVO_API_KEY;
    const calls = [];
    process.env.BREVO_API_KEY = 'test-brevo-key';
    globalThis.fetch = async (url, init) => {
      calls.push({ url, method: init?.method });
      return new Response(JSON.stringify({ messageId: 'brevo-test-123' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    try {
      const out = await sendEmail(
        { to: 'teacher@example.uz', subject: 'Test', html: '<p>Ok</p>', tag: 'test_brevo' },
        { provider: 'brevo', checkSuppressed: async () => false }
      );
      expect(out.ok).toBe(true);
      expect(out.provider).toBe('brevo');
      expect(out.messageId).toBe('brevo-test-123');
      expect(calls.some((c) => c.url === 'https://api.brevo.com/v3/smtp/email')).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      if (origKey === undefined) delete process.env.BREVO_API_KEY;
      else process.env.BREVO_API_KEY = origKey;
    }
  });

  it('POST /api/admin/profile/password returns { ok: true, updatedAt }', async () => {
    const admin = supertest.agent(app);
    const lp = await admin.get('/admin/login');
    const loginCsrf = csrfFrom(lp.text);
    const loginRes = await admin
      .post('/admin/login')
      .type('form')
      .send({ username: CONFIG.ADMIN_USER, password: CONFIG.ADMIN_PASS, _csrf: loginCsrf });
    expect(loginRes.status).toBeLessThan(400);

    const prof = await admin.get('/admin/profile');
    expect(prof.status).toBe(200);
    const csrfM = prof.text.match(/var CSRF = '([^']+)'/);
    const csrf = csrfM ? csrfM[1] : '';

    const res = await admin
      .post('/api/admin/profile/password')
      .set('x-csrf-token', csrf)
      .send({ newPassword: 'AdminNew2026', confirmPassword: 'AdminNew2026' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(typeof res.body.updatedAt).toBe('number');
  });
});
