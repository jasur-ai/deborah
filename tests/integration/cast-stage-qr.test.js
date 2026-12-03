import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { JSDOM } from 'jsdom';
import crypto from 'crypto';
import { snapshotDb, restoreDb, startServer, stopServer } from '../helpers/setup.js';
import { createSession, generateSessionId, generateJoinCode } from '../../services/cast/session-store.js';
import { initialState } from '../../services/cast/state-machine.js';
import { __testUpsertProjectorTicket } from '../../routes/cast.js';

let serverUrl;
let sessionId;
let joinCode;

beforeAll(async () => {
  snapshotDb();
  serverUrl = await startServer();
  sessionId = generateSessionId();
  joinCode = generateJoinCode();
  const pubQ = [
    {
      id: 'q_01',
      text: 'Test savoli',
      options: [
        { id: 'o_a', text: 'Variant A' },
        { id: 'o_b', text: 'Variant B' },
        { id: 'o_c', text: 'Variant C' },
        { id: 'o_d', text: 'Variant D' },
      ],
    },
  ];
  await createSession({
    sessionId,
    joinCode,
    meta: { title: 'Cast 16:9 Test Session', status: 'lobby' },
    config: {
      scoring: { scorePolicy: 'accuracy' },
      timer: { mode: 'soft', defaultSeconds: 30 },
      presentation: { profile: 'classroom_dark' },
    },
    state: initialState({
      primaryDirectorId: 'user:teacher1',
      questionIds: ['q_01'],
      questionCount: 1,
      choreography: null,
    }),
    privateQuestions: [{ id: 'q_01', correctOptionIds: ['o_a'], options: pubQ[0].options }],
    publicQuestions: pubQ,
  });
});

afterAll(async () => {
  await stopServer();
  restoreDb();
});

