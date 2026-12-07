/**
 * Landing Login UX Regression Tests
 *
 * Covers the fixes for "Tarmoq xatosi — qayta urinib ko'ring" during ordinary
 * student / landing login flows:
 *  1. Fresh student login via POST /user/login (X-Landing: 1) → 200 JSON { ok: true, redirect: '/user/panel' }
 *  2. Already-authenticated user submitting login on / (X-Landing: 1) switches cleanly → JSON redirect (NOT 302 HTML)
 *  3. Already-authenticated user submitting register (mode=reg) on / (X-Landing: 1) → JSON redirect (NOT 302 HTML)
 *  4. Student with must_setup_credentials: true → 200 JSON { ok: true, redirect: '/user/complete-account' }
 *  5. Stale _csrf + refresh via GET /api/csrf-token + retry succeeds cleanly
 *  6. createAuthRateLimiter 429 JSON contains both code: 'RATE_LIMITED' and non-empty error string
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import supertest from 'supertest';
import { createApp } from '../../server.js';
import { snapshotDb, restoreDb } from '../helpers/setup.js';
import { fb } from '../../firebase/admin.js';
import { hashPassword } from '../../utils/helpers.js';

let app;
let httpServer;
let ipSeq = 40;

function nextIp() {
  ipSeq += 1;
  return `198.51.100.${ipSeq}`;
}

function csrfFrom(html) {
  const m = String(html || '').match(/name="_csrf"\s+value="([^"]+)"/);
  return m ? m[1] : '';
}

async function seedUser(username, { role = 'student', password = 'StudentPass123!', mustSetupCredentials = false } = {}) {
  const hashed = await hashPassword(password);
  await fb.set(`users/${username}`, {
    username,
    safeKey: username,
    email: `${username}@test.uz`,
    email_verified: true,
    password: hashed,
    role,
    role_version: 1,
    isVip: false,
    created_at: Date.now(),
    must_setup_credentials: mustSetupCredentials,
    settings: { lang: 'uz' },
  });
}

describe('Landing login UX & X-Landing JSON guarantees', () => {
  const ts = Date.now() % 1000000;
  const studentU = `llux_stu_${ts}`;
  const teacherU = `llux_tch_${ts}`;
  const setupU = `llux_set_${ts}`;
  const pass = 'StudentPass123!Strong';

  beforeAll(async () => {
    await snapshotDb();
    ({ app, httpServer } = await createApp());
    await new Promise((r) => httpServer.listen(0, r));
    await seedUser(studentU, { role: 'student', password: pass });
    await seedUser(teacherU, { role: 'teacher', password: pass });
    await seedUser(setupU, { role: 'student', password: pass, mustSetupCredentials: true });
  });

  afterAll(async () => {
    await restoreDb();
    await new Promise((r) => httpServer.close(r));
  });

  it('fresh student login with X-Landing: 1 returns 200 JSON { ok: true, redirect: "/user/panel" }', async () => {
    const agent = supertest.agent(app);
    const page = await agent.get('/');
    expect(page.status).toBe(200);
    const csrf = csrfFrom(page.text);
    expect(csrf).toBeTruthy();

    const res = await agent
      .post('/user/login')
      .set('x-forwarded-for', nextIp())
      .set('X-Landing', '1')
      .set('X-CSRF-Token', csrf)
      .type('form')
      .send({ _csrf: csrf, mode: 'login', lang: 'uz', username: studentU, password: pass });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toEqual({ ok: true, redirect: '/user/panel' });

    const panel = await agent.get('/user/panel');
    expect(panel.status).toBe(200);
  });

  it('already-authenticated teacher logging in as student via X-Landing: 1 gets JSON redirect and switches session', async () => {
    const agent = supertest.agent(app);
    const ip = nextIp();

    // Step 1: log in as teacher
    const p1 = await agent.get('/');
    const csrf1 = csrfFrom(p1.text);
    const r1 = await agent
      .post('/user/login')
      .set('x-forwarded-for', ip)
      .set('X-Landing', '1')
      .type('form')
      .send({ _csrf: csrf1, mode: 'login', lang: 'uz', username: teacherU, password: pass });
    expect(r1.status).toBe(200);
    expect(r1.body.ok).toBe(true);
    expect(r1.body.redirect).toBe('/teacher');

    // Step 2: visit / (which renders #fLogin even while logged in) and log in as student
    const p2 = await agent.get('/');
    const csrf2 = csrfFrom(p2.text);
    const r2 = await agent
      .post('/user/login')
      .set('x-forwarded-for', ip)
      .set('X-Landing', '1')
      .set('X-CSRF-Token', csrf2)
      .type('form')
      .send({ _csrf: csrf2, mode: 'login', lang: 'uz', username: studentU, password: pass });

    expect(r2.status).toBe(200);
    expect(r2.headers['content-type']).toContain('application/json');
    expect(r2.body).toEqual({ ok: true, redirect: '/user/panel' });

    const panel = await agent.get('/user/panel');
    expect(panel.status).toBe(200);
    expect(panel.text).toContain(studentU);
  });

  it('already-authenticated user submitting mode=reg with X-Landing: 1 returns JSON redirect (not 302 HTML)', async () => {
    const agent = supertest.agent(app);
    const ip = nextIp();

    const p1 = await agent.get('/');
    const csrf1 = csrfFrom(p1.text);
    const loginRes = await agent
      .post('/user/login')
      .set('x-forwarded-for', ip)
      .set('X-Landing', '1')
      .type('form')
      .send({ _csrf: csrf1, mode: 'login', lang: 'uz', username: studentU, password: pass });
    expect(loginRes.status).toBe(200);

    const p2 = await agent.get('/');
    const csrf2 = csrfFrom(p2.text);
    const regRes = await agent
      .post('/user/login')
      .set('x-forwarded-for', ip)
      .set('X-Landing', '1')
      .type('form')
      .send({ _csrf: csrf2, mode: 'reg', lang: 'uz', username: 'other', password: pass });

    expect(regRes.status).toBe(200);
    expect(regRes.headers['content-type']).toContain('application/json');
    expect(regRes.body).toEqual({ ok: true, redirect: '/user/panel' });
  });

  it('student with must_setup_credentials: true gets JSON redirect to /user/complete-account', async () => {
    const agent = supertest.agent(app);
    const p = await agent.get('/');
    const csrf = csrfFrom(p.text);

    const res = await agent
      .post('/user/login')
      .set('x-forwarded-for', nextIp())
      .set('X-Landing', '1')
      .type('form')
      .send({ _csrf: csrf, mode: 'login', lang: 'uz', username: setupU, password: pass });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toEqual({ ok: true, redirect: '/user/complete-account' });
  });

  it('stale CSRF returns 403 JSON, then refreshing via /api/csrf-token and retrying succeeds', async () => {
    const agent = supertest.agent(app);
    const ip = nextIp();
    await agent.get('/');

    const badRes = await agent
      .post('/user/login')
      .set('x-forwarded-for', ip)
      .set('X-Landing', '1')
      .type('form')
      .send({ _csrf: 'stale-token-xyz', mode: 'login', lang: 'uz', username: studentU, password: pass });

    expect(badRes.status).toBe(403);
    expect(badRes.headers['content-type']).toContain('application/json');
    expect(badRes.body.error).toMatch(/csrf/i);

    const tokRes = await agent.get('/api/csrf-token');
    expect(tokRes.status).toBe(200);
    const fresh = tokRes.body.csrfToken;
    expect(fresh).toBeTruthy();

    const retryRes = await agent
      .post('/user/login')
      .set('x-forwarded-for', ip)
      .set('X-Landing', '1')
      .set('X-CSRF-Token', fresh)
      .type('form')
      .send({ _csrf: fresh, mode: 'login', lang: 'uz', username: studentU, password: pass });

    expect(retryRes.status).toBe(200);
    expect(retryRes.body).toEqual({ ok: true, redirect: '/user/panel' });
  });

  it('authRateLimiter 429 response includes both code: RATE_LIMITED and non-empty error message', async () => {
    const agent = supertest.agent(app);
    const page = await agent.get('/');
    const csrf = csrfFrom(page.text);
    app.get('authRateLimiter')?._reset?.();

    const sendBurst = () =>
      agent
        .post('/user/login')
        .set('x-forwarded-for', '198.51.100.77')
        .set('X-Landing', '1')
        .type('form')
        .send({ _csrf: csrf, lang: 'uz', mode: 'reg', consent: 'on', username: '', password: '' });

    let blocked = null;
    for (let round = 0; round < 6 && !blocked; round += 1) {
      const batch = await Promise.all(Array.from({ length: 8 }, sendBurst));
      blocked = batch.find((r) => r.status === 429) || null;
    }

    expect(blocked).toBeTruthy();
    expect(blocked.body.code).toBe('RATE_LIMITED');
    expect(typeof blocked.body.error).toBe('string');
    expect(blocked.body.error.length).toBeGreaterThan(5);
    app.get('authRateLimiter')?._reset?.();
  });

  it('GET / centers Kirish (.kbtn), uses compact language dropdown, keeps /ustoz + lang inside #hmenu, and hides teacher option from #fReg', async () => {
    const agent = supertest.agent(app);
    const res = await agent.get('/');
    expect(res.status).toBe(200);
    const html = res.text;

    expect(html).toContain('class="hdr hdr-cast"');

    const midMatch = html.match(/<div class="hdr-mid">[\s\S]*?<\/div>/) || [''];
    expect(midMatch[0]).toContain('class="kbtn" href="#auth"');

    const ctrlsMatch = html.match(/<div class="ctrls">[\s\S]*?<\/header>/) || [''];
    expect(ctrlsMatch[0]).toContain('data-lang-dd');
    expect(ctrlsMatch[0]).toContain('class="lang-trig"');
    expect(ctrlsMatch[0]).toContain('id="themeBtn"');
    expect(ctrlsMatch[0]).toContain('id="hbtn"');

    const hmenuMatch = html.match(/<div class="hmenu"[^>]*>[\s\S]*?<\/div>/) || [''];
    expect(hmenuMatch[0]).toContain('href="/ustoz"');
    expect(hmenuMatch[0]).toContain('class="lang hmenu-lang"');

    const fRegMatch = html.match(/<form id="fReg"[\s\S]*?<\/form>/) || [''];
    expect(fRegMatch[0]).toBeTruthy();
    expect(fRegMatch[0]).not.toContain('value="teacher"');
    expect(fRegMatch[0]).not.toContain('auth.roleTeacher');
    expect(fRegMatch[0]).not.toContain('auth.teacherLink');
    expect(html).not.toContain('ftr.teachers');
    const ftrMatch = html.match(/<footer class="ftr"[\s\S]*?<\/footer>/) || [''];
    expect(ftrMatch[0]).toBeTruthy();
    expect(ftrMatch[0]).not.toContain("O'qituvchilar");
    expect(ftrMatch[0]).not.toContain('href="/ustoz"');
    const headMatch = html.match(/<div class="head">[\s\S]*?<!-- CAST DEMO -->/) || [''];
    expect(headMatch[0]).toContain('class="head-join"');
    expect(headMatch[0]).toContain('href="#cast" data-i18n="head.joinCta">Castga ulanish</a>');
    expect(html).not.toContain('class="head-cta"');
    expect(html).not.toContain('Hisobga kirish');
    expect(html).not.toContain('data-i18n="head.loginCta"');
    expect(html).toContain('data-i18n="ftr.legal">© 2026 Deborah</span>');
  });
});
