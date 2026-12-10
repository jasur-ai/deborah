/**
 * Integration Tests — Competitive Cast Scoring, Round Feedback,
 * Persistent Shoxsupa (Podium), Full Results Matrix, & "O'yinlar" 3-Stage Retention.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import supertest from 'supertest';
import { io } from 'socket.io-client';
import { createApp } from '../../server.js';
import { snapshotDb, restoreDb } from '../helpers/setup.js';
import { fb } from '../../firebase/admin.js';
import { hashPassword } from '../../utils/helpers.js';
import {
  DAY_MS,
  HISTORY_ROOT,
  resetGameHistorySweepThrottle,
  sweepCastGameHistory,
  listUserCastGames,
  getCastGameDetail,
} from '../../services/cast/game-history.js';
import { resolvePreset } from '../../services/cast/presets.js';
import { CAST_PRESETS } from '../../utils/cast-constants.js';

let app;
let httpServer;
let baseUrl;
let ipSeq = 40;

function nextIp() {
  ipSeq += 1;
  return `198.51.200.${ipSeq}`;
}

function csrfFrom(html) {
  const m = String(html || '').match(/(?:name="_csrf"|id="csrf-token")\s+value="([^"]+)"/)
    || String(html || '').match(/window\.__CSRF_TOKEN = '([^']+)'/);
  return m ? m[1] : '';
}

async function seedAndLoginUser(username, role) {
  const key = username.toLowerCase();
  const pass = 'CastGamePass123!Strong';
  const existing = await fb.get(`users/${key}`);
  if (!existing.exists()) {
    const hashed = await hashPassword(pass);
    await fb.set(`users/${key}`, {
      username: key,
      safeKey: key,
      displayName: role === 'teacher' ? 'Ustoz Ali' : 'Talaba Vali',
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
  await fb.set(`users/${key}/tests/demo_cast_q`, {
    name: `Cast Demo ${key}`,
    questions: [
      {
        text: '2 + 2 nechiga teng?',
        options: ['3', '4', '5', '6'],
        correct: 1,
        explanation: '2 + 2 = 4',
      },
      {
        text: 'O‘zbekiston poytaxti qaysi shahar?',
        options: ['Samarqand', 'Toshkent', 'Buxoro', 'Xiva'],
        correct: 1,
        explanation: 'Poytaxt — Toshkent',
      },
    ],
    created_at: Date.now(),
    updated_at: Date.now(),
  });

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
  const setCookies = res.headers['set-cookie'] || [];
  const cookieHeader = setCookies.map((c) => c.split(';')[0]).join('; ');
  return { agent, csrf: tok.body.csrfToken, cookieHeader, safeKey: key };
}

async function connectSocket(cookieHeader = '') {
  const sock = io(baseUrl, {
    transports: ['websocket'],
    forceNew: true,
    ...(cookieHeader ? { extraHeaders: { Cookie: cookieHeader } } : {}),
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Socket connect timeout')), 8000);
    sock.on('connect', () => { clearTimeout(t); resolve(); });
    sock.on('connect_error', (e) => { clearTimeout(t); reject(e); });
  });
  return sock;
}

function cmdEmit(sock, sessionId, type, payload = {}, expectedRevision) {
  return new Promise((resolve) => {
    sock.emit('cast:command', {
      commandId: `c_${Math.random().toString(36).slice(2, 10)}`,
      sessionId,
      expectedRevision,
      type,
      payload,
      sentAtClient: Date.now(),
    }, (ack) => resolve(ack));
  });
}

function waitForEvent(sock, eventName, predicate = () => true, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.off(eventName, onEv);
      reject(new Error(`Timeout waiting for ${eventName}`));
    }, timeoutMs);
    function onEv(data) {
      try {
        if (predicate(data)) {
          clearTimeout(timer);
          sock.off(eventName, onEv);
          resolve(data);
        }
      } catch (err) {
        clearTimeout(timer);
        sock.off(eventName, onEv);
        reject(err);
      }
    }
    sock.on(eventName, onEv);
  });
}

describe('Cast competitive scoring, animated round feedback, Shoxsupa & O‘yinlar lifecycle', () => {
  const ts = Date.now() % 1000000;
  const studentName = `cg_stu_${ts}`;
  const teacherName = `cg_tch_${ts}`;
  const otherName = `cg_oth_${ts}`;

  let stuAuth;
  let tchAuth;
  let othAuth;
  let studentSessionId;
  let teacherSessionId;

  beforeAll(async () => {
    await snapshotDb();
    resetGameHistorySweepThrottle();
    ({ app, httpServer } = await createApp());
    await new Promise((r) => {
      httpServer.listen(0, () => {
        const addr = httpServer.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        r();
      });
    });
    stuAuth = await seedAndLoginUser(studentName, 'student');
    tchAuth = await seedAndLoginUser(teacherName, 'teacher');
    othAuth = await seedAndLoginUser(otherName, 'student');
  });

  afterAll(async () => {
    await restoreDb();
    await new Promise((r) => httpServer.close(r));
  });

  it('resolvePreset preserves speedBonusMax even on hybrid delivery and enables showExactScore on classic_live', () => {
    const res = resolvePreset(CAST_PRESETS.CLASSIC_LIVE, {
      scoring: { mode: 'speed', correctBase: 600, speedBonusMax: 400 },
      participation: { delivery: 'hybrid' },
    });
    expect(res.config.scoring.speedBonusMax).toBe(400);
    expect(res.config.leaderboard.showExactScore).toBe(true);
  });

  it('ordinary student Cast differentiates fast vs slow vs wrong scores, sends roundFeedback/roundSummary, and ends on persistent Shoxsupa', async () => {
    const overrides = {
      scoring: { mode: 'speed', correctBase: 600, speedBonusMax: 400 },
      timer: { mode: 'soft', defaultSeconds: 30 },
      playback: { thinkSeconds: 0, advanceMode: 'host_controlled' },
      leaderboard: { topN: 10, showExactScore: true, visibility: 'top_n', finalVisibility: 'top_n', frequency: 'every_question', anonymizeLowRanks: false },
    };

    const pfRes = await stuAuth.agent
      .post('/api/cast/preflight')
      .set('x-csrf-token', stuAuth.csrf)
      .send({ source: { type: 'user', key: 'demo_cast_q' }, draftConfig: { presetId: 'classic_live', overrides } });
    expect(pfRes.status).toBe(200);
    expect(pfRes.body.ok).toBe(true);

    const crRes = await stuAuth.agent
      .post('/api/cast/sessions')
      .set('x-csrf-token', stuAuth.csrf)
      .send({
        requestId: `req_${ts}_1`,
        preflightId: pfRes.body.preflightId,
        presetId: 'classic_live',
        overrides,
      });
    expect(crRes.status, JSON.stringify(crRes.body)).toBe(200);
    expect(crRes.body.ok).toBe(true);
    studentSessionId = crRes.body.sessionId;
    const joinCode = crRes.body.joinCode;

    const dirSock = await connectSocket(stuAuth.cookieHeader);
    const pFast = await connectSocket();
    const pSlow = await connectSocket();
    const pWrong = await connectSocket();

    try {
      const dj = await cmdEmit(dirSock, studentSessionId, 'cast:directorJoin', {});
      expect(dj.ok).toBe(true);

      const jFast = await cmdEmit(pFast, studentSessionId, 'cast:join', { joinCode, displayName: 'Tez O‘yinchi' });
      const jSlow = await cmdEmit(pSlow, studentSessionId, 'cast:join', { joinCode, displayName: 'Sekin O‘yinchi' });
      const jWrong = await cmdEmit(pWrong, studentSessionId, 'cast:join', { joinCode, displayName: 'Xato O‘yinchi' });
      expect(jFast.ok && jSlow.ok && jWrong.ok).toBe(true);

      const startAck = await cmdEmit(dirSock, studentSessionId, 'cast:sessionStart', {});
      expect(startAck.ok).toBe(true);
      const pQ1Opened = waitForEvent(pFast, 'cast:questionOpened');
      const openAck = await cmdEmit(dirSock, studentSessionId, 'cast:questionOpen', {});
      expect(openAck.ok).toBe(true);
      const q1Ev = await pQ1Opened;
      const q1 = q1Ev.question;
      const q1Id = q1.questionId || q1.id;
      const rev1 = q1Ev.revision;
      const correctOpt = q1.options.find((o) => o.text === '4' || o.text === 'Toshkent');
      const wrongOpt = q1.options.find((o) => o.id !== correctOpt.id);
      const correctOptId = correctOpt.id;
      const wrongOptId = wrongOpt.id;

      // Fast correct answer immediately
      const aFast = await cmdEmit(pFast, studentSessionId, 'cast:answerSubmit', {
        questionId: q1Id,
        selectedOptionIds: [correctOptId],
      }, rev1);
      expect(aFast.ok, JSON.stringify(aFast)).toBe(true);

      // Slow correct answer after ~320ms
      await new Promise((r) => setTimeout(r, 320));
      const aSlow = await cmdEmit(pSlow, studentSessionId, 'cast:answerSubmit', {
        questionId: q1Id,
        selectedOptionIds: [correctOptId],
      }, rev1);
      expect(aSlow.ok, JSON.stringify(aSlow)).toBe(true);

      // Wrong answer
      const aWrong = await cmdEmit(pWrong, studentSessionId, 'cast:answerSubmit', {
        questionId: q1Id,
        selectedOptionIds: [wrongOptId],
      }, rev1);
      expect(aWrong.ok, JSON.stringify(aWrong)).toBe(true);

      // Wait for per-question feedback & room summary when closing Q1
      const fbFastP = waitForEvent(pFast, 'cast:roundFeedback');
      const fbSlowP = waitForEvent(pSlow, 'cast:roundFeedback');
      const fbWrongP = waitForEvent(pWrong, 'cast:roundFeedback');
      const sumP = waitForEvent(dirSock, 'cast:roundSummary');

      const closeAck = await cmdEmit(dirSock, studentSessionId, 'cast:questionClose', {});
      expect(closeAck.ok).toBe(true);

      const [fbFast, fbSlow, fbWrong, sumEv] = await Promise.all([fbFastP, fbSlowP, fbWrongP, sumP]);

      expect(fbFast.isCorrect).toBe(true);
      expect(fbSlow.isCorrect).toBe(true);
      expect(fbWrong.isCorrect).toBe(false);
      expect(fbFast.pointsEarned).toBeGreaterThan(fbSlow.pointsEarned);
      expect(fbSlow.pointsEarned).toBeGreaterThan(0);
      expect(fbWrong.pointsEarned).toBe(0);
      expect(fbFast.rank).toBe(1);
      expect(fbSlow.rank).toBe(2);
      expect(fbWrong.rank).toBe(3);
      expect(sumEv.correctOptionIds).toEqual([correctOptId]);
      expect(sumEv.totalAnswered).toBe(3);

      // Finish game early via cast:sessionEnd -> verify Shoxsupa persists
      const podP = waitForEvent(dirSock, 'cast:podiumShow', (d) => d && d.final === true);
      const endP = waitForEvent(pFast, 'cast:sessionEnded');
      const endAck = await cmdEmit(dirSock, studentSessionId, 'cast:sessionEnd', {});
      expect(endAck.ok).toBe(true);

      const [podEv, endEv] = await Promise.all([podP, endP]);
      expect(podEv.final).toBe(true);
      expect(podEv.topN.entries.length).toBe(3);
      expect(podEv.topN.entries[0].displayAlias).toBe('Tez O‘yinchi');
      expect(podEv.fullResultsApiUrl).toBe(`/api/cast/sessions/${studentSessionId}/full-results`);
      expect(endEv.sessionId).toBe(studentSessionId);

      // Snapshot in ENDED phase returns state.phase === 'ENDED' and topN
      const snapAck = await cmdEmit(dirSock, studentSessionId, 'cast:getSnapshot', {});
      expect(snapAck.ok).toBe(true);
      expect(snapAck.state.phase).toBe('ENDED');
      expect(snapAck.topN.entries.length).toBe(3);
    } finally {
      dirSock.disconnect();
      pFast.disconnect();
      pSlow.disconnect();
      pWrong.disconnect();
    }
  });

  it('teacher Cast finishes normally on last question and saves to history for teacher O‘yinlar & /teacher?tab=cast', async () => {
    const overrides = {
      scoring: { mode: 'balanced', correctBase: 700, speedBonusMax: 300 },
      timer: { mode: 'soft', defaultSeconds: 30 },
      playback: { thinkSeconds: 0, advanceMode: 'host_controlled' },
      leaderboard: { topN: 10, showExactScore: true, visibility: 'top_n', finalVisibility: 'top_n', frequency: 'end_only', anonymizeLowRanks: false },
    };

    const pfRes = await tchAuth.agent
      .post('/api/cast/preflight')
      .set('x-csrf-token', tchAuth.csrf)
      .send({ source: { type: 'user', key: 'demo_cast_q' }, draftConfig: { presetId: 'classic_live', overrides } });
    expect(pfRes.status).toBe(200);

    const crRes = await tchAuth.agent
      .post('/api/cast/sessions')
      .set('x-csrf-token', tchAuth.csrf)
      .send({
        requestId: `req_${ts}_2`,
        preflightId: pfRes.body.preflightId,
        presetId: 'classic_live',
        overrides,
      });
    expect(crRes.status, JSON.stringify(crRes.body)).toBe(200);
    teacherSessionId = crRes.body.sessionId;
    const joinCode = crRes.body.joinCode;

    const dirSock = await connectSocket(tchAuth.cookieHeader);
    const pOne = await connectSocket();

    try {
      await cmdEmit(dirSock, teacherSessionId, 'cast:directorJoin', {});
      await cmdEmit(pOne, teacherSessionId, 'cast:join', { joinCode, displayName: 'Aziza' });

      expect((await cmdEmit(dirSock, teacherSessionId, 'cast:sessionStart', {})).ok).toBe(true);
      const q1P = waitForEvent(pOne, 'cast:questionOpened');
      expect((await cmdEmit(dirSock, teacherSessionId, 'cast:questionOpen', {})).ok).toBe(true);
      const q1Ev = await q1P;
      const q1Correct = q1Ev.question.options.find((o) => o.text === '4' || o.text === 'Toshkent');
      const a1 = await cmdEmit(pOne, teacherSessionId, 'cast:answerSubmit', {
        questionId: q1Ev.question.questionId || q1Ev.question.id,
        selectedOptionIds: [q1Correct.id],
      }, q1Ev.revision);
      expect(a1.ok, JSON.stringify(a1)).toBe(true);
      await cmdEmit(dirSock, teacherSessionId, 'cast:questionClose', {});
      await cmdEmit(dirSock, teacherSessionId, 'cast:questionReveal', {});

      expect((await cmdEmit(dirSock, teacherSessionId, 'cast:questionNext', {})).ok).toBe(true);
      const q2P = waitForEvent(pOne, 'cast:questionOpened');
      expect((await cmdEmit(dirSock, teacherSessionId, 'cast:questionOpen', {})).ok).toBe(true);
      const q2Ev = await q2P;
      const q2Correct = q2Ev.question.options.find((o) => o.text === '4' || o.text === 'Toshkent');
      await new Promise((r) => setTimeout(r, 80));
      const a2 = await cmdEmit(pOne, teacherSessionId, 'cast:answerSubmit', {
        questionId: q2Ev.question.questionId || q2Ev.question.id,
        selectedOptionIds: [q2Correct.id],
      }, q2Ev.revision);
      expect(a2.ok, JSON.stringify(a2)).toBe(true);
      await cmdEmit(dirSock, teacherSessionId, 'cast:questionClose', {});
      await cmdEmit(dirSock, teacherSessionId, 'cast:questionReveal', {});

      // Advancing past last question ends session and emits final podium
      const finalPodP = waitForEvent(dirSock, 'cast:podiumShow', (d) => d && d.final === true);
      await cmdEmit(dirSock, teacherSessionId, 'cast:questionNext', {});
      const finalPod = await finalPodP;
      expect(finalPod.final).toBe(true);
      expect(finalPod.topN.entries[0].displayAlias).toBe('Aziza');
    } finally {
      dirSock.disconnect();
      pOne.disconnect();
    }
  });

  it('serves full per-question answers + response times and enforces owner isolation + O‘yinlar views for both student and teacher', async () => {
    const stuFull = await stuAuth.agent.get(`/api/cast/sessions/${studentSessionId}/full-results`);
    expect(stuFull.status).toBe(200);
    expect(stuFull.body.ok).toBe(true);
    expect(stuFull.body.game.players.length).toBe(3);
    const firstPlayer = stuFull.body.game.players[0];
    const answeredEntry = firstPlayer.answers.find((a) => a.answered);
    expect(answeredEntry).toBeTruthy();
    expect(answeredEntry.isCorrect).toBe(true);
    expect(typeof answeredEntry.timeMs).toBe('number');
    expect(['4', 'Toshkent']).toContain(answeredEntry.selectedText);
    expect(answeredEntry.selectedLetters.length).toBe(1);
    expect(answeredEntry.points).toBeGreaterThan(600);

    // Other user cannot access owner's game results
    const othDenied = await othAuth.agent.get(`/api/cast/sessions/${studentSessionId}/full-results`);
    expect(othDenied.status, `body=${JSON.stringify(othDenied.body)} text=${String(othDenied.text).slice(0, 160)}`).toBe(403);
    const othApiDenied = await othAuth.agent.get(`/user/api/games/${studentSessionId}`);
    expect(othApiDenied.status).toBe(403);

    // Ordinary student sees O'yinlar page & API
    const stuHtml = await stuAuth.agent.get('/user/games');
    expect(stuHtml.status).toBe(200);
    expect(stuHtml.text).toContain('Tez O‘yinchi');

    const stuApi = await stuAuth.agent.get(`/user/api/games/${studentSessionId}`);
    expect(stuApi.status).toBe(200);
    expect(stuApi.body.game.podium.length).toBe(3);

    // Teacher sees O'yinlar page & /teacher?tab=cast
    const tchHtml = await tchAuth.agent.get('/user/games');
    expect(tchHtml.status).toBe(200);
    expect(tchHtml.text).toContain('Aziza');

    const tchCastTab = await tchAuth.agent.get('/teacher?tab=cast');
    expect(tchCastTab.status).toBe(200);
    expect(tchCastTab.text).toContain('O‘yinlar');
    expect(tchCastTab.text).toContain(teacherSessionId);
  });

  it('enforces 3-stage retention (1 month active -> 1 year archive -> delete) without touching users/tests/exam_banks', async () => {
    // Seed a bank record to guarantee non-cast DB collections remain intact
    const guardBankKey = `eb_guard_${ts}`;
    await fb.set(`exam_banks/${guardBankKey}`, { id: guardBankKey, title: 'Guard Bank', questions: [] });

    const nowSnap = await fb.get(`${HISTORY_ROOT}/${studentSessionId}`);
    expect(nowSnap.exists()).toBe(true);
    const baseEndedAt = Number(nowSnap.val().endedAt);

    // +10 days: still active
    await sweepCastGameHistory({ now: baseEndedAt + 10 * DAY_MS, force: true });
    let listRes = await listUserCastGames({ safeKey: stuAuth.safeKey, username: stuAuth.safeKey, role: 'student' }, { now: baseEndedAt + 10 * DAY_MS });
    expect(listRes.counts.active).toBeGreaterThanOrEqual(1);
    expect(listRes.games.find((g) => g.sessionId === studentSessionId)?.lifecycle.status).toBe('active');

    // +31 days: transitioned to archived (kept for 1 year)
    await sweepCastGameHistory({ now: baseEndedAt + 31 * DAY_MS, force: true });
    const archivedSnap = await fb.get(`${HISTORY_ROOT}/${studentSessionId}`);
    expect(archivedSnap.exists()).toBe(true);
    expect(archivedSnap.val().status).toBe('archived');
    const detail = await getCastGameDetail(studentSessionId, { safeKey: stuAuth.safeKey, username: stuAuth.safeKey, role: 'student' }, { now: baseEndedAt + 31 * DAY_MS });
    expect(detail.status).toBe(200);
    expect(detail.game.lifecycle.isArchived).toBe(true);

    // +396 days (> 30 + 365): deleted from cast_game_history, non-cast collections preserved
    await sweepCastGameHistory({ now: baseEndedAt + 396 * DAY_MS, force: true });
    const afterDelSnap = await fb.get(`${HISTORY_ROOT}/${studentSessionId}`);
    expect(afterDelSnap.exists()).toBe(false);

    const userStillExists = await fb.get(`users/${stuAuth.safeKey}`);
    const testStillExists = await fb.get(`users/${stuAuth.safeKey}/tests/demo_cast_q`);
    const bankStillExists = await fb.get(`exam_banks/${guardBankKey}`);
    expect(userStillExists.exists()).toBe(true);
    expect(testStillExists.exists()).toBe(true);
    expect(bankStillExists.exists()).toBe(true);
  });
});