describe('Cast 16:9 projector & QR name-only participant flow', () => {
  it('GET /play?code=<joinCode> hides join code & delivery fields and focuses name on SSR', async () => {
    const res = await fetch(`${serverUrl}/play?code=${encodeURIComponent(joinCode)}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const dom = new JSDOM(html, { url: `${serverUrl}/play?code=${encodeURIComponent(joinCode)}` });
    const doc = dom.window.document;

    const codeField = doc.getElementById('join-code-field');
    const deliveryField = doc.getElementById('join-delivery-field');
    const step1 = doc.querySelector('.join-step[data-step="1"]');
    const codeInput = doc.getElementById('join-code');
    const nameInput = doc.getElementById('join-name');

    expect(codeField?.hasAttribute('hidden')).toBe(true);
    expect(deliveryField?.hasAttribute('hidden')).toBe(true);
    expect(step1?.hasAttribute('hidden')).toBe(true);
    expect(codeInput?.getAttribute('value')).toBe(joinCode.toUpperCase());
    expect(codeInput?.hasAttribute('readonly')).toBe(true);
    expect(codeInput?.hasAttribute('required')).toBe(false);
    expect(nameInput?.hasAttribute('autofocus')).toBe(true);
    expect(doc.getElementById('part-session-title')?.textContent).toBe('Cast 16:9 Test Session');
  });

  it('GET /play?code=ZZZZZZ renders castMiss message without redirect loop', async () => {
    const res = await fetch(`${serverUrl}/play?code=ZZZZZZ`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('const castMissFlag = 1;');
    expect(html).toContain('if (castMiss) {');
    expect(html).toContain('} else if (urlCode &&');
  });

  it('GET /cast/:sessionId/projector renders 16:9 stage wrapper, boot joinUrl/joinCode, and CSS order', async () => {
    const ticket = crypto.randomBytes(12).toString('hex');
    __testUpsertProjectorTicket(sessionId, ticket);

    const res = await fetch(`${serverUrl}/cast/${sessionId}/projector?t=${ticket}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const dom = new JSDOM(html, { url: `${serverUrl}/cast/${sessionId}/projector` });
    const doc = dom.window.document;

    expect(doc.getElementById('proj-viewport')).toBeTruthy();
    expect(doc.getElementById('proj-stage')).toBeTruthy();
    expect(doc.querySelector('#proj-timer .proj-timer-ring')).toBeTruthy();

    const qsIdx = html.indexOf('/css/question-stage.css');
    const cpIdx = html.indexOf('/css/cast-projector.css');
    expect(qsIdx).toBeGreaterThan(-1);
    expect(cpIdx).toBeGreaterThan(qsIdx);
    expect(html).toContain(`"joinCode":"${joinCode}"`);
    expect(html).toContain(`/play?code=${joinCode}`);
  });

  it('cast-projector.js scales 16:9 stage accurately, uses location.origin for QR, and marks opt-letter + data-opt-count', async () => {
    const ticket = crypto.randomBytes(12).toString('hex');
    __testUpsertProjectorTicket(sessionId, ticket);
    const res = await fetch(`${serverUrl}/cast/${sessionId}/projector?t=${ticket}`);
    const html = await res.text();
    const scriptSrc = readFileSync('public/js/cast-projector.js', 'utf8');

    const dom = new JSDOM(html.replace(/<script[^>]*src=[^>]*><\/script>/g, ''), {
      url: `http://localhost:3000/cast/${sessionId}/projector`,
      runScripts: 'dangerously',
    });
    const w = dom.window;
    w.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    w.io = () => ({ on: () => {}, emit: () => {} });
    w.CastSocketClient = class {
      constructor(opts) {
        w.__projClientOpts = opts;
      }
      sendCommand() {
        return Promise.resolve({ ok: true });
      }
    };

    const setViewport = (vw, vh) => {
      Object.defineProperty(w, 'innerWidth', { value: vw, configurable: true });
      Object.defineProperty(w, 'innerHeight', { value: vh, configurable: true });
      w.dispatchEvent(new w.Event('resize'));
    };

    Object.defineProperty(w, 'innerWidth', { value: 1920, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 1080, configurable: true });
    w.eval(scriptSrc);

    const stage = w.document.getElementById('proj-stage');
    expect(Number(stage.style.getPropertyValue('--proj-scale'))).toBeCloseTo(1, 3);

    setViewport(1366, 768);
    expect(Number(stage.style.getPropertyValue('--proj-scale'))).toBeCloseTo(768 / 1080, 3);

    setViewport(1280, 720);
    expect(Number(stage.style.getPropertyValue('--proj-scale'))).toBeCloseTo(720 / 1080, 3);

    setViewport(1024, 768);
    expect(Number(stage.style.getPropertyValue('--proj-scale'))).toBeCloseTo(1024 / 1920, 3);

    const expectedOrigin = new URL(serverUrl).origin;
    const linkText = w.document.getElementById('proj-link').textContent;
    expect(linkText).toBe(`${expectedOrigin}/play?code=${joinCode}`);
    expect(linkText).not.toMatch(/^https:\/\//);

    const qrSrc = w.document.getElementById('proj-qr').getAttribute('src');
    expect(decodeURIComponent(qrSrc)).toContain(`${expectedOrigin}/play?code=${joinCode}`);

    w.__projClientOpts.onEvent('cast:questionOpened', {
      question: {
        id: 'q_01',
        position: 1,
        text: 'Yangi savol?',
        options: [
          { id: 'o_a', text: 'A javob' },
          { id: 'o_b', text: 'B javob' },
          { id: 'o_c', text: 'C javob' },
          { id: 'o_d', text: 'D javob' },
        ],
      },
    });
    const optsWrap = w.document.getElementById('proj-options');
    expect(optsWrap.dataset.optCount).toBe('4');
    expect(optsWrap.querySelectorAll('.opt-letter').length).toBe(4);
  });

  it('cast-participant.js hides code & delivery on QR boot, requires only name, and clears stale ticket', async () => {
    const res = await fetch(`${serverUrl}/play?code=${encodeURIComponent(joinCode)}`);
    const html = await res.text();
    const scriptSrc = readFileSync('public/js/cast-participant.js', 'utf8');

    const dom = new JSDOM(html.replace(/<script[^>]*src=[^>]*><\/script>/g, ''), {
      url: `${serverUrl}/play?code=${encodeURIComponent(joinCode)}`,
      runScripts: 'dangerously',
    });
    const w = dom.window;
    let socketInitCount = 0;
    w.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    w.io = () => {
      socketInitCount++;
      return { on: () => {}, emit: () => {}, disconnect: () => {} };
    };
    w.CastSocketClient = class {
      sendCommand() { return Promise.resolve({ ok: true }); }
      setRevision() {}
    };
    w.sessionStorage.setItem('castTicket', 'stale-ticket');
    w.sessionStorage.setItem('castSessionId', 'cast_other_session');

    w.eval(scriptSrc);

    expect(socketInitCount).toBe(0);
    expect(w.sessionStorage.getItem('castTicket')).toBeNull();
    expect(w.document.getElementById('join-code-field').hidden).toBe(true);
    expect(w.document.getElementById('join-delivery-field').hidden).toBe(true);
    expect(w.document.querySelector('.join-step[data-step="1"]').hidden).toBe(true);
    expect(w.document.querySelector('.join-step[data-step="2"] .join-step-num').textContent).toBe('1');
    expect(w.document.querySelector('.join-step[data-step="3"] .join-step-num').textContent).toBe('2');

    // Submit with blank name while code is prefilled via QR
    w.document.getElementById('join-name').value = '';
    w.document.getElementById('join-form').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
    expect(w.document.getElementById('join-error').textContent).toBe('Ismingizni kiriting');
  });
});
