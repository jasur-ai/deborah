/**
 * Integration & Unit Tests — Admin Question Banks (/admin/yakuniy),
 * Student-Only Subtestlar & Mock Yakuniy (/user/yakuniy), and /admin/users fixes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import supertest from 'supertest';
import { createApp } from '../../server.js';
import CONFIG from '../../src/config/env.js';
import { snapshotDb, restoreDb } from '../helpers/setup.js';
import { fb } from '../../firebase/admin.js';
import { hashPassword } from '../../utils/helpers.js';
import { icon } from '../../utils/icons.js';
import { parseQuestionsText, parseQuestionsRows } from '../../src/modules/exam-banks/parser.js';

let app;
let httpServer;
let ipSeq = 180;

function nextIp() {
  ipSeq += 1;
  return `198.51.100.${ipSeq}`;
}

function csrfFrom(html) {
  const m = String(html || '').match(/(?:name="_csrf"|id="csrf-token")\s+value="([^"]+)"/)
    || String(html || '').match(/window\.__CSRF_TOKEN = '([^']+)'/);
  return m ? m[1] : '';
}

async function loginAdmin() {
  const agent = supertest.agent(app);
  const lp = await agent.get('/admin/login');
  const csrf = csrfFrom(lp.text);
  const res = await agent
    .post('/admin/login')
    .type('form')
    .send({ username: CONFIG.ADMIN_USER, password: CONFIG.ADMIN_PASS, _csrf: csrf });
  expect(res.status).toBeLessThan(400);
  const dash = await agent.get('/admin/yakuniy');
  expect(dash.status).toBe(200);
  return { agent, csrf: csrfFrom(dash.text) };
}

async function seedAndLoginUser(username, role) {
  const key = username.toLowerCase();
  const pass = 'YakuniyPass123!Strong';
  const existing = await fb.get(`users/${key}`);
  if (!existing.exists()) {
    const hashed = await hashPassword(pass);
    await fb.set(`users/${key}`, {
      username: key,
      safeKey: key,
      email: `${key}@test.uz`,
      email_verified: true,
      password: hashed,
      role,
      role_version: 1,
      isVip: false,
      created_at: Date.now(),
      settings: { lang: 'uz' },
    });
  }
  const agent = supertest.agent(app);
  const page = await agent.get('/');
  const csrf = csrfFrom(page.text);
  const res = await agent
    .post('/user/login')
    .set('x-forwarded-for', nextIp())
    .set('X-Landing', '1')
    .type('form')
    .send({ _csrf: csrf, mode: 'login', lang: 'uz', username: key, password: pass });
  expect(res.status).toBe(200);
  expect(res.body.ok).toBe(true);
  const tok = await agent.get('/api/csrf-token');
  return { agent, csrf: tok.body.csrfToken };
}

function build312Questions() {
  const out = [];
  for (let i = 1; i <= 312; i++) {
    const corr = (i - 1) % 4;
    out.push({
      id: `el_q_${i}`,
      text: `Elektronika savoli #${i}`,
      options: [
        `Variant_A_${i}`,
        `Variant_B_${i}`,
        `Variant_C_${i}`,
        `Variant_D_${i}`,
      ],
      correct: corr,
      explanation: `Izoh #${i}`,
    });
  }
  return out;
}

describe('Admin /users pagination/delete fixes + Subtestlar & Mock Yakuniy', () => {
  const ts = Date.now() % 1000000;
  const stuA = `yk_stua_${ts}`;
  const stuB = `yk_stub_${ts}`;
  const tchU = `yk_tch_${ts}`;
  let createdBankId = null;

  beforeAll(async () => {
    await snapshotDb();
    ({ app, httpServer } = await createApp());
    await new Promise((r) => httpServer.listen(0, r));
  });

  afterAll(async () => {
    await restoreDb();
    await new Promise((r) => httpServer.close(r));
  });

  it('utils/icons.js renders distinct chevronLeft, chevronRight, and ban SVGs', () => {
    const left = icon('chevronLeft', 14);
    const right = icon('chevronRight', 14);
    const banIco = icon('ban', 14);
    expect(left).toContain('points="15 18 9 12 15 6"');
    expect(right).toContain('points="9 18 15 12 9 6"');
    expect(banIco).toContain('<circle cx="12" cy="12" r="10"');
  });

  it('parser supports text (++++ and numbered 1. A) *B)) and Excel rows', () => {
    const txtNum = `
1. Tok kuchi birligi?
A) Volt
*B) Amper
C) Om
D) Vatt
Izoh: Amper — Xalqaro birliklar tizimi

2. Kuchlanish birligi?
A) Om
B) Vatt
C) Volt
D) Amper
Javob: C
`;
    const parsedNum = parseQuestionsText(txtNum);
    expect(parsedNum).toHaveLength(2);
    expect(parsedNum[0].correct).toBe(1);
    expect(parsedNum[0].explanation).toContain('Amper');
    expect(parsedNum[1].correct).toBe(2);

    const txtHemis = `
Birinchi savol?
====
#To'g'ri A
====
Noto'g'ri B
++++
Ikkinchi savol?
====
Noto'g'ri A
====
#To'g'ri B
`;
    const parsedHemis = parseQuestionsText(txtHemis);
    expect(parsedHemis).toHaveLength(2);
    expect(parsedHemis[0].correct).toBe(0);
    expect(parsedHemis[1].correct).toBe(1);

    const rows = [
      ['Savol', 'Variant A', 'Variant B', 'Variant C', 'Variant D', "To'g'ri javob", 'Izoh'],
      ['2+2=?', '3', '4', '5', '6', 'B', 'Oddiy arifmetika'],
      ['3+3=?', '6', '7', '8', '9', 'A', ''],
    ];
    const parsedRows = parseQuestionsRows(rows);
    expect(parsedRows).toHaveLength(2);
    expect(parsedRows[0].correct).toBe(1);
    expect(parsedRows[1].correct).toBe(0);
  });

  it('/admin/users page has non-inverted handlers, pagination works across 25-user slices, and delete rejects invalid keys', async () => {
    const { agent: admin, csrf } = await loginAdmin();

    const usersPage = await admin.get('/admin/users');
    expect(usersPage.status).toBe(200);
    expect(usersPage.text).not.toContain('onclick="loadUsers(currentPage');
    expect(usersPage.text).toContain('id="users-prev"');
    expect(usersPage.text).toContain('id="users-next"');
    expect(usersPage.text).toContain('href="/admin/yakuniy"');

    // Seed 30 extra users for pagination check
    const baseTs = Date.now() - 100000;
    for (let i = 1; i <= 30; i++) {
      await fb.set(`users/pg_u_${ts}_${i}`, {
        username: `pg_u_${ts}_${i}`,
        safeKey: `pg_u_${ts}_${i}`,
        email: `pgu_${ts}_${i}@test.uz`,
        role: 'student',
        created_at: baseTs + i,
      });
    }

    const p1 = await admin.get('/admin/api/users?page=1&pageSize=25');
    expect(p1.status).toBe(200);
    expect(p1.body.users).toHaveLength(25);
    expect(p1.body.total).toBeGreaterThanOrEqual(30);

    const p2 = await admin.get('/admin/api/users?page=2&pageSize=25');
    expect(p2.status).toBe(200);
    expect(p2.body.users.length).toBeGreaterThanOrEqual(5);
    expect(p2.body.users[0].key).not.toBe(p1.body.users[0].key);

    // Guard against empty / unsafe collection-wiping delete keys
    const badDel = await admin
      .post('/admin/api/users/delete')
      .set('X-CSRF-Token', csrf)
      .send({ key: '' });
    expect(badDel.status).toBe(400);

    // Admin can still delete a specific targeted user safely
    const delTarget = `pg_u_${ts}_1`;
    const okDel = await admin
      .post('/admin/api/users/delete')
      .set('X-CSRF-Token', csrf)
      .send({ key: delTarget });
    expect(okDel.status).toBe(200);
    expect(okDel.body.success).toBe(true);
    const snap = await fb.get(`users/${delTarget}`);
    expect(snap.exists()).toBe(false);
    const remainSnap = await fb.get(`users/pg_u_${ts}_2`);
    expect(remainSnap.exists()).toBe(true);
  });

  it('Admin creates 312-question "Elektronika" bank -> 13 subtests (elektronika_01.._10.._13) & Mock 25', async () => {
    const { agent: admin, csrf } = await loginAdmin();
    const qs = build312Questions();

    const saveRes = await admin
      .post('/admin/api/yakuniy/banks/save')
      .set('X-CSRF-Token', csrf)
      .send({ name: 'Elektronika', questions: qs });

    expect(saveRes.status).toBe(200);
    expect(saveRes.body.ok).toBe(true);
    const bank = saveRes.body.bank;
    createdBankId = bank.id;
    expect(bank.slug).toBe('elektronika');
    expect(bank.count).toBe(312);
    expect(bank.subtestCount).toBe(13);
    expect(bank.mockCount).toBe(25);
    expect(bank.subtests[0]).toMatchObject({ num: 1, code: 'elektronika_01', rangeStart: 1, rangeEnd: 25, count: 25 });
    expect(bank.subtests[9]).toMatchObject({ num: 10, code: 'elektronika_10', rangeStart: 226, rangeEnd: 250, count: 25 });
    expect(bank.subtests[12]).toMatchObject({ num: 13, code: 'elektronika_13', rangeStart: 301, rangeEnd: 312, count: 12 });
  });

  it('Strict role isolation: student accesses /user/yakuniy; teacher receives 404 HTML / 403 API & no sidebar link', async () => {
    const { agent: stu } = await seedAndLoginUser(stuA, 'student');
    const { agent: tch } = await seedAndLoginUser(tchU, 'teacher');

    const stuPanel = await stu.get('/user/panel');
    expect(stuPanel.status).toBe(200);
    expect(stuPanel.text).toContain('/user/yakuniy');
    expect(stuPanel.text).not.toContain('href="/midterm"');
    expect(stuPanel.text).not.toContain('href="/user/midterm"');

    const stuTests = await stu.get('/user/tests');
    expect(stuTests.status).toBe(200);
    const secTabsMatch = stuTests.text.match(/<nav class="sec-tabs"[\s\S]*?<\/nav>/) || [''];
    expect(secTabsMatch[0]).toContain('Cast testlari');
    expect(secTabsMatch[0]).not.toContain('href="/user/midterm"');
    expect(secTabsMatch[0]).not.toContain('Oraliq nazorat');
    expect(stuTests.text).not.toContain('class="sec-tab-note"');

    const stuPage = await stu.get('/user/yakuniy');
    expect(stuPage.status).toBe(200);
    expect(stuPage.headers['cache-control']).toContain('no-store');
    expect(stuPage.text).toContain('elektronika_01');
    expect(stuPage.text).toContain('elektronika_13');
    expect(stuPage.text).toContain('data-yk-tab="subtest"');
    expect(stuPage.text).toContain('<span>Subtestlar</span>');
    expect(stuPage.text).toContain('data-yk-tab="mock"');
    expect(stuPage.text).toContain('<span>Mock yakuniy</span>');
    expect(stuPage.text).toContain('data-yk-mtab="top10"');
    expect(stuPage.text).toContain('data-yk-mtab="history"');
    expect(stuPage.text).toContain('data-yk-rtab="review"');
    expect(stuPage.text).toContain('id="yk-finish-confirm"');
    expect(stuPage.text).not.toContain('Subtestlar 25 tadan tartib bilan');
    expect(stuPage.text).not.toContain('<h1>Subtestlar va Mock Yakuniy</h1>');

    const tchPanel = await tch.get('/teacher');
    expect(tchPanel.status).toBe(200);
    expect(tchPanel.text).not.toContain('/user/yakuniy');

    const tchHtml = await tch.get('/user/yakuniy');
    expect(tchHtml.status).toBe(404);

    const tchApi = await tch.get('/user/api/yakuniy/catalog');
    expect(tchApi.status).toBe(403);
  });

  it('Subtest preserves exact order & options, records 1st attempt to public Top-10 ONLY, and supports mistake-only retry', async () => {
    const { agent: stu1, csrf: csrf1 } = await seedAndLoginUser(stuA, 'student');
    const { agent: stu2, csrf: csrf2 } = await seedAndLoginUser(stuB, 'student');

    // Start subtest 1 (questions 1-25) -> exact unshuffled options & includes correct index
    const start1 = await stu1
      .post('/user/api/yakuniy/subtest/start')
      .set('X-CSRF-Token', csrf1)
      .send({ bankId: createdBankId, subIndex: 0 });
    expect(start1.status).toBe(200);
    expect(start1.body.questions).toHaveLength(25);
    expect(start1.body.questions[0].text).toBe('Elektronika savoli #1');
    expect(start1.body.questions[0].options).toEqual(['Variant_A_1', 'Variant_B_1', 'Variant_C_1', 'Variant_D_1']);
    expect(start1.body.questions[0].correct).toBe(0);

    // Tail subtest 13 (questions 301-312 -> 12 questions)
    const start13 = await stu1
      .post('/user/api/yakuniy/subtest/start')
      .set('X-CSRF-Token', csrf1)
      .send({ bankId: createdBankId, subIndex: 12 });
    expect(start13.status).toBe(200);
    expect(start13.body.questions).toHaveLength(12);
    expect(start13.body.questions[0].text).toBe('Elektronika savoli #301');
    expect(start13.body.questions[11].text).toBe('Elektronika savoli #312');

    // Student A 1st attempt on subtest 1: answers 20/25 correctly (5 mistakes: first 5 questions)
    const ansFirst = {};
    start1.body.questions.forEach((q, idx) => {
      ansFirst[q.qId] = idx < 5 ? (q.correct + 1) % 4 : q.correct;
    });
    const sub1 = await stu1
      .post('/user/api/yakuniy/subtest/submit')
      .set('X-CSRF-Token', csrf1)
      .send({ bankId: createdBankId, subIndex: 0, answers: ansFirst, durationSec: 95 });
    expect(sub1.status).toBe(200);
    expect(sub1.body.score).toMatchObject({ correct: 20, total: 25, pct: 80 });
    expect(sub1.body.isFirstPublic).toBe(true);
    expect(sub1.body.mistakeQuestionIds).toHaveLength(5);
    expect(sub1.body.top10.find((r) => r.username === stuA)?.pct).toBe(80);

    // Student A 2nd attempt (25/25 = 100%) -> saved personally, but public Top-10 MUST retain 1st attempt (80%)
    const ansPerfect = {};
    start1.body.questions.forEach((q) => { ansPerfect[q.qId] = q.correct; });
    const sub2 = await stu1
      .post('/user/api/yakuniy/subtest/submit')
      .set('X-CSRF-Token', csrf1)
      .send({ bankId: createdBankId, subIndex: 0, answers: ansPerfect, durationSec: 60 });
    expect(sub2.status).toBe(200);
    expect(sub2.body.isFirstPublic).toBe(false);
    expect(sub2.body.score.pct).toBe(100);
    expect(sub2.body.myHistory).toHaveLength(2);
    expect(sub2.body.top10.filter((r) => r.username === stuA)).toHaveLength(1);
    expect(sub2.body.top10.find((r) => r.username === stuA)?.pct).toBe(80);

    // Student B 1st attempt -> 23/25 (92%) ranks #1 above Student A's 80% on Public Top-10
    const ansB = {};
    start1.body.questions.forEach((q, idx) => { ansB[q.qId] = idx < 2 ? (q.correct + 1) % 4 : q.correct; });
    await stu2
      .post('/user/api/yakuniy/subtest/submit')
      .set('X-CSRF-Token', csrf2)
      .send({ bankId: createdBankId, subIndex: 0, answers: ansB, durationSec: 70 });

    const resGet = await stu2.get(`/user/api/yakuniy/results?type=subtest&bankId=${createdBankId}&subIndex=0`);
    expect(resGet.status).toBe(200);
    expect(resGet.body.top10[0].username).toBe(stuB);
    expect(resGet.body.top10[0].pct).toBe(92);
    expect(resGet.body.top10[1].username).toBe(stuA);
    expect(resGet.body.top10[1].pct).toBe(80);
    // Student B's personal history only has Student B's attempt, not Student A's
    expect(resGet.body.myHistory).toHaveLength(1);

    // Mistake-only retry on Student A's 5 missed questions
    const retryStart = await stu1
      .post('/user/api/yakuniy/subtest/start')
      .set('X-CSRF-Token', csrf1)
      .send({ bankId: createdBankId, subIndex: 0, onlyQuestionIds: sub1.body.mistakeQuestionIds });
    expect(retryStart.status).toBe(200);
    expect(retryStart.body.isRetryMistakes).toBe(true);
    expect(retryStart.body.questions).toHaveLength(5);

    const retryAns = {};
    retryStart.body.questions.forEach((q) => { retryAns[q.qId] = q.correct; });
    const retrySub = await stu1
      .post('/user/api/yakuniy/subtest/submit')
      .set('X-CSRF-Token', csrf1)
      .send({
        bankId: createdBankId,
        subIndex: 0,
        answers: retryAns,
        questionIds: sub1.body.mistakeQuestionIds,
        durationSec: 20,
        isRetryMistakes: true,
      });
    expect(retrySub.status).toBe(200);
    expect(retrySub.body.score).toMatchObject({ correct: 5, total: 5, pct: 100 });
    expect(retrySub.body.top10.find((r) => r.username === stuA)?.pct).toBe(80);
  });

  it('Mock yakuniy selects 25 random questions, shuffles options, hides answers until submit, and returns mistake analysis & retry', async () => {
    const { agent: stu1, csrf } = await seedAndLoginUser(stuA, 'student');

    const mStart = await stu1
      .post('/user/api/yakuniy/mock/start')
      .set('X-CSRF-Token', csrf)
      .send({ bankId: createdBankId });

    expect(mStart.status).toBe(200);
    expect(mStart.body.ok).toBe(true);
    expect(mStart.body.attemptId).toBeTruthy();
    expect(mStart.body.questions).toHaveLength(25);
    // Answers must NOT be leaked before submit
    expect(mStart.body.questions[0].correct).toBeUndefined();

    // Options are shuffled across 25 questions (not all identical in order to authored A,B,C,D)
    const canonicalMatchCount = mStart.body.questions.filter((q) => {
      const n = parseInt(q.qId.replace('el_q_', ''), 10);
      return JSON.stringify(q.options) === JSON.stringify([`Variant_A_${n}`, `Variant_B_${n}`, `Variant_C_${n}`, `Variant_D_${n}`]);
    }).length;
    expect(canonicalMatchCount).toBeLessThan(25);

    // Answer all 25 with option index 0 (probabilistically ~25% right, several mistakes guaranteed unless extreme 4^-25 fluke; deterministic check on review)
    const ans = {};
    mStart.body.questions.forEach((q) => { ans[q.qId] = 0; });

    const mSub = await stu1
      .post('/user/api/yakuniy/mock/submit')
      .set('X-CSRF-Token', csrf)
      .send({ attemptId: mStart.body.attemptId, answers: ans, durationSec: 120 });

    expect(mSub.status).toBe(200);
    expect(mSub.body.ok).toBe(true);
    expect(mSub.body.isFirstPublic).toBe(true);
    expect(mSub.body.score.total).toBe(25);
    expect(mSub.body.review).toHaveLength(25);
    expect(mSub.body.top10[0].username).toBe(stuA);

    if (mSub.body.mistakeQuestionIds.length > 0) {
      const mRetry = await stu1
        .post('/user/api/yakuniy/mock/start')
        .set('X-CSRF-Token', csrf)
        .send({ bankId: createdBankId, onlyQuestionIds: mSub.body.mistakeQuestionIds });
      expect(mRetry.status).toBe(200);
      expect(mRetry.body.isRetryMistakes).toBe(true);
      expect(mRetry.body.questions).toHaveLength(mSub.body.mistakeQuestionIds.length);
    }
  });

  it('CSRF hygiene: /user/api/yakuniy/catalog & results return csrfToken, and stale CSRF recovers via /api/csrf-token for Subtest & Mock start', async () => {
    const { agent: stu1 } = await seedAndLoginUser(stuA, 'student');

    const catRes = await stu1.get('/user/api/yakuniy/catalog');
    expect(catRes.status).toBe(200);
    expect(catRes.body.ok).toBe(true);
    expect(typeof catRes.body.csrfToken).toBe('string');
    expect(catRes.body.csrfToken.length).toBeGreaterThan(10);

    const resGet = await stu1.get(`/user/api/yakuniy/results?type=mock&bankId=${createdBankId}`);
    expect(resGet.status).toBe(200);
    expect(resGet.body.ok).toBe(true);
    expect(resGet.body.csrfToken).toBe(catRes.body.csrfToken);

    // Stale CSRF on Subtest start returns 403, then refreshing via /api/csrf-token succeeds
    const staleSub = await stu1
      .post('/user/api/yakuniy/subtest/start')
      .set('X-CSRF-Token', 'stale-subtest-csrf')
      .send({ bankId: createdBankId, subIndex: 0 });
    expect(staleSub.status).toBe(403);

    // Stale CSRF on Mock start returns 403
    const staleMock = await stu1
      .post('/user/api/yakuniy/mock/start')
      .set('X-CSRF-Token', 'stale-mock-csrf')
      .send({ bankId: createdBankId });
    expect(staleMock.status).toBe(403);

    const tokRes = await stu1.get('/api/csrf-token');
    expect(tokRes.status).toBe(200);
    expect(tokRes.headers['cache-control']).toContain('no-store');
    const fresh = tokRes.body.csrfToken;
    expect(fresh).toBeTruthy();

    const okSub = await stu1
      .post('/user/api/yakuniy/subtest/start')
      .set('X-CSRF-Token', fresh)
      .send({ bankId: createdBankId, subIndex: 0, _csrf: fresh });
    expect(okSub.status).toBe(200);
    expect(okSub.body.ok).toBe(true);

    const okMock = await stu1
      .post('/user/api/yakuniy/mock/start')
      .set('X-CSRF-Token', fresh)
      .send({ bankId: createdBankId, _csrf: fresh });
    expect(okMock.status).toBe(200);
    expect(okMock.body.ok).toBe(true);
  });

  it('Admin can delete a question bank without touching any users', async () => {
    const { agent: admin, csrf } = await loginAdmin();
    const del = await admin
      .post('/admin/api/yakuniy/banks/delete')
      .set('X-CSRF-Token', csrf)
      .send({ id: createdBankId });
    expect(del.status).toBe(200);
    expect(del.body.ok).toBe(true);

    const banksRes = await admin.get('/admin/api/yakuniy/banks');
    expect(banksRes.status).toBe(200);
    expect(banksRes.body.banks.some((b) => b.id === createdBankId)).toBe(false);

    // Verify existing student user was NOT deleted
    const stuSnap = await fb.get(`users/${stuA}`);
    expect(stuSnap.exists()).toBe(true);
  });
});
