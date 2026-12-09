/**
 * Ommaviy testlar ko'rinishi (Role-scoped Public Test Isolation)
 * -------------------------------------------------------------------
 * - O'qituvchi ommaviy qilgan test -> FAQAT ustozlarga ko'rinadi (talabalarga 404/bo'sh).
 * - Talaba ommaviy qilgan test -> FAQAT talabalarga ko'rinadi (ustozlarga/oraliq nazoratga yo'q).
 * - Eski yozuvlar (`publicScope`/`authorRole` yo'q) -> `users/{authorUid}/role` dan aniqlanadi.
 * - Shaxsiy test (`isPublic: false`) boshqa hech kimga ochilmaydi.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import supertest from 'supertest';
import { createApp } from '../../server.js';
import { snapshotDb, restoreDb } from '../helpers/setup.js';
import { fb } from '../../firebase/admin.js';
import { hashPassword, safeKey } from '../../utils/helpers.js';
import { loadRawTest } from '../../services/cast/test-loader.js';

let app;
let httpServer;
let ipCounter = 110;
const nextIp = () => `198.51.100.${++ipCounter}`;

function csrfFrom(html) {
  const m = String(html || '').match(/name="_csrf"\s+value="([^"]+)"/)
    || String(html || '').match(/window\.__CSRF_TOKEN\s*=\s*['"]([^'"]+)['"]/)
    || String(html || '').match(/id="mtq-csrf"\s+value="([^"]+)"/);
  return m ? m[1] : '';
}

async function seedAndLogin(username, role, testsObj) {
  const uk = safeKey(username);
  await fb.set(`users/${uk}`, {
    username,
    email: `${username}@test.uz`,
    email_verified: true,
    password: await hashPassword('VisPass2026!'),
    created_at: Date.now(),
    role,
    role_version: 1,
    tests: testsObj,
  });
  const agent = supertest.agent(app);
  const home = await agent.get('/').set('x-forwarded-for', nextIp());
  const loginRes = await agent
    .post('/user/login')
    .set('x-forwarded-for', nextIp())
    .set('x-landing', '1')
    .type('form')
    .send({ _csrf: csrfFrom(home.text), mode: 'login', username, password: 'VisPass2026!', lang: 'uz' });
  expect(loginRes.status).toBe(200);
  const ws = await agent.get('/user/tests').set('x-forwarded-for', nextIp());
  return { agent, uk, csrf: csrfFrom(ws.text) };
}

describe('Role-scoped Public Test Visibility (Teacher vs Student)', () => {
  const suf = Date.now() % 100000;
  let tA;
  let tB;
  let s1;
  let s2;

  beforeAll(async () => {
    await snapshotDb();
    ({ app, httpServer } = await createApp());
    await new Promise((r) => httpServer.listen(0, r));

    tA = await seedAndLogin(`vis_ta_${suf}`, 'teacher', {
      [`tk_pub_${suf}`]: {
        name: `Fizika Ustoz Ommaviy ${suf}`,
        created_at: Date.now(),
        isPublic: false,
        questions: [
          { text: 'F = m * a kimniki?', type: 'single_choice', options: ['Nyuton', 'Eynshteyn'], correct: 0 },
          { text: 'Yoruglik tezligi?', type: 'single_choice', options: ['3e8', '3e5'], correct: 0 },
        ],
      },
      [`tk_priv_${suf}`]: {
        name: `Fizika Shaxsiy ${suf}`,
        created_at: Date.now(),
        isPublic: false,
        questions: [{ text: 'Private Q', type: 'single_choice', options: ['A', 'B'], correct: 0 }],
      },
    });

    tB = await seedAndLogin(`vis_tb_${suf}`, 'teacher', {});

    s1 = await seedAndLogin(`vis_s1_${suf}`, 'student', {
      [`sk_pub_${suf}`]: {
        name: `Matematika Talaba Ommaviy ${suf}`,
        created_at: Date.now(),
        isPublic: false,
        questions: [
          { text: '10 + 15 = ?', type: 'single_choice', options: ['25', '30'], correct: 0 },
        ],
      },
    });

    s2 = await seedAndLogin(`vis_s2_${suf}`, 'student', {});

    await fb.set(`groups/vis_grp_${suf}`, {
      title: 'VIS-101',
      teacherId: tB.uk,
      studentCount: 1,
      created_at: Date.now(),
    });
  });

  afterAll(async () => {
    await new Promise((r) => httpServer.close(r));
    await restoreDb();
  });

  it('Teacher public test is visible ONLY to other teachers (search, practice, host, cast, midterm) and blocked from students', async () => {
    const tKey = `tk_pub_${suf}`;

    // Teacher A makes tk_pub public
    const tog = await tA.agent
      .post('/user/api/tests/toggle-public')
      .set('x-csrf-token', tA.csrf)
      .send({ key: tKey });
    expect(tog.status).toBe(200);
    expect(tog.body.success).toBe(true);
    expect(tog.body.isPublic).toBe(true);
    expect(tog.body.publicScope).toBe('teacher');

    // Teacher B sees it in search
    const searchTB = await tB.agent.get(`/user/api/tests/search?q=${encodeURIComponent(`Fizika Ustoz Ommaviy ${suf}`)}`);
    expect(searchTB.status).toBe(200);
    expect(searchTB.body.results.some((r) => r.testKey === tKey && r.authorUid === tA.uk && r.publicScope === 'teacher')).toBe(true);

    // Teacher B can open practice, /host, and Cast loader
    const pracTB = await tB.agent.get(`/user/practice?source=user&key=${tKey}&owner=${tA.uk}`);
    expect(pracTB.status).toBe(200);

    const hostTB = await tB.agent.get(`/host?source=user&key=${tKey}&owner=${tA.uk}`);
    expect(hostTB.status).toBe(200);
    expect(hostTB.text).toContain('Nyuton');

    const rawCastTB = await loadRawTest({ type: 'user', key: tKey, owner: tA.uk }, { safeKey: tB.uk, role: 'teacher' });
    expect(rawCastTB.rawQuestions.length).toBe(2);

    // Teacher B sees it in /user/midterm and can attach it to a midterm
    const mtPage = await tB.agent.get('/user/midterm');
    expect(mtPage.status).toBe(200);
    expect(mtPage.text).toContain(`pub:${tA.uk}__${tKey}`);

    const mtCreate = await tB.agent
      .post('/user/api/midterm/create')
      .set('x-csrf-token', csrfFrom(mtPage.text))
      .send({
        title: `Shared Teacher Midterm ${suf}`,
        testKey: `pub:${tA.uk}__${tKey}`,
        groupId: `vis_grp_${suf}`,
        questionCount: 2,
        secondsPerQuestion: 60,
        openMinutes: 80,
        radiusM: 150,
        lat: 41.311,
        lng: 69.241,
      });
    expect(mtCreate.status).toBe(200);
    expect(mtCreate.body.ok).toBe(true);
    const createdMid = (await fb.get(`midterms/${mtCreate.body.id}`)).val();
    expect(createdMid.testOwnerId).toBe(tA.uk);
    expect(createdMid.testKey).toBe(tKey);

    // Student S1 CANNOT see Teacher A's public test anywhere
    const searchS1 = await s1.agent.get(`/user/api/tests/search?q=${encodeURIComponent(`Fizika Ustoz Ommaviy ${suf}`)}`);
    expect(searchS1.status).toBe(200);
    expect(searchS1.body.results.some((r) => r.testKey === tKey)).toBe(false);

    const pracS1 = await s1.agent.get(`/user/practice?source=user&key=${tKey}&owner=${tA.uk}`);
    expect(pracS1.status).toBe(404);

    const hostS1 = await s1.agent.get(`/host?source=user&key=${tKey}&owner=${tA.uk}`);
    expect(hostS1.status).toBe(200);
    expect(hostS1.text).not.toContain('Nyuton');

    await expect(
      loadRawTest({ type: 'user', key: tKey, owner: tA.uk }, { safeKey: s1.uk, role: 'student' }),
    ).rejects.toThrow(/Test topilmadi/);
  });

  it('Student public test is visible ONLY to students and completely hidden from teachers & Oraliq Nazorat', async () => {
    const sKey = `sk_pub_${suf}`;

    // Student S1 makes sk_pub public
    const tog = await s1.agent
      .post('/user/api/tests/toggle-public')
      .set('x-csrf-token', s1.csrf)
      .send({ key: sKey });
    expect(tog.status).toBe(200);
    expect(tog.body.isPublic).toBe(true);
    expect(tog.body.publicScope).toBe('student');

    // Student S2 sees it in search and can practice / host it
    const searchS2 = await s2.agent.get(`/user/api/tests/search?q=${encodeURIComponent(`Matematika Talaba Ommaviy ${suf}`)}`);
    expect(searchS2.status).toBe(200);
    expect(searchS2.body.results.some((r) => r.testKey === sKey && r.authorUid === s1.uk && r.publicScope === 'student')).toBe(true);

    const pracS2 = await s2.agent.get(`/user/practice?source=user&key=${sKey}&owner=${s1.uk}`);
    expect(pracS2.status).toBe(200);

    const hostS2 = await s2.agent.get(`/host?source=user&key=${sKey}&owner=${s1.uk}`);
    expect(hostS2.status).toBe(200);
    expect(hostS2.text).toContain('10 + 15 = ?');

    // Teacher B CANNOT see Student S1's public test in search, practice, host, Cast, or Oraliq Nazorat
    const searchTB = await tB.agent.get(`/user/api/tests/search?q=${encodeURIComponent(`Matematika Talaba Ommaviy ${suf}`)}`);
    expect(searchTB.status).toBe(200);
    expect(searchTB.body.results.some((r) => r.testKey === sKey)).toBe(false);

    const pracTB = await tB.agent.get(`/user/practice?source=user&key=${sKey}&owner=${s1.uk}`);
    expect(pracTB.status).toBe(404);

    const hostTB = await tB.agent.get(`/host?source=user&key=${sKey}&owner=${s1.uk}`);
    expect(hostTB.status).toBe(200);
    expect(hostTB.text).not.toContain('10 + 15 = ?');

    const mtPage = await tB.agent.get('/user/midterm');
    expect(mtPage.status).toBe(200);
    expect(mtPage.text).not.toContain(`pub:${s1.uk}__${sKey}`);

    const mtAttempt = await tB.agent
      .post('/user/api/midterm/create')
      .set('x-csrf-token', csrfFrom(mtPage.text))
      .send({
        title: `Forbidden Student Test Midterm ${suf}`,
        testKey: `pub:${s1.uk}__${sKey}`,
        groupId: `vis_grp_${suf}`,
        questionCount: 1,
        secondsPerQuestion: 60,
        openMinutes: 80,
        radiusM: 150,
        lat: 41.311,
        lng: 69.241,
      });
    expect(mtAttempt.status).toBe(404);
  });

  it('Enforces legacy public_tests fallback (no publicScope/authorRole) via author role and blocks private tests', async () => {
    const legacyKey = `tk_leg_${suf}`;
    await fb.set(`users/${tA.uk}/tests/${legacyKey}`, {
      name: `Legacy Ustoz ${suf}`,
      created_at: Date.now(),
      isPublic: true,
      questions: [{ text: 'Legacy Q1', type: 'single_choice', options: ['X', 'Y'], correct: 0 }],
    });
    // Legacy record lacking publicScope & authorRole
    await fb.set(`public_tests/${tA.uk}__${legacyKey}`, {
      name: `Legacy Ustoz ${suf}`,
      authorName: `vis_ta_${suf}`,
      authorUid: tA.uk,
      testKey: legacyKey,
      count: 1,
      created: Date.now(),
    });

    // Teacher B can access legacy teacher test; Student S1 cannot
    const searchTB = await tB.agent.get(`/user/api/tests/search?q=${encodeURIComponent(`Legacy Ustoz ${suf}`)}`);
    expect(searchTB.body.results.some((r) => r.testKey === legacyKey)).toBe(true);
    const searchS1 = await s1.agent.get(`/user/api/tests/search?q=${encodeURIComponent(`Legacy Ustoz ${suf}`)}`);
    expect(searchS1.body.results.some((r) => r.testKey === legacyKey)).toBe(false);

    // Private test is blocked from another teacher
    const privKey = `tk_priv_${suf}`;
    const privHost = await tB.agent.get(`/host?source=user&key=${privKey}&owner=${tA.uk}`);
    expect(privHost.status).toBe(200);
    expect(privHost.text).not.toContain('Private Q');
    const privPrac = await tB.agent.get(`/user/practice?source=user&key=${privKey}&owner=${tA.uk}`);
    expect(privPrac.status).toBe(404);
  });

  it('Renders shared teacher public tests in /teacher?tab=tests, fixes search esc(), and emits absolute OG PNG + updated description on / and /ustoz', async () => {
    const tKey = `tk_pub_${suf}`;
    const sKey = `sk_pub_${suf}`;

    // Teacher B sees Teacher A public test in /teacher?tab=tests, NOT Student S1 public test
    const tpRes = await tB.agent.get('/teacher?tab=tests');
    expect(tpRes.status).toBe(200);
    expect(tpRes.text).toContain('tp-shared-test-list');
    expect(tpRes.text).toContain(encodeURIComponent(`pub:${tA.uk}__${tKey}`));
    expect(tpRes.text).not.toContain(encodeURIComponent(`pub:${s1.uk}__${sKey}`));

    // /user/tests and /user/panel include local esc() inside doSearch so search rendering never crashes
    const testsRes = await tB.agent.get('/user/tests');
    expect(testsRes.status).toBe(200);
    expect(testsRes.text).toContain('const esc = (s) =>');

    // Public OG meta on / and /ustoz uses absolute HTTPS PNG URL + updated description
    const anon = supertest.agent(app);
    const homeRes = await anon.get('/');
    expect(homeRes.status).toBe(200);
    expect(homeRes.text).toMatch(/<meta property="og:image" content="https?:\/\/[^"]+\/images\/og-image\.png\?v=5">/);
    expect(homeRes.text).toContain('Oraliq nazorat');

    const ustozRes = await anon.get('/ustoz');
    expect(ustozRes.status).toBe(200);
    expect(ustozRes.text).toMatch(/<meta property="og:image" content="https?:\/\/[^"]+\/images\/og-image\.png\?v=5">/);
    expect(ustozRes.text).toMatch(/<meta property="og:url" content="https?:\/\/[^"]+\/ustoz">/);
    expect(ustozRes.text).toMatch(/<meta property="og:description" content="O(?:'|&#39;|&#x27;)qituvchilar uchun oraliq nazorat/);
    expect(ustozRes.text).toContain('Oraliq nazorat');
  });
});
