/**
 * Deborah — Stabilization & UI Overhaul Regression Suite
 *
 * Covers the 4 core stabilization pillars:
 *   1. Uptime / MemoryStore protection: cookieless GET & HEAD health probes + static assets
 *   2. Student sidebar split (Subtestlar vs Mock yakuniy) + strict student-only role isolation
 *   3. Admin statistics overview (roleBreakdown, midterms, yakuniy, recentGames) & cast_game_history merge
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import supertest from 'supertest';
import { createApp } from '../../server.js';
import { fb } from '../../firebase/admin.js';
import { hashPassword } from '../../utils/helpers.js';
import CONFIG from '../../src/config/env.js';
import { snapshotDb, restoreDb } from '../helpers/setup.js';

let app;
let httpServer;
let ipCounter = 70;

function nextIp() {
  ipCounter += 1;
  return `203.0.114.${ipCounter}`;
}

function csrfFrom(html) {
  const m =
    html.match(/name="_csrf"\s+value="([^"]+)"/) ||
    html.match(/window\.__CSRF_TOKEN\s*=\s*['"]([^'"]+)['"]/);
  return m ? m[1] : '';
}

async function seedAndLogin(username, role) {
  const key = username.toLowerCase();
  const pass = 'StabRegPass2026!';
  await fb.set(`users/${key}`, {
    username: key,
    safeKey: key,
    email: `${key}@test.uz`,
    email_verified: true,
    password: await hashPassword(pass),
    role,
    role_version: 1,
    isVip: false,
    created_at: Date.now(),
    settings: { lang: 'uz' },
  });
  const agent = supertest.agent(app);
  const home = await agent.get('/');
  const csrf = csrfFrom(home.text);
  const res = await agent
    .post('/user/login')
    .set('x-forwarded-for', nextIp())
    .set('X-Landing', '1')
    .type('form')
    .send({ _csrf: csrf, mode: 'login', lang: 'uz', username: key, password: pass });
  expect(res.status).toBe(200);
  expect(res.body.ok).toBe(true);
  return agent;
}

describe('Stabilization Regression Suite', () => {
  const stamp = Date.now() % 1000000;
  const studentName = `stab_stu_${stamp}`;
  const teacherName = `stab_tch_${stamp}`;
  const castHistoryId = `stab_reg_game_${stamp}`;

  beforeAll(async () => {
    snapshotDb();
    const created = await createApp();
    app = created.app;
    httpServer = created.httpServer;
    await new Promise((r) => httpServer.listen(0, r));
  });

  afterAll(async () => {
    await fb.remove(`cast_game_history/${castHistoryId}`).catch(() => {});
    await fb.remove(`users/${studentName}`).catch(() => {});
    await fb.remove(`users/${teacherName}`).catch(() => {});
    if (httpServer && httpServer.listening) {
      await new Promise((r) => httpServer.close(r));
    }
    restoreDb();
  });

  it('1) UptimeRobot health probes (GET & HEAD /health, /healthz, /ready) and static CSS are cookieless', async () => {
    const anon = supertest(app);
    for (const path of ['/health', '/healthz', '/ready']) {
      const getRes = await anon.get(path);
      expect(getRes.status, `GET ${path}`).toBe(200);
      expect(getRes.headers['cache-control']).toContain('no-store');
      expect(getRes.headers['set-cookie'], `GET ${path} should not allocate session cookie`).toBeUndefined();

      const headRes = await anon.head(path);
      expect(headRes.status, `HEAD ${path}`).toBe(200);
      expect(headRes.headers['cache-control']).toContain('no-store');
      expect(headRes.headers['set-cookie'], `HEAD ${path} should not allocate session cookie`).toBeUndefined();
    }

    const cssRes = await anon.get('/css/yakuniy.css');
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers['set-cookie']).toBeUndefined();
  });

  it('2) Student sidebar splits Subtestlar & Mock yakuniy; teacher sidebar excludes both & gets 404 on ?tab=mock', async () => {
    const stu = await seedAndLogin(studentName, 'student');
    const tch = await seedAndLogin(teacherName, 'teacher');

    const stuPanel = await stu.get('/user/panel');
    expect(stuPanel.status).toBe(200);
    expect(stuPanel.text).toContain('/user/yakuniy?tab=subtest');
    expect(stuPanel.text).toContain('Subtestlar');
    expect(stuPanel.text).toContain('/user/yakuniy?tab=mock');
    expect(stuPanel.text).toContain('Mock yakuniy');

    const mockPage = await stu.get('/user/yakuniy?tab=mock');
    expect(mockPage.status).toBe(200);
    expect(mockPage.text).toContain('class="yk-tab is-active" data-yk-tab="mock"');

    const tchWs = await tch.get('/teacher');
    expect(tchWs.status).toBe(200);
    expect(tchWs.text).not.toContain('/user/yakuniy?tab=subtest');
    expect(tchWs.text).not.toContain('/user/yakuniy?tab=mock');

    const tchYakuniy = await tch.get('/user/yakuniy?tab=mock');
    expect(tchYakuniy.status).toBe(404);
  });

  it('3) Admin /admin/api/stats exposes full platform metrics and /admin/api/results includes cast_game_history', async () => {
    await fb.set(`cast_game_history/${castHistoryId}`, {
      joinCode: 'REG991',
      title: 'Regression Cast Game',
      ownerName: 'ustoz_reg',
      createdAt: Date.now() - 60000,
      endedAt: Date.now(),
      playerCount: 3,
      questionCount: 5,
      status: 'active',
      podium: [{ displayAlias: 'Ali', score: 1200, rank: 1 }],
    });

    const admin = supertest.agent(app);
    const loginPage = await admin.get('/admin/login');
    const csrf = csrfFrom(loginPage.text);
    const loginRes = await admin.post('/admin/login').type('form').send({
      username: CONFIG.ADMIN_USER,
      password: CONFIG.ADMIN_PASS,
      _csrf: csrf,
    });
    expect(loginRes.status).toBe(302);

    const statsRes = await admin.get('/admin/api/stats');
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.roleBreakdown).toBeTruthy();
    expect(typeof statsRes.body.roleBreakdown.student).toBe('number');
    expect(typeof statsRes.body.roleBreakdown.teacher).toBe('number');
    expect(statsRes.body.midterms).toBeTruthy();
    expect(typeof statsRes.body.midterms.total).toBe('number');
    expect(statsRes.body.yakuniy).toBeTruthy();
    expect(typeof statsRes.body.yakuniy.banks).toBe('number');
    expect(Array.isArray(statsRes.body.recentGames)).toBe(true);
    expect(
      statsRes.body.recentGames.some((g) => g.id === castHistoryId && g.source === 'cast_history')
    ).toBe(true);

    const resultsRes = await admin.get('/admin/api/results');
    expect(resultsRes.status).toBe(200);
    expect(Array.isArray(resultsRes.body.results)).toBe(true);
    expect(
      resultsRes.body.results.some((r) => r.id === castHistoryId && r.source === 'cast_history' && r.code === 'REG991')
    ).toBe(true);
  });

  it('4) Existing exam banks stay intact & student Subtest + Mock yakuniy flow works end-to-end', async () => {
    const bankId = `eb_stabreg_${stamp}`;
    const questions = Array.from({ length: 30 }, (_, i) => ({
      id: `q_sr_${i + 1}`,
      text: `StabReg savoli #${i + 1}`,
      options: [`OptA_${i + 1}`, `OptB_${i + 1}`, `OptC_${i + 1}`, `OptD_${i + 1}`],
      correct: i % 4,
      explanation: `Izoh #${i + 1}`,
    }));
    await fb.set(`exam_banks/${bankId}`, {
      id: bankId,
      name: 'Fizika Regression',
      slug: 'fizika_regression',
      count: 30,
      questions,
      createdAt: Date.now() - 5000,
      updatedAt: Date.now(),
      updatedBy: 'admin',
    });

    const stu = await seedAndLogin(studentName, 'student');
    const tokRes = await stu.get('/api/csrf-token');
    const csrf = tokRes.body.csrfToken;

    const ykPage = await stu.get('/user/yakuniy');
    expect(ykPage.status).toBe(200);
    expect(ykPage.text).toContain('window.__YK_CATALOG__');
    expect(ykPage.text).toContain('Fizika Regression');

    const catRes = await stu.get('/user/api/yakuniy/catalog');
    expect(catRes.status).toBe(200);
    const bankEntry = (catRes.body.banks || []).find((b) => b.id === bankId);
    expect(bankEntry).toBeTruthy();
    expect(bankEntry.subtests.length).toBe(2);
    expect(bankEntry.subtests[0].rangeStart).toBe(1);
    expect(bankEntry.subtests[0].rangeEnd).toBe(25);
    expect(bankEntry.subtests[1].rangeStart).toBe(26);
    expect(bankEntry.subtests[1].rangeEnd).toBe(30);
    expect(bankEntry.mockCount).toBe(25);

    // Subtest start preserves option order and returns 25 questions
    const subStart = await stu
      .post('/user/api/yakuniy/subtest/start')
      .set('X-CSRF-Token', csrf)
      .send({ bankId, subIndex: 0 });
    expect(subStart.status).toBe(200);
    expect(subStart.body.ok).toBe(true);
    expect(subStart.body.questions.length).toBe(25);
    expect(subStart.body.questions[0].options).toEqual(['OptA_1', 'OptB_1', 'OptC_1', 'OptD_1']);

    const subAnswers = {};
    subStart.body.questions.forEach((q, idx) => {
      subAnswers[q.qId] = idx < 20 ? q.correct : ((q.correct + 1) % 4);
    });
    const subSubmit = await stu
      .post('/user/api/yakuniy/subtest/submit')
      .set('X-CSRF-Token', csrf)
      .send({ bankId, subIndex: 0, answers: subAnswers, durationSec: 42 });
    expect(subSubmit.status).toBe(200);
    expect(subSubmit.body.ok).toBe(true);
    expect(subSubmit.body.score.correct).toBe(20);
    expect(subSubmit.body.score.total).toBe(25);
    expect(subSubmit.body.isFirstPublic).toBe(true);
    expect(subSubmit.body.top10.some((t) => t.username === studentName && t.isMe)).toBe(true);
    expect(subSubmit.body.myHistory.length).toBeGreaterThanOrEqual(1);

    // Mock start strips answer key from client questions
    const mockStart = await stu
      .post('/user/api/yakuniy/mock/start')
      .set('X-CSRF-Token', csrf)
      .send({ bankId });
    expect(mockStart.status).toBe(200);
    expect(mockStart.body.ok).toBe(true);
    expect(mockStart.body.attemptId).toBeTruthy();
    expect(mockStart.body.questions.length).toBe(25);
    expect(mockStart.body.questions[0].correct).toBeUndefined();

    const mockAnswers = {};
    mockStart.body.questions.forEach((q) => {
      mockAnswers[q.qId] = 0;
    });
    const mockSubmit = await stu
      .post('/user/api/yakuniy/mock/submit')
      .set('X-CSRF-Token', csrf)
      .send({ attemptId: mockStart.body.attemptId, answers: mockAnswers, durationSec: 60 });
    expect(mockSubmit.status).toBe(200);
    expect(mockSubmit.body.ok).toBe(true);
    expect(mockSubmit.body.score.total).toBe(25);
    expect(Array.isArray(mockSubmit.body.mistakeQuestionIds)).toBe(true);

    // Confirm bank remains intact in DB after student runs
    const intactSnap = await fb.get(`exam_banks/${bankId}`);
    expect(intactSnap.exists()).toBe(true);
    expect(intactSnap.val().questions.length).toBe(30);
  });

  it('5) Bidirectional strict role isolation: teacher<->student routes, APIs, midterms, yakuniy & public tests never leak', async () => {
    const stu = await seedAndLogin(studentName, 'student');
    const tch = await seedAndLogin(teacherName, 'teacher');
    const stuCsrf = (await stu.get('/api/csrf-token')).body.csrfToken;
    const tchCsrf = (await tch.get('/api/csrf-token')).body.csrfToken;

    const midId = `mid_iso_${stamp}`;
    await fb.set(`midterms/${midId}`, {
      id: midId,
      title: 'Isolation Midterm',
      code: 'ISO999',
      ownerId: teacherName,
      status: 'draft',
      groupId: 'grp_none',
      createdAt: Date.now(),
    });

    const tPubKey = `tpub_${stamp}`;
    const sPubKey = `spub_${stamp}`;
    await fb.set(`users/${teacherName}/tests/${tPubKey}`, {
      name: `UstozSecretPublic_${stamp}`,
      isPublic: true,
      publicScope: 'teacher',
      questions: [{ text: 'Q1?', options: [{ text: 'A', isCorrect: true }, { text: 'B', isCorrect: false }] }],
      created_at: Date.now(),
    });
    await fb.set(`public_tests/${teacherName}__${tPubKey}`, {
      name: `UstozSecretPublic_${stamp}`,
      authorName: teacherName,
      authorUid: teacherName,
      authorRole: 'teacher',
      publicScope: 'teacher',
      testKey: tPubKey,
      count: 1,
      created: Date.now(),
    });
    await fb.set(`users/${studentName}/tests/${sPubKey}`, {
      name: `TalabaSecretPublic_${stamp}`,
      isPublic: true,
      publicScope: 'student',
      questions: [{ text: 'SQ1?', options: [{ text: 'A', isCorrect: true }, { text: 'B', isCorrect: false }] }],
      created_at: Date.now(),
    });
    await fb.set(`public_tests/${studentName}__${sPubKey}`, {
      name: `TalabaSecretPublic_${stamp}`,
      authorName: studentName,
      authorUid: studentName,
      authorRole: 'student',
      publicScope: 'student',
      testKey: sPubKey,
      count: 1,
      created: Date.now(),
    });

    // Student blocked from ALL teacher/midterm surfaces
    expect((await stu.get('/teacher')).status).toBe(404);
    expect((await stu.get('/user/midterm')).status).toBe(403);
    expect((await stu.get('/user/api/teacher/groups')).status).toBe(403);
    expect((await stu.post('/user/api/midterm/create').set('X-CSRF-Token', stuCsrf).send({ title: 'x' })).status).toBe(403);
    expect((await stu.get(`/user/api/midterm/${midId}/results`)).status).toBe(403);
    expect((await stu.post(`/user/api/midterm/${midId}/activate`).set('X-CSRF-Token', stuCsrf).send({})).status).toBe(403);
    expect((await stu.post(`/user/api/midterm/${midId}/close`).set('X-CSRF-Token', stuCsrf).send({})).status).toBe(403);
    expect((await stu.post(`/user/api/midterm/${midId}/delete`).set('X-CSRF-Token', stuCsrf).send({})).status).toBe(403);

    // Student cannot search or practice teacher public test
    const stuSearch = await stu.get(`/user/api/tests/search?q=UstozSecretPublic_${stamp}`);
    expect(stuSearch.status).toBe(200);
    expect(stuSearch.body.results).toEqual([]);
    const stuPractice = await stu.get(`/user/practice?source=user&key=${tPubKey}&owner=${teacherName}`);
    expect(stuPractice.status).toBe(404);
    const stuCastPreflight = await stu
      .post('/api/cast/preflight')
      .set('X-CSRF-Token', stuCsrf)
      .send({ source: { type: 'user', key: tPubKey, owner: teacherName } });
    expect(stuCastPreflight.status).toBe(400);

    // Teacher blocked from ALL student/yakuniy surfaces
    expect((await tch.get('/student')).status).toBe(404);
    expect((await tch.get('/user/yakuniy')).status).toBe(404);
    expect((await tch.get('/user/api/yakuniy/catalog')).status).toBe(403);
    expect((await tch.get(`/user/api/yakuniy/results?type=mock&bankId=eb_stabreg_${stamp}`)).status).toBe(403);
    expect((await tch.post('/user/api/yakuniy/subtest/start').set('X-CSRF-Token', tchCsrf).send({ bankId: `eb_stabreg_${stamp}`, subIndex: 0 })).status).toBe(403);
    expect((await tch.post('/user/api/yakuniy/mock/start').set('X-CSRF-Token', tchCsrf).send({ bankId: `eb_stabreg_${stamp}` })).status).toBe(403);

    // Teacher cannot see student public test in workspace, midterm, search, practice, or cast
    const tchSearch = await tch.get(`/user/api/tests/search?q=TalabaSecretPublic_${stamp}`);
    expect(tchSearch.status).toBe(200);
    expect(tchSearch.body.results).toEqual([]);
    const tchPractice = await tch.get(`/user/practice?source=user&key=${sPubKey}&owner=${studentName}`);
    expect(tchPractice.status).toBe(404);
    const tchCastPreflight = await tch
      .post('/api/cast/preflight')
      .set('X-CSRF-Token', tchCsrf)
      .send({ source: { type: 'user', key: sPubKey, owner: studentName } });
    expect(tchCastPreflight.status).toBe(400);
    const tchTestsTab = await tch.get('/teacher?tab=tests');
    expect(tchTestsTab.status).toBe(200);
    expect(tchTestsTab.text).not.toContain(`TalabaSecretPublic_${stamp}`);
    const tchMidterm = await tch.get('/user/midterm');
    expect(tchMidterm.status).toBe(200);
    expect(tchMidterm.text).not.toContain(`TalabaSecretPublic_${stamp}`);
  });

  it('6) Cast Studio presets, unique participant network IDs, session creation & race-safe handler wiring', async () => {
    const partEjs = fs.readFileSync(path.join(process.cwd(), 'views/cast/participant.ejs'), 'utf8');
    expect(partEjs.match(/id="part-net"/g)?.length).toBe(1);
    expect(partEjs.match(/id="part-net-text"/g)?.length).toBe(1);
    expect(partEjs.match(/id="part-net-banner"/g)?.length).toBe(1);

    const studioJs = fs.readFileSync(path.join(process.cwd(), 'public/js/cast-studio.js'), 'utf8');
    expect(studioJs).toContain("m('playback.advanceMode', 'fully_auto') === 'fully_auto' ? 'strict' : 'soft'");
    expect(studioJs).toContain("frequency: 'never'");

    const castHandlerSrc = fs.readFileSync(path.join(process.cwd(), 'socket/cast-handler.js'), 'utf8');
    expect(castHandlerSrc.match(/cancelAutoPodium\(/g)?.length).toBeGreaterThanOrEqual(9);
    expect(castHandlerSrc).toContain('revision: latestRevision,');

    const stu = await seedAndLogin(studentName, 'student');
    const csrf = (await stu.get('/api/csrf-token')).body.csrfToken;
    const testKey = `cast_reg_${stamp}`;
    await fb.set(`users/${studentName}/tests/${testKey}`, {
      name: `CastRegTest_${stamp}`,
      isPublic: false,
      questions: [
        { text: 'Cast Q1?', options: [{ text: 'A', isCorrect: true }, { text: 'B', isCorrect: false }] },
        { text: 'Cast Q2?', options: [{ text: 'C', isCorrect: false }, { text: 'D', isCorrect: true }] },
      ],
      created_at: Date.now(),
    });

    const preflight = await stu
      .post('/api/cast/preflight')
      .set('X-CSRF-Token', csrf)
      .send({
        source: { type: 'user', key: testKey },
        presetId: 'classic_live',
      });
    expect(preflight.status).toBe(200);
    expect(preflight.body.ok).toBe(true);
    expect(preflight.body.preflightId).toBeTruthy();

    const created = await stu
      .post('/api/cast/sessions')
      .set('X-CSRF-Token', csrf)
      .send({
        preflightId: preflight.body.preflightId,
        source: { type: 'user', key: testKey },
        presetId: 'classic_live',
        overrides: {
          playback: { advanceMode: 'host_controlled' },
          leaderboard: { visibility: 'off_during_learning', finalVisibility: 'off_during_learning', frequency: 'never', showExactScore: false },
        },
      });
    expect(created.status).toBe(200);
    expect(created.body.ok).toBe(true);
    expect(created.body.sessionId).toBeTruthy();
    expect(created.body.directorUrl).toMatch(/^\/cast\/[^/]+\/director/);
    expect(created.body.projectorUrl).toMatch(/^\/cast\/[^/]+\/projector\?t=/);
    expect(created.body.joinUrl).toMatch(/^\/play\?code=/);

    const cfgSnap = await fb.get(`cast_sessions/${created.body.sessionId}/config`);
    expect(cfgSnap.exists()).toBe(true);
    expect(cfgSnap.val().playback?.advanceMode).toBe('host_controlled');
    expect(cfgSnap.val().leaderboard?.frequency).toBe('never');

    const dirPage = await stu.get(created.body.directorUrl);
    expect(dirPage.status).toBe(200);
    const projPage = await stu.get(created.body.projectorUrl);
    expect(projPage.status).toBe(200);
    const partPage = await stu.get(created.body.joinUrl).redirects(3);
    expect(partPage.status).toBe(200);
  });
});
