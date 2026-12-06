/**
 * Oraliq nazorat (midterm) + Guruh dedupe + Talaba ko'chirish integratsion testlari.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import supertest from 'supertest';
import { createApp } from '../../server.js';
import { snapshotDb, restoreDb } from '../helpers/setup.js';
import { fb } from '../../firebase/admin.js';
import { hashPassword, safeKey } from '../../utils/helpers.js';
import { normalizeGroupKey, mergeDuplicateGroups } from '../../src/modules/groups/dedupe.js';
import { studentInitialPassword, provisionStudentAccounts } from '../../src/modules/students/credentials.js';
import { awardDailyCastBonus } from '../../src/modules/students/cast-bonus.js';

let app;
let httpServer;
let ipCounter = 40;
const nextIp = () => `198.51.100.${++ipCounter}`;

function csrfFrom(html) {
  const m = String(html || '').match(/name="_csrf"\s+value="([^"]+)"/)
    || String(html || '').match(/window\.__CSRF_TOKEN\s*=\s*['"]([^'"]+)['"]/);
  return m ? m[1] : '';
}

const CORRECT_BY_TEXT = {
  '2 + 2 = ?': '4',
  '3 + 3 = ?': '6',
  '4 + 4 = ?': '8',
  '5 + 5 = ?': '10',
  '6 + 6 = ?': '12',
};

async function pickDisplayIdx(agent, midId, token, wantCorrect = true) {
  const qr = await agent.get(`/api/midterm/question?id=${midId}&token=${token}`);
  const q = qr.body.question;
  const opts = q.options || [];
  const expected = CORRECT_BY_TEXT[q.text] || opts.find((o) => String(o).startsWith('OptA-'));
  const rightIdx = opts.indexOf(expected);
  if (wantCorrect) return rightIdx;
  return opts.findIndex((_, i) => i !== rightIdx);
}

describe('Midterm (Oraliq nazorat) + Group Dedupe + Student Move fixes', () => {
  beforeAll(async () => {
    await snapshotDb();
    ({ app, httpServer } = await createApp());
    await new Promise((r) => httpServer.listen(0, r));
  });

  afterAll(async () => {
    await new Promise((r) => httpServer.close(r));
    await restoreDb();
  });

  it('normalizeGroupKey merges II-82 / II82 / 82II while keeping 2-2-A distinct from 2-A', () => {
    expect(normalizeGroupKey('II-82')).toBe('82|ii');
    expect(normalizeGroupKey('II82')).toBe('82|ii');
    expect(normalizeGroupKey('82II')).toBe('82|ii');
    expect(normalizeGroupKey('21-A')).not.toBe(normalizeGroupKey('21-B'));
    expect(normalizeGroupKey('2-2-A')).not.toBe(normalizeGroupKey('2-A'));
  });

  it('Midterm full flow: exit=0% + 3rd exit=disqualified, scoreboard without +7 bonus, daily Cast +7 bonus, 1m15s timer, simplified teacher UI', async () => {
    const tName = `mt_teach_${Date.now() % 100000}`;
    const tKey = safeKey(tName);
    await fb.set(`users/${tKey}`, {
      username: tName,
      email: `${tName}@test.uz`,
      email_verified: true,
      password: await hashPassword('TeachPass2026!'),
      created_at: Date.now(),
      role: 'teacher',
      role_version: 1,
    });

    // 5 savollik bank yaratamiz, lekin talabaga faqat 2 ta savol beriladi
    await fb.set(`users/${tKey}/tests/tbank1`, {
      name: 'Algoritmlar 1-qism',
      created_at: Date.now(),
      questions: [
        { text: '2 + 2 = ?', type: 'single_choice', options: ['4', '5'], correct: 0 },
        { text: '3 + 3 = ?', type: 'single_choice', options: ['6', '7'], correct: 0 },
        { text: '4 + 4 = ?', type: 'single_choice', options: ['8', '9'], correct: 0 },
        { text: '5 + 5 = ?', type: 'single_choice', options: ['10', '11'], correct: 0 },
        { text: '6 + 6 = ?', type: 'single_choice', options: ['12', '13'], correct: 0 },
      ],
    });

    const grpId = `grp_mt_${Date.now() % 100000}`;
    await fb.set(`groups/${grpId}`, {
      title: 'KI-21',
      teacherId: tKey,
      studentCount: 3,
      created_at: Date.now(),
    });
    await fb.set('students/stu_ali', {
      ism: 'Ali',
      familiya: 'Valiyev',
      group_id: grpId,
      guruh: 'KI-21',
      created_at: Date.now(),
    });
    await fb.set('students/stu_zero', {
      ism: 'Sardor',
      familiya: 'Karimov',
      group_id: grpId,
      guruh: 'KI-21',
      created_at: Date.now(),
    });
    await fb.set('students/stu_dq', {
      ism: 'Temur',
      familiya: 'Rakhimov',
      group_id: grpId,
      guruh: 'KI-21',
      created_at: Date.now(),
    });

    // Teacher login
    const tAgent = supertest.agent(app);
    const home = await tAgent.get('/').set('x-forwarded-for', nextIp());
    await tAgent.post('/user/login')
      .set('x-forwarded-for', nextIp())
      .type('form')
      .send({ _csrf: csrfFrom(home.text), mode: 'login', username: tName, password: 'TeachPass2026!', lang: 'uz' });

    // Teacher /teacher?tab=tests va /user/tests to'g'ridan-to'g'ri tugmalarini tekshiramiz
    const teacherTestsPage = await tAgent.get('/teacher?tab=tests');
    expect(teacherTestsPage.status).toBe(200);
    expect(teacherTestsPage.text).toContain('Yangi test yaratish');
    expect(teacherTestsPage.text).toContain("Oraliq nazoratga qo'shish");
    expect(teacherTestsPage.text).toContain('Cast qilish');

    const userTestsPage = await tAgent.get('/user/tests');
    expect(userTestsPage.status).toBe(200);
    expect(userTestsPage.text).toContain('Yangi test yaratish');
    expect(userTestsPage.text).toContain("Oraliq nazoratga qo'shish");

    const mtPage = await tAgent.get('/user/midterm');
    expect(mtPage.status).toBe(200);
    expect(mtPage.text).toContain('id="mtq-open-min"');
    expect(mtPage.text).toContain('data-tsec="75"');
    const tCsrf = csrfFrom(mtPage.text);

    // Teacher creates midterm: 2 savol, 75 soniya (1 daq 15s) per savol, 60 daqiqa kirish oynasi
    const createRes = await tAgent.post('/user/api/midterm/create')
      .set('x-csrf-token', tCsrf)
      .send({
        title: '1-oraliq',
        testKey: 'tbank1',
        groupId: grpId,
        questionCount: 2,
        secondsPerQuestion: 75,
        minutesPerQuestion: 1.25,
        openMinutes: 60,
        radiusM: 200,
        lat: 41.311081,
        lng: 69.240562,
      });
    expect(createRes.status).toBe(200);
    expect(createRes.body.ok).toBe(true);
    expect(createRes.body.status).toBe('draft');
    const { id: midtermId, code } = createRes.body;

    // Student 1 tries to join BEFORE activate -> 403 not_active
    const sAgent = supertest.agent(app);
    const joinPage = await sAgent.get(`/midterm?code=${code}`).set('x-forwarded-for', nextIp());
    const sCsrf = csrfFrom(joinPage.text);

    const preJoin = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code, name: 'Ali Valiyev', lat: 41.3111, lng: 69.2406, accuracy: 8 });
    expect(preJoin.status).toBe(403);
    expect(preJoin.body.error).toBe('not_active');

    // Teacher clicks "Faollashtirish" -> opens Cast-style QR Live screen
    const actRes = await tAgent.post(`/user/api/midterm/${midtermId}/activate`)
      .set('x-csrf-token', tCsrf);
    expect(actRes.status).toBe(200);
    expect(actRes.body.ok).toBe(true);
    expect(actRes.body.status).toBe('open');

    const livePage = await tAgent.get(`/user/midterm/${midtermId}/live`);
    expect(livePage.status).toBe(200);
    expect(livePage.text).toContain('data:image/png;base64,');
    expect(livePage.text).toContain(code);
    expect(livePage.text).toContain('1 daq 15s/savol');

    const midSnap = await fb.get(`midterms/${midtermId}`);
    expect(midSnap.val().secondsPerQuestion).toBe(75);
    expect(midSnap.val().closesAt - midSnap.val().opensAt).toBeGreaterThanOrEqual(60 * 60 * 1000);

    // Geofence tashqarisidan rad etiladi
    const outRes = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code, name: 'Ali Valiyev', lat: 41.35, lng: 69.30, accuracy: 10 });
    expect(outRes.status).toBe(403);
    expect(outRes.body.error).toBe('out_of_area');

    // 1-talaba Ali halol topshiradi -> 2/2 = 100%, LEKIN oraliqda +7 bonus QO'SHILMAYDI
    const joinRes = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code, name: 'Ali Valiyev', lat: 41.3111, lng: 69.2406, accuracy: 8 });
    expect(joinRes.status).toBe(200);
    const token = joinRes.body.url.split('/').pop();

    const startRes = await sAgent.post('/api/midterm/start')
      .set('x-csrf-token', sCsrf)
      .send({ id: midtermId, token });
    expect(startRes.status).toBe(200);
    expect(startRes.body.qTotal).toBe(2);
    expect(startRes.body.secondsPerQuestion).toBe(75);

    const attBefore = (await fb.get(`midterm_attempts/${midtermId}/${token}`)).val();
    expect(attBefore.qOrder).toHaveLength(2);
    expect(attBefore.qDeadline - attBefore.qStartedAt).toBe(75000);

    // Qayta /api/midterm/join chaqirilganda qOrder va startedAt SAQLANADI (reset exploit yopilgan!)
    await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code, name: 'Ali Valiyev', lat: 41.3111, lng: 69.2406, accuracy: 8 });
    const attAfterRejoin = (await fb.get(`midterm_attempts/${midtermId}/${token}`)).val();
    expect(attAfterRejoin.qOrder).toEqual(attBefore.qOrder);
    expect(attAfterRejoin.startedAt).toBe(attBefore.startedAt);

    // Exam sahifasi: exit reporting + advance(hasAns)
    const examHtml = await sAgent.get(`/midterm/exam/${midtermId}/${token}`);
    expect(examHtml.status).toBe(200);
    expect(examHtml.text).toContain('reportExit');
    expect(examHtml.text).toContain('advance(hasAns)');

    const a1 = await pickDisplayIdx(sAgent, midtermId, token, true);
    await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midtermId, token, qIndex: 0, answer: a1 });
    const a2 = await pickDisplayIdx(sAgent, midtermId, token, true);
    const adv2 = await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midtermId, token, qIndex: 1, answer: a2 });
    expect(adv2.status).toBe(200);
    expect(adv2.body.done).toBe(true);
    expect(adv2.body.correct).toBe(2);
    expect(adv2.body.total).toBe(2);
    expect(adv2.body.percent).toBe(100);

    // Oraliq nazoratda +7 shohsupa bonusi YO'Q (0 qoladi)
    expect((await fb.get('students/stu_ali')).val().bonus_points || 0).toBe(0);
    const resCheck = await tAgent.get(`/user/api/midterm/${midtermId}/results`);
    expect(resCheck.status).toBe(200);
    expect(resCheck.body.bonus).toEqual([]);
    expect(resCheck.body.scoreboard[0]).toMatchObject({ name: 'Ali Valiyev', correct: 2, total: 2, percent: 100, score10: 10 });

    // 2-talaba Sardor 1 marta chiqib ketadi -> oldingi javobi 0 qilinib, YANGI savollar bilan 1-savoldan qayta boshlanadi (3-emas, halol yakunlasa haqiqiy bali hisoblanadi!)
    const join2 = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code, name: 'Sardor Karimov', lat: 41.3111, lng: 69.2406, accuracy: 8 });
    const tok2 = join2.body.url.split('/').pop();
    await sAgent.post('/api/midterm/start').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2 });
    const sBeforeExit = (await fb.get(`midterm_attempts/${midtermId}/${tok2}`)).val();
    const sRight0 = await pickDisplayIdx(sAgent, midtermId, tok2, true);
    await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2, qIndex: 0, answer: sRight0 });

    const ex1 = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2, clientEventId: 'ev1' });
    expect(ex1.status).toBe(200);
    expect(ex1.body).toMatchObject({ ok: true, done: false, restarted: true, exits: 1, zeroed: false, disqualified: false, qIndex: 0, qTotal: 2 });

    // Bir xil clientEventId qayta yuborilsa ikki marta sanalmaydi
    const exDup = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2, clientEventId: 'ev1' });
    expect(exDup.body.exits).toBe(1);

    const sAfterRestart = (await fb.get(`midterm_attempts/${midtermId}/${tok2}`)).val();
    expect(sAfterRestart.qIndex).toBe(0);
    expect(Object.keys(sAfterRestart.answers || {})).toHaveLength(0);
    expect(sAfterRestart.qOrder).toHaveLength(2);
    // 5 savollik bankdan 2 tasi oldingi urinishda edi -> qolgan 3 tasidan mutlaqo yangi 2 ta savol tanlanadi
    expect(sAfterRestart.qOrder.some((q) => sBeforeExit.qOrder.includes(q))).toBe(false);

    // Qayta boshlangandan keyin Sardor 1/2 to'g'ri ishlaydi -> 50% va 5 / 10 ball hisoblanadi
    const sResRight = await pickDisplayIdx(sAgent, midtermId, tok2, true);
    await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2, qIndex: 0, answer: sResRight });
    const sResWrong = await pickDisplayIdx(sAgent, midtermId, tok2, false);
    const fin2 = await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2, qIndex: 1, answer: sResWrong });
    expect(fin2.body).toMatchObject({ done: true, zeroed: false, disqualified: false, correct: 1, total: 2, percent: 50, score10: 5 });

    // 3-talaba Temur 3 marta chiqib ketadi -> 1- va 2-da restart, 3-martada darhol DISKVALIFIKATSIYA (ishlangan bali yozilmaydi)
    const join3 = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code, name: 'Temur Rakhimov', lat: 41.3111, lng: 69.2406, accuracy: 8 });
    const tok3 = join3.body.url.split('/').pop();
    await sAgent.post('/api/midterm/start').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok3 });
    await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok3, qIndex: 0, answer: 0 });

    const dq1 = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok3, clientEventId: 't1' });
    expect(dq1.body).toMatchObject({ ok: true, restarted: true, exits: 1, zeroed: false, disqualified: false });
    const dq2 = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok3, clientEventId: 't2' });
    expect(dq2.body).toMatchObject({ ok: true, restarted: true, exits: 2, zeroed: false, disqualified: false });
    const dq3 = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok3, clientEventId: 't3' });
    expect(dq3.body).toMatchObject({ ok: true, done: true, submitted: true, exits: 3, zeroed: true, disqualified: true, percent: null, correct: null, score10: null });

    const resAfterAll = await tAgent.get(`/user/api/midterm/${midtermId}/results`);
    const temurRow = resAfterAll.body.attempts.find((a) => a.name === 'Temur Rakhimov');
    const sardorRow = resAfterAll.body.attempts.find((a) => a.name === 'Sardor Karimov');
    expect(temurRow).toMatchObject({ disqualified: true, correct: null, percent: null, score10: null });
    expect(sardorRow).toMatchObject({ disqualified: false, correct: 1, percent: 50, score10: 5 });

    const dqExamHtml = await sAgent.get(`/midterm/exam/${midtermId}/${tok3}`);
    expect(dqExamHtml.status).toBe(200);
    expect(dqExamHtml.text).toContain('Diskvalifikatsiya');
    expect(dqExamHtml.text).not.toContain('/ 10 ball');

    // Kundalik Cast shohsupasi: 1-o'ringa +7, 2-o'ringa +6 (0 ballga berilmaydi)
    const castPod = await awardDailyCastBonus({
      sessionId: `cast_test_${Date.now()}`,
      hostSafeKey: tKey,
      hostUsername: tName,
      ranked: [
        { rank: 1, participantId: 'p1', displayAlias: 'Ali Valiyev', score: 1500 },
        { rank: 2, participantId: 'p2', displayAlias: 'Sardor Karimov', score: 900 },
        { rank: 3, participantId: 'p3', displayAlias: 'Temur Rakhimov', score: 0 },
      ],
    });
    expect(castPod).toHaveLength(2);
    expect(castPod[0].bonusPoints).toBe(7);
    expect(castPod[1].bonusPoints).toBe(6);
    expect((await fb.get('students/stu_ali')).val().bonus_points).toBe(7);
    expect((await fb.get('students/stu_zero')).val().bonus_points).toBe(6);
    expect((await fb.get('students/stu_dq')).val().bonus_points || 0).toBe(0);

    // Takror guruh birlashtirilganda midterm groupId ham yangilanadi
    const dupGrpId = `${grpId}_dup`;
    await fb.set(`groups/${dupGrpId}`, { title: '21KI', created_at: Date.now() + 1000 });
    const dedupeMidId = `mt_dup_${Date.now() % 100000}`;
    await fb.set(`midterms/${dedupeMidId}`, { id: dedupeMidId, groupId: dupGrpId, groupTitle: '21KI', ownerId: tKey, status: 'open' });
    await mergeDuplicateGroups('test');
    expect((await fb.get(`midterms/${dedupeMidId}`)).val().groupId).toBe(grpId);
    await fb.remove(`midterms/${dedupeMidId}`);

    // API rate-limit Regression testi: 65 ta GET polling + 15 ta POST (/user/api/midterm/*/results & /user/api/tests) 429 bermaydi
    const pollStatuses = [];
    for (let i = 0; i < 65; i += 1) {
      const rPoll = await tAgent.get(`/user/api/midterm/${midtermId}/results`);
      pollStatuses.push(rPoll.status);
    }
    expect(pollStatuses.every((s) => s === 200)).toBe(true);

    // Nazorat o'chirilganda kundalik Cast bonusi saqlanadi (midterm bilan o'chmaydi)
    const delRes = await tAgent.post(`/user/api/midterm/${midtermId}/delete`).set('x-csrf-token', tCsrf);
    expect(delRes.status).toBe(200);
    expect((await fb.get('students/stu_ali')).val().bonus_points).toBe(7);
  });

  it('Admin student move updates both guruh title and studentCount on source & target groups', async () => {
    await fb.set('groups/g_src', { title: 'AT-10', studentCount: 1, created_at: Date.now() });
    await fb.set('groups/g_dst', { title: 'AT-20', studentCount: 0, created_at: Date.now() });
    await fb.set('students/stu_move_1', { ism: 'Jasur', familiya: 'Toshmatov', group_id: 'g_src', guruh: 'AT-10', created_at: Date.now() });

    const adm = supertest.agent(app);
    const loginPage = await adm.get('/admin/login').set('x-forwarded-for', nextIp());
    await adm.post('/admin/login')
      .set('x-forwarded-for', nextIp())
      .type('form')
      .send({
        _csrf: csrfFrom(loginPage.text),
        username: process.env.ADMIN_USER,
        password: process.env.ADMIN_PASS,
        lang: 'uz',
      });

    const tokRes = await adm.get('/api/csrf-token');
    const moveRes = await adm.post('/admin/api/students/stu_move_1/move')
      .set('x-csrf-token', tokRes.body.csrfToken)
      .send({ group_id: 'g_dst' });
    expect(moveRes.status).toBe(200);
    expect(moveRes.body.success).toBe(true);

    const movedStu = (await fb.get('students/stu_move_1')).val();
    expect(movedStu.group_id).toBe('g_dst');
    expect(movedStu.guruh).toBe('AT-20');
    expect((await fb.get('groups/g_src')).val().studentCount).toBe(0);
    expect((await fb.get('groups/g_dst')).val().studentCount).toBe(1);
  });

  it('Splits wrongly merged 81-II / 82-II / 83-II / 84-II students out of single 82-II group automatically and fixes /api/groups/bulk', async () => {
    // Oldingi xato holatni modellashtiramiz: faqat 82-II guruhi yaratilgan,
    // lekin 81-II, 82-II, 83-II, 84-II talabalarining barchasi group_id=g_82_only ga tushib qolgan!
    await fb.set('groups/g_82_only', {
      title: '82-II',
      kurs: '1',
      yonalish: 'Kompyuter muhandisligi',
      teacherId: 'zack_d',
      studentCount: 5,
      created_at: Date.now(),
    });
    const wrongRows = [
      ['s_82_a', 'Ali', 'Valiyev', '82-II'],
      ['s_82_b', 'Sardor', 'Yusupov', '82-II'],
      ['s_81_a', 'Anvar', 'Rustamov', '81-II'],
      ['s_83_a', 'Bobur', 'Akbarov', '83-II'],
      ['s_84_a', 'Yulduz', 'Abdurahmonova', '84-II'],
    ];
    for (const [id, ism, familiya, guruh] of wrongRows) {
      await fb.set(`students/${id}`, {
        ism,
        familiya,
        kurs: '1',
        yonalish: 'Kompyuter muhandisligi',
        guruh,
        group_id: 'g_82_only',
        created_at: Date.now(),
      });
    }

    const r = await mergeDuplicateGroups('admin');
    expect(r.created).toBeGreaterThanOrEqual(3);
    expect(r.reassigned).toBe(3);

    const groupsAfter = (await fb.get('groups')).val() || {};
    const byTitle = Object.fromEntries(Object.entries(groupsAfter).map(([id, g]) => [g.title, { id, ...g }]));
    expect(byTitle['81-II']).toBeTruthy();
    expect(byTitle['82-II']).toBeTruthy();
    expect(byTitle['83-II']).toBeTruthy();
    expect(byTitle['84-II']).toBeTruthy();
    expect(byTitle['82-II'].studentCount).toBe(2);
    expect(byTitle['81-II'].studentCount).toBe(1);
    expect(byTitle['83-II'].studentCount).toBe(1);
    expect(byTitle['84-II'].studentCount).toBe(1);
    // O'qituvchi (zack_d) ham meros bo'lib saqlanadi
    expect(byTitle['81-II'].teacherId).toBe('zack_d');
    expect(byTitle['84-II'].teacherId).toBe('zack_d');
    expect((await fb.get('students/s_84_a')).val().group_id).toBe(byTitle['84-II'].id);
    expect((await fb.get('students/s_83_a')).val().group_id).toBe(byTitle['83-II'].id);
    expect((await fb.get('students/s_81_a')).val().group_id).toBe(byTitle['81-II'].id);

    // /admin/api/groups/bulk ham endi har qatordagi guruhni alohida guruhga ajratadi
    const adm = supertest.agent(app);
    const loginPage = await adm.get('/admin/login').set('x-forwarded-for', nextIp());
    await adm.post('/admin/login')
      .set('x-forwarded-for', nextIp())
      .type('form')
      .send({
        _csrf: csrfFrom(loginPage.text),
        username: process.env.ADMIN_USER,
        password: process.env.ADMIN_PASS,
        lang: 'uz',
      });
    const tok = (await adm.get('/api/csrf-token')).body.csrfToken;
    const bulkRes = await adm.post('/admin/api/groups/bulk')
      .set('x-csrf-token', tok)
      .send({
        students: [
          { ism: 'Kamola', familiya: 'Nazarova', kurs: '2', yonalish: 'DI', guruh: '91-A' },
          { ism: 'Doston', familiya: 'Ergashev', kurs: '2', yonalish: 'DI', guruh: '92-A' },
        ],
      });
    expect(bulkRes.status).toBe(200);
    const groupsFinal = (await fb.get('groups')).val() || {};
    const titlesFinal = Object.values(groupsFinal).map((g) => g.title);
    expect(titlesFinal).toContain('91-A');
    expect(titlesFinal).toContain('92-A');
  });

  it('Auto-generates student logins by order & Uzbek alphabet x8 passwords (1->aaaaaaaa, 2->bbbbbbbb, 3->dddddddd) and completes email+password on first login', async () => {
    expect(studentInitialPassword(1)).toBe('aaaaaaaa');
    expect(studentInitialPassword(2)).toBe('bbbbbbbb');
    expect(studentInitialPassword(3)).toBe('dddddddd'); // o'zbek alifbosi: a, b, d -> d*8

    const gId = 'grp_uzb_77';
    await fb.set(`groups/${gId}`, { title: '77-II', kurs: '1', yonalish: 'KI', created_at: Date.now() });
    await fb.set('students/uzb_1', { ism: 'Aziz', familiya: 'Aliyev', group_id: gId, guruh: '77-II', sort_order: 0, created_at: 1000 });
    await fb.set('students/uzb_2', { ism: 'Bekzod', familiya: 'Boboqulov', group_id: gId, guruh: '77-II', sort_order: 1, created_at: 1000 });
    await fb.set('students/uzb_3', { ism: 'Davron', familiya: 'Daminov', group_id: gId, guruh: '77-II', sort_order: 2, created_at: 1000 });

    await provisionStudentAccounts({ actor: 'test' });

    const s1 = (await fb.get('students/uzb_1')).val();
    const s2 = (await fb.get('students/uzb_2')).val();
    const s3 = (await fb.get('students/uzb_3')).val();
    expect(s1.login).toBe('s77ii_01');
    expect(s1.initial_password).toBe('aaaaaaaa');
    expect(s2.login).toBe('s77ii_02');
    expect(s2.initial_password).toBe('bbbbbbbb');
    expect(s3.login).toBe('s77ii_03');
    expect(s3.initial_password).toBe('dddddddd');

    // 3-talaba login + dddddddd bilan kiradi -> /user/complete-account sahifasiga yo'naladi
    const stuAgent = supertest.agent(app);
    const home = await stuAgent.get('/').set('x-forwarded-for', nextIp());
    const loginRes = await stuAgent.post('/user/login')
      .set('x-forwarded-for', nextIp())
      .type('form')
      .send({
        _csrf: csrfFrom(home.text),
        mode: 'login',
        username: 's77ii_03',
        password: 'dddddddd',
        lang: 'uz',
      });
    expect(loginRes.status).toBe(302);
    expect(loginRes.headers.location).toBe('/user/complete-account');

    // /user/panel ham email+parol kiritilmaguncha /user/complete-account ga yo'naltiradi
    const blockedPanel = await stuAgent.get('/user/panel');
    expect(blockedPanel.status).toBe(302);
    expect(blockedPanel.headers.location).toBe('/user/complete-account');

    const compPage = await stuAgent.get('/user/complete-account');
    expect(compPage.status).toBe(200);
    expect(compPage.text).toContain('Davron Daminov');
    const compCsrf = csrfFrom(compPage.text);

    // Shaxsiy email va yangi parolni saqlaydi
    const saveRes = await stuAgent.post('/user/api/complete-account')
      .set('x-csrf-token', compCsrf)
      .send({
        email: 'davron.77ii@test.uz',
        newPassword: 'MyNewPass2026',
        confirmPassword: 'MyNewPass2026',
      });
    expect(saveRes.status).toBe(200);
    expect(saveRes.body.ok).toBe(true);
    expect(saveRes.body.redirect).toBe('/user/panel');

    const s3After = (await fb.get('students/uzb_3')).val();
    expect(s3After.credentials_claimed).toBe(true);
    expect(s3After.initial_password).toBe('');
    expect(s3After.email).toBe('davron.77ii@test.uz');

    // Endi panel to'g'ridan-to'g'ri ochiladi
    const panelOk = await stuAgent.get('/user/panel');
    expect(panelOk.status).toBe(200);
  });

  it('Multi-group (Potok) midterm, 1 para (80 min), homonym disambiguation, balanced zero-overlap bank & block mini-breaks', async () => {
    const uniq = Date.now() % 100000;
    const tName = `potok_teach_${uniq}`;
    const tKey = safeKey(tName);
    await fb.set(`users/${tKey}`, {
      username: tName,
      email: `${tName}@test.uz`,
      email_verified: true,
      password: await hashPassword('TeachPass2026!'),
      created_at: Date.now(),
      role: 'teacher',
      role_version: 1,
    });

    // 8 savollik bank (A-D tartib saqlanishi kerak: aralashtirishsiz!)
    const bank8 = Array.from({ length: 8 }, (_, idx) => ({
      text: `Savol #${idx + 1}`,
      type: 'single_choice',
      options: [`OptA-${idx + 1}`, `OptB-${idx + 1}`, `OptC-${idx + 1}`, `OptD-${idx + 1}`],
      correct: 0,
    }));
    await fb.set(`users/${tKey}/tests/tpotok`, {
      name: 'Potok Bank 8',
      created_at: Date.now(),
      questions: bank8,
    });

    const g81 = `g95_${uniq}`;
    const g82 = `g96_${uniq}`;
    await fb.set(`groups/${g81}`, { title: '95-KI', teacherId: tKey, studentCount: 2, created_at: Date.now() });
    await fb.set(`groups/${g82}`, { title: '96-KI', teacherId: tKey, studentCount: 2, created_at: Date.now() });
    await fb.set(`students/st_malika_${uniq}`, { ism: 'Malika', familiya: 'Usmonova', group_id: g82, guruh: '96-KI', created_at: Date.now() });
    await fb.set(`students/st_jasur1_${uniq}`, { ism: 'Jasur', familiya: 'Karimov', group_id: g81, guruh: '95-KI', created_at: Date.now() });
    await fb.set(`students/st_jasur2_${uniq}`, { ism: 'Jasur', familiya: 'Karimov', group_id: g82, guruh: '96-KI', created_at: Date.now() });
    await fb.set(`students/st_nodira_${uniq}`, { ism: 'Nodira', familiya: 'Salimova', group_id: g81, guruh: '95-KI', created_at: Date.now() });

    // Teacher login & create multi-group 80-min (1 para) midterm with 4 questions per student (zero overlap across 2 students!)
    const tAgent = supertest.agent(app);
    const home = await tAgent.get('/').set('x-forwarded-for', nextIp());
    await tAgent.post('/user/login')
      .set('x-forwarded-for', nextIp())
      .type('form')
      .send({ _csrf: csrfFrom(home.text), mode: 'login', username: tName, password: 'TeachPass2026!', lang: 'uz' });

    const mtPage = await tAgent.get('/user/midterm');
    expect(mtPage.status).toBe(200);
    expect(mtPage.text).toContain('mtq-preset-para');
    expect(mtPage.text).toContain('mtq-break-every');
    expect(mtPage.text).toContain('mtq-groups-toggle-all');
    const tCsrf = csrfFrom(mtPage.text);

    const createPotok = await tAgent.post('/user/api/midterm/create')
      .set('x-csrf-token', tCsrf)
      .send({
        title: 'Potok 81+82 Oraliq',
        testKey: 'tpotok',
        groupId: g81,
        groupIds: [g81, g82],
        questionCount: 4,
        secondsPerQuestion: 60,
        openMinutes: 80,
        radiusM: 200,
        lat: 41.311081,
        lng: 69.240562,
        activateNow: true,
      });
    expect(createPotok.status).toBe(200);
    const { id: pMidId, code: pCode } = createPotok.body;
    const pMidDoc = (await fb.get(`midterms/${pMidId}`)).val();
    expect(pMidDoc.durationMin).toBe(80);
    expect(pMidDoc.groupIds).toEqual([g81, g82]);
    expect(pMidDoc.groupTitle).toBe('95-KI, 96-KI');

    // Join Malika (82-II, unique name) -> 200 ok
    const sAgent = supertest.agent(app);
    const joinHtml = await sAgent.get(`/midterm?code=${pCode}`).set('x-forwarded-for', nextIp());
    expect(joinHtml.text).toContain('mt-group-field');
    expect(joinHtml.text).not.toContain('#3b82f6');
    const sCsrf = csrfFrom(joinHtml.text);

    const jMalika = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code: pCode, name: 'Malika Usmonova', lat: 41.3111, lng: 69.2406, accuracy: 8 });
    expect(jMalika.status).toBe(200);
    const tokMalika = jMalika.body.url.split('/').pop();

    // Join homonym Jasur Karimov without groupId -> 409 ambiguous_group with [81-II, 82-II]
    const jAmbig = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code: pCode, name: 'Jasur Karimov', lat: 41.3111, lng: 69.2406, accuracy: 8 });
    expect(jAmbig.status).toBe(409);
    expect(jAmbig.body.error).toBe('ambiguous_group');
    expect(jAmbig.body.groups).toHaveLength(2);

    // Re-submit Jasur Karimov with groupId = g81 -> 200 ok
    const jJasur81 = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code: pCode, name: 'Jasur Karimov', groupId: g81, lat: 41.3111, lng: 69.2406, accuracy: 8 });
    expect(jJasur81.status).toBe(200);
    const tokJasur = jJasur81.body.url.split('/').pop();

    // Balanced least-used question allocation across Malika (4 Qs) and Jasur (4 Qs) -> ZERO overlap + authored A-D options!
    await sAgent.post('/api/midterm/start').set('x-csrf-token', sCsrf).send({ id: pMidId, token: tokMalika });
    await sAgent.post('/api/midterm/start').set('x-csrf-token', sCsrf).send({ id: pMidId, token: tokJasur });
    const qOrder1 = (await fb.get(`midterm_attempts/${pMidId}/${tokMalika}`)).val().qOrder;
    const qOrder2 = (await fb.get(`midterm_attempts/${pMidId}/${tokJasur}`)).val().qOrder;
    expect(qOrder1).toHaveLength(4);
    expect(qOrder2).toHaveLength(4);
    expect(qOrder1.filter((x) => qOrder2.includes(x))).toHaveLength(0);
    expect(new Set([...qOrder1, ...qOrder2]).size).toBe(8);

    const qRes1 = await sAgent.get(`/api/midterm/question?id=${pMidId}&token=${tokJasur}`);
    expect(qRes1.status).toBe(200);
    const idxShown = qOrder2[0];
    expect([...qRes1.body.question.options].sort()).toEqual([
      `OptA-${idxShown + 1}`,
      `OptB-${idxShown + 1}`,
      `OptC-${idxShown + 1}`,
      `OptD-${idxShown + 1}`,
    ].sort());

    // Check /results returns groups metadata and accurate groupId/groupTitle on each attempt
    const resPotok = await tAgent.get(`/user/api/midterm/${pMidId}/results`);
    expect(resPotok.status).toBe(200);
    expect(resPotok.body.groups).toHaveLength(2);
    const malikaRow = resPotok.body.attempts.find((a) => a.name === 'Malika Usmonova');
    const jasurRow = resPotok.body.attempts.find((a) => a.name === 'Jasur Karimov');
    expect(malikaRow.groupId).toBe(g82);
    expect(malikaRow.groupTitle).toBe('96-KI');
    expect(jasurRow.groupId).toBe(g81);
    expect(jasurRow.groupTitle).toBe('95-KI');

    // Mini-break flow: 6 questions, breakEvery: 5, breakSeconds: 120
    const createBreak = await tAgent.post('/user/api/midterm/create')
      .set('x-csrf-token', tCsrf)
      .send({
        title: 'Mini-tanaffus Nazorat',
        testKey: 'tpotok',
        groupIds: [g81],
        questionCount: 6,
        secondsPerQuestion: 60,
        breakEvery: 5,
        breakSeconds: 120,
        openMinutes: 80,
        radiusM: 200,
        lat: 41.311081,
        lng: 69.240562,
        activateNow: true,
      });
    expect(createBreak.status).toBe(200);
    const { id: bMidId, code: bCode } = createBreak.body;
    const jNodira = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code: bCode, name: 'Nodira Salimova', lat: 41.3111, lng: 69.2406, accuracy: 8 });
    expect(jNodira.status).toBe(200);
    const tokNodira = jNodira.body.url.split('/').pop();
    await sAgent.post('/api/midterm/start').set('x-csrf-token', sCsrf).send({ id: bMidId, token: tokNodira });

    // Answer Q1..Q5 (qIndex 0..4) -> after 5th question enters mini-break before Q6
    for (let qi = 0; qi < 4; qi += 1) {
      const aOk = await pickDisplayIdx(sAgent, bMidId, tokNodira, true);
      const aStep = await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: bMidId, token: tokNodira, qIndex: qi, answer: aOk });
      expect(aStep.body.onBreak).toBe(false);
    }
    const aBreakOk = await pickDisplayIdx(sAgent, bMidId, tokNodira, true);
    const enterBreak = await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: bMidId, token: tokNodira, qIndex: 4, answer: aBreakOk });
    expect(enterBreak.status).toBe(200);
    expect(enterBreak.body.onBreak).toBe(true);
    expect(enterBreak.body.question).toBeNull();
    expect(enterBreak.body.qIndex).toBe(5);

    // GET /api/midterm/question during break must NOT leak Q6
    const qDuringBreak = await sAgent.get(`/api/midterm/question?id=${bMidId}&token=${tokNodira}`);
    expect(qDuringBreak.body.onBreak).toBe(true);
    expect(qDuringBreak.body.question).toBeNull();

    // Exiting browser during break restarts the exam from Q1 with fresh questions!
    const exitBreak = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: bMidId, token: tokNodira, clientEventId: 'brk_ev_1' });
    expect(exitBreak.body.restarted).toBe(true);
    expect(exitBreak.body.zeroed).toBe(false);
    expect(exitBreak.body.exits).toBe(1);
    expect(exitBreak.body.qIndex).toBe(0);

    // After restart, question endpoint immediately shows freshly restarted Q1 (not break!)
    const qAfterBreakExit = await sAgent.get(`/api/midterm/question?id=${bMidId}&token=${tokNodira}`);
    expect(qAfterBreakExit.status).toBe(200);
    expect(qAfterBreakExit.body.onBreak).toBe(false);
    expect(qAfterBreakExit.body.qIndex).toBe(0);
    expect(qAfterBreakExit.body.question.text).toBeTruthy();

    // Completing all 6 questions after 1st exit gives real score (not forced 0%)
    for (let qi = 0; qi < 4; qi += 1) {
      const rOk = await pickDisplayIdx(sAgent, bMidId, tokNodira, true);
      await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: bMidId, token: tokNodira, qIndex: qi, answer: rOk });
    }
    const rOk4 = await pickDisplayIdx(sAgent, bMidId, tokNodira, true);
    const enterBreakAgain = await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: bMidId, token: tokNodira, qIndex: 4, answer: rOk4 });
    expect(enterBreakAgain.body.onBreak).toBe(true);
    const resume = await sAgent.post('/api/midterm/resume-break').set('x-csrf-token', sCsrf).send({ id: bMidId, token: tokNodira });
    expect(resume.status).toBe(200);
    expect(resume.body.qIndex).toBe(5);

    const rOk5 = await pickDisplayIdx(sAgent, bMidId, tokNodira, true);
    const finishBreakMid = await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: bMidId, token: tokNodira, qIndex: 5, answer: rOk5 });
    expect(finishBreakMid.body.done).toBe(true);
    expect(finishBreakMid.body.zeroed).toBe(false);
    expect(finishBreakMid.body.percent).toBe(100);
    expect(finishBreakMid.body.score10).toBe(10);
  });

  it('Strict teacher isolation + 10-point column + single-viewport live/cast layout', async () => {
    const uniq = Date.now() % 100000;
    const taName = `iso_ta_${uniq}`;
    const tbName = `iso_tb_${uniq}`;
    const taKey = safeKey(taName);
    const tbKey = safeKey(tbName);
    const pwd = await hashPassword('TeachIso2026!');

    await fb.set(`users/${taKey}`, { username: taName, email: `${taName}@test.uz`, email_verified: true, password: pwd, created_at: Date.now(), role: 'teacher', role_version: 1 });
    await fb.set(`users/${tbKey}`, { username: tbName, email: `${tbName}@test.uz`, email_verified: true, password: pwd, created_at: Date.now(), role: 'teacher', role_version: 1 });
    await fb.set(`users/${taKey}/tests/t_iso`, {
      name: 'Iso Test',
      created_at: Date.now(),
      questions: [{ text: '1+1?', type: 'single_choice', options: ['2', '3'], correct: 0 }],
    });

    const gIso = `g_iso_${uniq}`;
    await fb.set(`groups/${gIso}`, { title: '88-ISO', teacherId: taKey, studentCount: 1, created_at: Date.now() });
    await fb.set(`students/stu_iso_${uniq}`, { ism: 'Olim', familiya: 'Rustamov', group_id: gIso, guruh: '88-ISO', created_at: Date.now() });

    // Teacher A awards daily Cast +7 bonus to Olim
    await awardDailyCastBonus({
      sessionId: `cast_iso_${uniq}`,
      hostSafeKey: taKey,
      hostUsername: taName,
      ranked: [{ rank: 1, participantId: 'p_iso', displayAlias: 'Olim Rustamov', score: 1200 }],
    });

    const taAgent = supertest.agent(app);
    const hA = await taAgent.get('/').set('x-forwarded-for', nextIp());
    await taAgent.post('/user/login').set('x-forwarded-for', nextIp()).type('form').send({ _csrf: csrfFrom(hA.text), mode: 'login', username: taName, password: 'TeachIso2026!', lang: 'uz' });

    const tbAgent = supertest.agent(app);
    const hB = await tbAgent.get('/').set('x-forwarded-for', nextIp());
    await tbAgent.post('/user/login').set('x-forwarded-for', nextIp()).type('form').send({ _csrf: csrfFrom(hB.text), mode: 'login', username: tbName, password: 'TeachIso2026!', lang: 'uz' });

    // Teacher A sees +7 bonus & creates midterm
    const taPage = await taAgent.get('/teacher?tab=students');
    expect(taPage.status).toBe(200);
    expect(taPage.text).toContain('+7 ball');

    const mtResA = await taAgent.get('/user/midterm');
    expect(mtResA.text).toContain('Ball (10)');
    const cA = await taAgent.post('/user/api/midterm/create')
      .set('x-csrf-token', csrfFrom(mtResA.text))
      .send({ title: 'Iso Nazorat', testKey: 't_iso', groupId: gIso, questionCount: 1, secondsPerQuestion: 60, openMinutes: 60, radiusM: 200, lat: 41.311, lng: 69.24 });
    expect(cA.status).toBe(200);
    const isoMidId = cA.body.id;

    // Live screen uses single-viewport 100dvh lock (no landing scroll)
    const liveHtml = await taAgent.get(`/user/midterm/${isoMidId}/live`);
    expect(liveHtml.status).toBe(200);
    expect(liveHtml.text).toContain('height:100dvh;overflow:hidden');

    // Teacher B cannot access Teacher A's group students or midterm results or see Teacher A's midterm
    const tbStuDenied = await tbAgent.get(`/user/api/teacher/groups/${gIso}/students`);
    expect(tbStuDenied.status).toBe(403);
    const tbMidDenied = await tbAgent.get(`/user/api/midterm/${isoMidId}/results`);
    expect(tbMidDenied.status).toBe(403);
    const tbMidList = await tbAgent.get('/user/midterm');
    expect(tbMidList.text).not.toContain('Iso Nazorat');

    // Even if group 88-ISO is assigned to Teacher B, Teacher B MUST NOT see Teacher A's +7 Cast bonus!
    await fb.update(`groups/${gIso}`, { teacherId: tbKey });
    const tbPageAfter = await tbAgent.get('/teacher?tab=students');
    expect(tbPageAfter.status).toBe(200);
    expect(tbPageAfter.text).toContain('Rustamov Olim');
    expect(tbPageAfter.text).not.toContain('+7 ball');

    const tbStuApi = await tbAgent.get(`/user/api/teacher/groups/${gIso}/students`);
    expect(tbStuApi.status).toBe(200);
    expect(tbStuApi.body.students[0].bonus_points).toBe(0);
  });

  it('Shuffles A-D options differently across students and moves correct answer with the shuffled option', async () => {
    const uniq = Date.now() % 100000;
    const tName = `opt_teach_${uniq}`;
    const tKey = safeKey(tName);
    await fb.set(`users/${tKey}`, {
      username: tName,
      email: `${tName}@test.uz`,
      email_verified: true,
      password: await hashPassword('TeachOpt2026!'),
      created_at: Date.now(),
      role: 'teacher',
      role_version: 1,
    });
    await fb.set(`users/${tKey}/tests/t_opt`, {
      name: 'Option Shuffle Test',
      created_at: Date.now(),
      questions: [
        {
          text: 'O\'zbekiston poytaxti qaysi shahar?',
          type: 'single_choice',
          options: ['Toshkent_OK', 'Samarqand_X', 'Buxoro_X', 'Xiva_X'],
          correct: 0,
        },
      ],
    });
    const gOpt = `g_opt_${uniq}`;
    await fb.set(`groups/${gOpt}`, { title: '73-OPT', teacherId: tKey, studentCount: 3, created_at: Date.now() });
    await fb.set(`students/opt_s1_${uniq}`, { ism: 'Aziza', familiya: 'Karimova', group_id: gOpt, guruh: '73-OPT', created_at: Date.now() });
    await fb.set(`students/opt_s2_${uniq}`, { ism: 'Bekzod', familiya: 'Tursunov', group_id: gOpt, guruh: '73-OPT', created_at: Date.now() });
    await fb.set(`students/opt_s3_${uniq}`, { ism: 'Dilnoza', familiya: 'Nazarova', group_id: gOpt, guruh: '73-OPT', created_at: Date.now() });

    const tAgent = supertest.agent(app);
    const home = await tAgent.get('/').set('x-forwarded-for', nextIp());
    await tAgent.post('/user/login').set('x-forwarded-for', nextIp()).type('form').send({ _csrf: csrfFrom(home.text), mode: 'login', username: tName, password: 'TeachOpt2026!', lang: 'uz' });
    const mtPage = await tAgent.get('/user/midterm');
    const cRes = await tAgent.post('/user/api/midterm/create')
      .set('x-csrf-token', csrfFrom(mtPage.text))
      .send({
        title: 'Option Shuffle Exam',
        testKey: 't_opt',
        groupId: gOpt,
        questionCount: 1,
        secondsPerQuestion: 60,
        openMinutes: 60,
        radiusM: 200,
        lat: 41.311,
        lng: 69.24,
        activateNow: true,
      });
    expect(cRes.status).toBe(200);
    const { id: midId, code } = cRes.body;

    const sAgent = supertest.agent(app);
    const joinHtml = await sAgent.get(`/midterm?code=${code}`).set('x-forwarded-for', nextIp());
    const sCsrf = csrfFrom(joinHtml.text);

    const students = ['Aziza Karimova', 'Bekzod Tursunov', 'Dilnoza Nazarova'];
    const started = [];
    for (const fullName of students) {
      const jr = await sAgent.post('/api/midterm/join')
        .set('x-forwarded-for', nextIp())
        .set('x-csrf-token', sCsrf)
        .send({ code, name: fullName, lat: 41.311, lng: 69.24, accuracy: 8 });
      expect(jr.status).toBe(200);
      const tok = jr.body.url.split('/').pop();
      await sAgent.post('/api/midterm/start').set('x-csrf-token', sCsrf).send({ id: midId, token: tok });
      const qr = await sAgent.get(`/api/midterm/question?id=${midId}&token=${tok}`);
      started.push({ name: fullName, tok, options: qr.body.question.options });
    }

    // Har xil talabalarda A-D variantlar tartibi har xil bo'lishi kerak
    expect(started[0].options).not.toEqual(started[1].options);
    expect(started[1].options).not.toEqual(started[2].options);

    // To'g'ri javob 0-o'rindan ko'chgan ikkita talabani topamiz
    const moved = started.filter((s) => s.options.indexOf('Toshkent_OK') > 0);
    expect(moved.length).toBeGreaterThanOrEqual(2);

    // 1) Ko'chgan pozitsiyani (pos > 0) autosave + reload + advance qilganda 100% (10/10) oladi!
    const sWin = moved[0];
    const winPos = sWin.options.indexOf('Toshkent_OK');
    expect(winPos).toBeGreaterThan(0);

    await sAgent.post('/api/midterm/answer').set('x-csrf-token', sCsrf).send({ id: midId, token: sWin.tok, qIndex: 0, answer: winPos });
    const examPage = await sAgent.get(`/midterm/exam/${midId}/${sWin.tok}`);
    expect(examPage.status).toBe(200);
    const mtMatch = examPage.text.match(/window\.__MT\s*=\s*(\{.*?\});/);
    expect(mtMatch).toBeTruthy();
    const bootMt = JSON.parse(mtMatch[1]);
    expect(bootMt.savedAnswer).toBe(winPos);

    const winFin = await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midId, token: sWin.tok, qIndex: 0, answer: winPos });
    expect(winFin.body).toMatchObject({ done: true, correct: 1, total: 1, percent: 100, score10: 10 });

    // 2) Eski 1-o'rinni (answer: 0) belgilasa, u yerda xato javob turgani uchun 0% (0/10) bo'ladi!
    const sLose = moved[1];
    expect(sLose.options[0]).not.toBe('Toshkent_OK');
    const loseFin = await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midId, token: sLose.tok, qIndex: 0, answer: 0 });
    expect(loseFin.body).toMatchObject({ done: true, correct: 0, total: 1, percent: 0, score10: 0 });
  });
});
