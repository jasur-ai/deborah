/**
 * /ustoz Unified Login / Apply + Teacher Invite Codes + Email Decisions
 * -------------------------------------------------------------------
 * Integration tests covering:
 *   1. GET /ustoz renders tabs (Kirish / Ariza yuborish), #fTeacherApply fields, no old link
 *   2. Admin GET /admin/teacher-invites auth guard + HTML render
 *   3. Admin generates invite code, toggles active/inactive, cannot delete, cannot toggle used
 *   4. POST /api/ustoz/apply with active invite code -> immediate role=teacher + /teacher access + code marked used
 *   5. Inactive / reused / invalid invite codes are rejected (403 / 409 / 400)
 *   6. POST /api/ustoz/apply without invite code -> teacher_pending; admin approve keeps user password + sends 1 email
 *   7. POST /api/ustoz/apply without invite code -> admin reject sets teacher_rejected + sends email with reason
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import supertest from 'supertest';
import { snapshotDb, restoreDb } from '../helpers/setup.js';
import { fb } from '../../firebase/admin.js';
import { hashEmail } from '../../src/modules/email/log.js';

let app;
let httpServer;
let ipSeq = 10;

function nextIp() {
  ipSeq = (ipSeq % 240) + 10;
  return `198.51.100.${ipSeq}`;
}

function csrfFrom(html) {
  const m = html.match(/name="_csrf" value="([^"]+)"/);
  return m ? m[1] : null;
}

function csrfFromAdminScript(html) {
  const m = html.match(/const CSRF = "([^"]*)"/);
  return m ? m[1] : null;
}

async function loginAsAdmin(agent) {
  const page = await agent.get('/admin/login');
  const csrf = csrfFrom(page.text);
  const login = await agent
    .post('/admin/login')
    .set('x-forwarded-for', nextIp())
    .type('form')
    .send({
      _csrf: csrf,
      username: process.env.ADMIN_USER || 'admin',
      password: process.env.ADMIN_PASS || 'admin',
    });
  expect([302, 200]).toContain(login.status);
  const invPage = await agent.get('/admin/teacher-invites');
  expect(invPage.status).toBe(200);
  return { csrf: csrfFromAdminScript(invPage.text), invPage };
}

async function adminReauth(agent, csrf) {
  const r = await agent
    .post('/api/admin/reauth')
    .set('x-csrf-token', csrf)
    .set('x-forwarded-for', nextIp())
    .send({ password: process.env.ADMIN_PASS || 'admin' });
  expect(r.status).toBe(200);
  expect(r.body.ok).toBe(true);
}

async function getUstozCsrf(agent) {
  const page = await agent.get('/ustoz');
  expect(page.status).toBe(200);
  return { csrf: csrfFrom(page.text), html: page.text };
}

beforeAll(async () => {
  await snapshotDb();
  const { createApp } = await import('../../server.js');
  const created = await createApp();
  app = created.app;
  httpServer = created.httpServer;
  await new Promise((r) => httpServer.listen(34791, r));
});

afterAll(async () => {
  await restoreDb();
  await new Promise((r) => httpServer.close(r));
});

describe('/ustoz + Teacher Invite Codes + Email Decisions', () => {
  it('GET /ustoz renders unified Kirish / Ariza yuborish tabs without separate teacher-register link', async () => {
    const agent = supertest.agent(app);
    const { html } = await getUstozCsrf(agent);
    expect(html).toContain('data-tab="login"');
    expect(html).toContain('data-tab="apply"');
    expect(html).toContain('id="fTeacherApply"');
    expect(html).toContain('name="inviteCode"');
    expect(html).toContain('<div class="ghost" aria-hidden="true">Deborah</div>');
    expect(html).toContain('/images/logo-vintage.png');
    expect(html).not.toContain('/user/register?role=teacher');
  });

  it('GET /admin/teacher-invites blocks guests and renders for admin', async () => {
    const guest = supertest.agent(app);
    const rGuest = await guest.get('/admin/teacher-invites');
    expect([302, 401, 403]).toContain(rGuest.status);

    const admin = supertest.agent(app);
    const { invPage } = await loginAsAdmin(admin);
    expect(invPage.text).toContain('Taklif kodlari');
    expect(invPage.text).toContain('Yangi taklif kodi yaratish');
  });

  it('Admin generates invite code, toggles inactive/active, redeems via /api/ustoz/apply, and blocks reuse/delete', async () => {
    const admin = supertest.agent(app);
    const { csrf: adminCsrf } = await loginAsAdmin(admin);

    // 1. Generate
    const genRes = await admin
      .post('/admin/api/teacher-invites/generate')
      .set('x-csrf-token', adminCsrf)
      .send({ note: 'Fizika kafedrasi' });
    expect(genRes.status).toBe(201);
    expect(genRes.body.ok).toBe(true);
    const code = genRes.body.invite.code;
    expect(code).toMatch(/^USTOZ-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(genRes.body.invite.active).toBe(true);
    expect(genRes.body.invite.used).toBe(false);

    // 2. Toggle inactive
    const offRes = await admin
      .post(`/admin/api/teacher-invites/${encodeURIComponent(code)}/toggle`)
      .set('x-csrf-token', adminCsrf)
      .send({ active: false });
    expect(offRes.status).toBe(200);
    expect(offRes.body.invite.active).toBe(false);

    // 3. Inactive code blocked on /api/ustoz/apply
    const teacher = supertest.agent(app);
    const { csrf: uCsrf } = await getUstozCsrf(teacher);
    const uname = `ustoz_inv_${Date.now() % 100000}`;
    const email = `${uname}@gmail.com`;
    const pass = 'UstozParol2026!';

    const blockedRes = await teacher
      .post('/api/ustoz/apply')
      .set('x-csrf-token', uCsrf)
      .set('x-forwarded-for', nextIp())
      .send({
        name: 'Dilshod Karimov',
        email,
        username: uname,
        password: pass,
        inviteCode: code,
        lang: 'uz',
      });
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.body.ok).toBe(false);
    expect(blockedRes.body.codeError).toBe('inactive_code');

    // 4. Toggle back to active -> redemption succeeds and logs teacher in
    const onRes = await admin
      .post(`/admin/api/teacher-invites/${encodeURIComponent(code)}/toggle`)
      .set('x-csrf-token', adminCsrf)
      .send({ active: true });
    expect(onRes.status).toBe(200);
    expect(onRes.body.invite.active).toBe(true);

    const okRes = await teacher
      .post('/api/ustoz/apply')
      .set('x-csrf-token', uCsrf)
      .set('x-forwarded-for', nextIp())
      .send({
        name: 'Dilshod Karimov',
        email,
        username: uname,
        password: pass,
        inviteCode: code,
        lang: 'uz',
      });
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);
    expect(okRes.body.mode).toBe('invite');
    expect(okRes.body.redirect).toBe('/teacher');

    // Session can access /teacher workspace immediately
    const ws = await teacher.get('/teacher');
    expect(ws.status).toBe(200);

    // 5. Code is marked used in admin list and cannot be toggled or reused or deleted
    const listRes = await admin.get('/admin/api/teacher-invites');
    expect(listRes.status).toBe(200);
    const found = listRes.body.invites.find((i) => i.code === code);
    expect(found).toBeTruthy();
    expect(found.used).toBe(true);
    expect(found.usedBy).toBe(uname);
    expect(found.usedByEmail).toBe(email);

    const toggleUsedRes = await admin
      .post(`/admin/api/teacher-invites/${encodeURIComponent(code)}/toggle`)
      .set('x-csrf-token', adminCsrf)
      .send({ active: true });
    expect(toggleUsedRes.status).toBe(409);

    const delRes = await admin
      .delete(`/admin/api/teacher-invites/${encodeURIComponent(code)}`)
      .set('x-csrf-token', adminCsrf);
    expect(delRes.status).toBe(404);

    const reuseAgent = supertest.agent(app);
    const { csrf: rCsrf } = await getUstozCsrf(reuseAgent);
    const reuseRes = await reuseAgent
      .post('/api/ustoz/apply')
      .set('x-csrf-token', rCsrf)
      .set('x-forwarded-for', nextIp())
      .send({
        name: 'Ikkinchi Ustoz',
        email: `second_${Date.now() % 100000}@gmail.com`,
        username: `second_${Date.now() % 100000}`,
        password: 'UstozParol2026!',
        inviteCode: code,
        lang: 'uz',
      });
    expect(reuseRes.status).toBe(409);
    expect(reuseRes.body.codeError).toBe('already_used');
  });

  it('Apply without invite -> pending; admin approve keeps chosen password and sends 1 email', async () => {
    const applicant = supertest.agent(app);
    const { csrf: uCsrf } = await getUstozCsrf(applicant);
    const uname = `ustoz_app_${Date.now() % 100000}`;
    const email = `${uname}@gmail.com`;
    const chosenPass = 'MeningParolim2026!';

    const applyRes = await applicant
      .post('/api/ustoz/apply')
      .set('x-csrf-token', uCsrf)
      .set('x-forwarded-for', nextIp())
      .send({
        name: 'Aziza Rasulova',
        email,
        username: uname,
        password: chosenPass,
        inviteCode: '',
        lang: 'uz',
      });
    expect(applyRes.status).toBe(200);
    expect(applyRes.body.ok).toBe(true);
    expect(applyRes.body.mode).toBe('application');

    const userSnap = await fb.get(`users/${uname}`);
    expect(userSnap.exists()).toBe(true);
    expect(userSnap.val().role).toBe('teacher_pending');

    const admin = supertest.agent(app);
    const { csrf: adminCsrf } = await loginAsAdmin(admin);
    await adminReauth(admin, adminCsrf);

    const approveRes = await admin
      .post(`/admin/api/teachers/${uname}/approve`)
      .set('x-csrf-token', adminCsrf)
      .set('x-forwarded-for', nextIp())
      .send({ justification: 'Kafedra mudiri tavsiyasiga asosan tasdiqlandi' });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.ok).toBe(true);
    expect(approveRes.body.role).toBe('teacher');
    expect(approveRes.body.credentialsCreated).toBe(false);
    expect(approveRes.body.emailSent || approveRes.body.emailSimulated).toBe(true);

    // Exactly 1 teacher_approved email logged for this email
    const logSnap = await fb.get('email_log');
    const logs = Object.values(logSnap.val() || {});
    const eHash = hashEmail(email);
    const approvedLogs = logs.filter((l) => l && l.emailHash === eHash && l.template === 'teacher_approved');
    expect(approvedLogs.length).toBe(1);

    // Teacher can log in with the password they chose in the application form
    const loginPage = await applicant.get('/ustoz');
    const lCsrf = csrfFrom(loginPage.text);
    const loginRes = await applicant
      .post('/user/login')
      .set('x-landing', '1')
      .set('x-forwarded-for', nextIp())
      .type('form')
      .send({ _csrf: lCsrf, mode: 'login', lang: 'uz', username: uname, password: chosenPass });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.ok).toBe(true);
    expect(loginRes.body.redirect).toBe('/teacher');
  });

  it('Apply without invite -> admin reject sets teacher_rejected and sends email with reason', async () => {
    const applicant = supertest.agent(app);
    const { csrf: uCsrf } = await getUstozCsrf(applicant);
    const uname = `ustoz_rej_${Date.now() % 100000}`;
    const email = `${uname}@gmail.com`;
    const rejectReason = 'Hujjatlar tasdiqlanmadi, kafedra mudiri bilan boglaning';

    const applyRes = await applicant
      .post('/api/ustoz/apply')
      .set('x-csrf-token', uCsrf)
      .set('x-forwarded-for', nextIp())
      .send({
        name: 'Bekzod Alimov',
        email,
        username: uname,
        password: 'BekzodParol2026!',
        inviteCode: '',
        lang: 'uz',
      });
    expect(applyRes.status).toBe(200);

    const admin = supertest.agent(app);
    const { csrf: adminCsrf } = await loginAsAdmin(admin);
    await adminReauth(admin, adminCsrf);

    const rejRes = await admin
      .post(`/admin/api/teachers/${uname}/reject`)
      .set('x-csrf-token', adminCsrf)
      .set('x-forwarded-for', nextIp())
      .send({ justification: rejectReason });
    expect(rejRes.status).toBe(200);
    expect(rejRes.body.ok).toBe(true);
    expect(rejRes.body.role).toBe('teacher_rejected');
    expect(rejRes.body.emailSent || rejRes.body.emailSimulated).toBe(true);

    const userSnap = await fb.get(`users/${uname}`);
    expect(userSnap.val().role).toBe('teacher_rejected');
    expect(userSnap.val().teacher_rejection_reason).toBe(rejectReason);

    const logSnap = await fb.get('email_log');
    const logs = Object.values(logSnap.val() || {});
    const eHash = hashEmail(email);
    const rejectedLogs = logs.filter((l) => l && l.emailHash === eHash && l.template === 'teacher_rejected');
    expect(rejectedLogs.length).toBe(1);
  });

  it('POST /api/ustoz/apply requires letter+digit on 8+ chars and accepts valid 8+ char letter+digit password', async () => {
    const applicant = supertest.agent(app);
    const { csrf: uCsrf } = await getUstozCsrf(applicant);
    const uname = `ustoz_pw_${Date.now() % 100000}`;

    const noDigit = await applicant
      .post('/api/ustoz/apply')
      .set('x-csrf-token', uCsrf)
      .set('x-forwarded-for', nextIp())
      .send({
        name: 'Madina Karimova',
        email: `${uname}_bad@gmail.com`,
        username: `${uname}_bad`,
        password: 'abcdefghij',
        inviteCode: '',
        lang: 'uz',
      });
    expect(noDigit.status).toBe(400);
    expect(noDigit.body.error).toMatch(/harf/i);
    expect(noDigit.body.error).toMatch(/raqam/i);

    const okRes = await applicant
      .post('/api/ustoz/apply')
      .set('x-csrf-token', uCsrf)
      .set('x-forwarded-for', nextIp())
      .send({
        name: 'Madina Karimova',
        email: `${uname}@gmail.com`,
        username: uname,
        password: 'Ustoz2026a',
        inviteCode: '',
        lang: 'uz',
      });
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);
  });
});
