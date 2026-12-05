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

    await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midtermId, token, qIndex: 0, answer: 0 });
    const adv2 = await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midtermId, token, qIndex: 1, answer: 0 });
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
    expect(resCheck.body.scoreboard[0]).toMatchObject({ name: 'Ali Valiyev', correct: 2, total: 2, percent: 100 });

    // 2-talaba Sardor 1 marta chiqib ketadi (zeroed: true) -> to'g'ri javob bersa ham 0%
    const join2 = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code, name: 'Sardor Karimov', lat: 41.3111, lng: 69.2406, accuracy: 8 });
    const tok2 = join2.body.url.split('/').pop();
    await sAgent.post('/api/midterm/start').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2 });

    const ex1 = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2, clientEventId: 'ev1' });
    expect(ex1.status).toBe(200);
    expect(ex1.body.exits).toBe(1);
    expect(ex1.body.zeroed).toBe(true);
    expect(ex1.body.disqualified).toBe(false);

    // Bir xil clientEventId qayta yuborilsa ikki marta sanalmaydi
    const exDup = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2, clientEventId: 'ev1' });
    expect(exDup.body.exits).toBe(1);

    await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2, qIndex: 0, answer: 0 });
    const fin2 = await sAgent.post('/api/midterm/advance').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok2, qIndex: 1, answer: 0 });
    expect(fin2.body.zeroed).toBe(true);
    expect(fin2.body.percent).toBe(0);

    // 3-talaba Temur 3 marta chiqib ketadi -> 2 ogohlantirish + 3-martada DISKVALIFIKATSIYA
    const join3 = await sAgent.post('/api/midterm/join')
      .set('x-forwarded-for', nextIp())
      .set('x-csrf-token', sCsrf)
      .send({ code, name: 'Temur Rakhimov', lat: 41.3111, lng: 69.2406, accuracy: 8 });
    const tok3 = join3.body.url.split('/').pop();
    await sAgent.post('/api/midterm/start').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok3 });

    const dq1 = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok3, clientEventId: 't1' });
    expect(dq1.body).toMatchObject({ ok: true, exits: 1, zeroed: true, disqualified: false });
    const dq2 = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok3, clientEventId: 't2' });
    expect(dq2.body).toMatchObject({ ok: true, exits: 2, zeroed: true, disqualified: false });
    const dq3 = await sAgent.post('/api/midterm/exit').set('x-csrf-token', sCsrf).send({ id: midtermId, token: tok3, clientEventId: 't3' });
    expect(dq3.body).toMatchObject({ ok: true, done: true, submitted: true, exits: 3, zeroed: true, disqualified: true, percent: 0 });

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
});
