/**
 * S30 — Admin IXTIYORIY MFA enroll regress testlari.
 *
 * Muammo: ADMIN_MFA_MANDATORY off bo'lgan muhitda admin MFA ni umuman
 * yoqib bo'lmasdi — /admin/mfa 302 (challenge yo'q), /admin/mfa/enroll 302
 * (pending yo'q) → profil "MFA yo'q" va QR/kalit chiqmaydi.
 *
 * S30 fix kontrakti:
 *   1) Logged-in admin + MFA active EMAS → GET /admin/mfa/enroll 200
 *      (QR + secret), voluntary:true.
 *   2) POST /api/admin/mfa/enable (togri kod) → {ok, voluntary:true,
 *      backupCodes} — SESSIYA saqlanadi (qayta grantAdminSession emas).
 *   3) MFA ACTIVE bo'lgach — keyingi login MFA challenge beradi
 *      (mandatory flag'dan qat'i nazar; aks holda ixtiyoriy MFA bypass).
 *   4) GET /admin/profile — mfaEnrolled DB statusidan (true).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createApp } from '../../server.js';
import { ADMIN_MFA_FROZEN } from '../../src/modules/auth/admin-security.js';
import { generate } from 'otplib';
import { enableTotp, getMfaStatus } from '../../src/modules/auth/mfa-totp.js';
import { fb } from '../../firebase/admin.js';
import { hashPassword, safeKey } from '../../utils/helpers.js';

let app, httpServer, adminAgent;
const createdTeacherKeys = [];
const IP = '127.0.0.9';

async function adminLogin(agent) {
  const page = await agent.get('/admin/login').set('x-forwarded-for', IP);
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  return agent.post('/admin/login').set('x-forwarded-for', IP).type('form')
    .send({ username: process.env.ADMIN_USER, password: process.env.ADMIN_PASS, _csrf: csrf, lang: 'uz' })
    .redirects(0);
}

describe('S30: admin ixtiyoriy MFA', () => {
  beforeAll(async () => {
    ({ app, httpServer } = await createApp());
    await new Promise((r) => httpServer.listen(0, r));
  });
  afterAll(async () => {
    await httpServer.close();
    // MUHIM: vitest run ichida barcha test fayllari BITTA temp DB ulashadi.
    // Active mfa_totp/admin qolsa — keyingi admin login testlari MFA challenge
    // oladi (S30 login sharti). Shuning uchun DB holatini tiklaymiz.
    await fb.remove('mfa_totp/admin').catch(() => {});
    await fb.remove('mfa_backup/admin').catch(() => {});
    await fb.remove('mfa_backup_codes/admin').catch(() => {});
    for (const k of createdTeacherKeys) {
      await fb.remove(`users/${k}`).catch(() => {});
      await fb.remove(`mfa_totp/${k}`).catch(() => {});
      await fb.remove(`mfa_backup_codes/${k}`).catch(() => {});
    }
  });

  it('flag off: login session beradi (MFA yo`q — dashboardda kuchli tavsiya banneri chiqadi)', async () => {
    const { default: Supertest } = await import('supertest');
    adminAgent = Supertest.agent(app);
    const res = await adminLogin(adminAgent);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/dashboard');
    const st = await getMfaStatus('admin');
    expect(st.status).not.toBe('active');
    const dash = await adminAgent.get('/admin/dashboard');
    expect(dash.status).toBe(200);
    expect(dash.text).toContain('id="adm-mfa-nudge"');
    expect(dash.text).toContain('/admin/profile?tab=mfa');
  });

  it('GET /admin/mfa/enroll → 200 + haqiqiy QR dataURL + secret (voluntary)', async () => {
    const res = await adminAgent.get('/admin/mfa/enroll');
    expect(res.status).toBe(200);
    expect(res.text).toContain('id="secret"');
    expect(res.text).toContain('__CSRF_TOKEN');
    expect(res.text).toContain('data:image/png;base64,');
    expect(res.text).not.toContain('QR yuklanmadi');
  });

  it('enable (to‘g‘ri kod) → {ok, voluntary:true, backupCodes} — nudge yo‘qoladi', async () => {
    const enrollPage = await adminAgent.get('/admin/mfa/enroll');
    const secret = enrollPage.text.match(/id="secret">([A-Z2-7]+)</)[1];
    const csrf = enrollPage.text.match(/__CSRF_TOKEN = '([a-f0-9]+)'/)[1];
    const code = await generate({ type: 'totp', secret });
    const res = await adminAgent.post('/api/admin/mfa/enable')
      .set('x-csrf-token', csrf).send({ token: String(code) });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.voluntary).toBe(true);
    expect(Array.isArray(res.body.backupCodes)).toBe(true);
    // sessiya saqlandi — dashboard hali ochiq va nudge yopilgan
    const dash = await adminAgent.get('/admin/dashboard');
    expect(dash.status).toBe(200);
    expect(dash.text).not.toContain('id="adm-mfa-nudge"');
    const mfaInfo = await adminAgent.get('/api/admin/profile/mfa');
    expect(mfaInfo.status).toBe(200);
    expect(mfaInfo.body.mfa.status).toBe('active');
    expect(mfaInfo.body.mfa.backupCodesRemaining).toBe(12);
    expect(mfaInfo.body.settingsUrl).toBe('/admin/mfa/enroll');
  });

  it('keyingi login → MFA challenge (mandatory flag off bo‘lsa ham; frozen bo‘lsa dashboard)', async () => {
    const { default: Supertest } = await import('supertest');
    const fresh = Supertest.agent(app);
    const res = await adminLogin(fresh);
    expect(res.status).toBe(302);
    if (ADMIN_MFA_FROZEN) {
      expect(res.headers.location).toBe('/admin/dashboard');
    } else {
      expect(res.headers.location).toMatch(/^\/admin\/mfa\?challenge=/);
      expect((await getMfaStatus('admin')).status).toBe('active');
    }
  });

  it('MFA active → GET /admin/mfa/enroll profile‘ga redirect; rotate/disable reauth bilan ishlaydi', async () => {
    const res = await adminAgent.get('/admin/mfa/enroll').redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/\/admin\/profile/);

    const tok = await adminAgent.get('/api/csrf-token');
    const csrf = tok.body.csrfToken;

    // Reauthsiz → 403 reauth_required
    const noReauth = await adminAgent.post('/api/admin/mfa/backup/rotate')
      .set('x-csrf-token', csrf).send({});
    expect(noReauth.status).toBe(403);
    expect(noReauth.body.error).toBe('reauth_required');

    // Reauth bilan → rotate & disable
    const reauth = await adminAgent.post('/api/admin/reauth')
      .set('x-csrf-token', csrf).send({ password: process.env.ADMIN_PASS });
    expect(reauth.status).toBe(200);

    const rot = await adminAgent.post('/api/admin/mfa/backup/rotate')
      .set('x-csrf-token', csrf).send({});
    expect(rot.status).toBe(200);
    expect(rot.body.backupCodes).toHaveLength(12);

    const dis = await adminAgent.post('/api/admin/mfa/disable')
      .set('x-csrf-token', csrf).send({});
    expect(dis.status).toBe(200);
    expect((await getMfaStatus('admin')).status).toBe('none');
  });

  it('Teacher birinchi kirishda 2FA majburiy emas (hatto NODE_ENV=production da ham); profilda QR bilan yoqiladi', async () => {
    const { default: Supertest } = await import('supertest');
    const prevEnv = process.env.NODE_ENV;
    const prevFlag = process.env.ADMIN_MFA_MANDATORY;
    const uname = `vol_teach_${Date.now() % 100000}`;
    const uKey = safeKey(uname);
    createdTeacherKeys.push(uKey);
    await fb.set(`users/${uKey}`, {
      username: uname,
      email: `${uname}@test.uz`,
      email_verified: true,
      password: await hashPassword('TeacherPass2026!'),
      created_at: Date.now(),
      isVip: false,
      role: 'teacher',
      role_version: 1,
    });

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.ADMIN_MFA_MANDATORY;

      const tAgent = Supertest.agent(app);
      const home = await tAgent.get('/').set('x-forwarded-for', '198.51.100.211');
      const csrf = home.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
      const loginRes = await tAgent.post('/user/login')
        .set('x-forwarded-for', '198.51.100.211')
        .type('form')
        .send({ _csrf: csrf, mode: 'login', username: uname, password: 'TeacherPass2026!', lang: 'uz' });
      expect(loginRes.status).toBe(302);
      expect(loginRes.headers.location).not.toBe('/user/mfa/setup');

      const tDash = await tAgent.get('/teacher');
      expect(tDash.status).toBe(200);
      expect(tDash.text).toContain('id="teacher-mfa-nudge"');
      expect(tDash.text).toContain('/user/security-profile#mfa-card');

      const secPage = await tAgent.get('/user/security-profile');
      const secCsrf = secPage.text.match(/window\.__CSRF_TOKEN = '([^']+)'/)[1];
      const setupRes = await tAgent.post('/api/mfa/totp/setup')
        .set('x-csrf-token', secCsrf).send({});
      expect(setupRes.status).toBe(200);
      expect(setupRes.body.ok).toBe(true);
      expect(setupRes.body.qr).toMatch(/^data:image\/png;base64,/);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevFlag === undefined) delete process.env.ADMIN_MFA_MANDATORY;
      else process.env.ADMIN_MFA_MANDATORY = prevFlag;
    }
  });
});
