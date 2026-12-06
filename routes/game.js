/**
 * Deborah — Game Routes
 * Host game page and Enter game page
 */

import { Router } from 'express';
import { fb } from '../firebase/admin.js';
import { requireAuth } from '../middleware/auth.js';
import { CARTOON_CHARS, GAME_SETTINGS, DB_PATHS } from '../utils/constants.js';
import { normalizeQuestion } from '../utils/helpers.js';
import { findAccessiblePublicTest } from '../src/modules/tests/visibility.js';

const router = Router();

/**
 * Raw savolni host-o'yin formatiga keltiradi.
 * 12/2026: mock/pre seed'lari `options: ['A','B']` + `correct: 0` shaklida
 * (cast normalizer ham shu shaklni qo'llaydi), eski builder esa
 * `options: [{text,isCorrect}]` beradi — ikkalasi ham qo'llab-quvvatlanadi.
 */
function normalizeGameQuestion(q) {
  const opts = Array.isArray(q?.options) ? q.options : [];
  const strings = opts.map((o) => (o && typeof o === 'object') ? String(o.text ?? '') : String(o ?? ''));
  let correctIdx = typeof q?.correct === 'number' ? q.correct : (Array.isArray(q?.correct) ? q.correct[0] : -1);
  if (!(correctIdx >= 0 && correctIdx < strings.length)) {
    correctIdx = opts.findIndex((o) => o && typeof o === 'object' && o.isCorrect);
  }
  if (!(correctIdx >= 0 && correctIdx < strings.length)) correctIdx = 0;
  return {
    text: q?.text || '',
    options: strings,
    correct: correctIdx,
    is_double: !!q?.is_double,
    explanation: q?.explanation || '',
  };
}

/**
 * Load questions from Firebase based on source type
 */
async function loadGameQuestions(source, key, chunk, sessionUser = null, owner = '') {
  let questions = [];
  let testName = 'Test';

  try {
    if (source === 'user' && key && /^[A-Za-z0-9_.-]{1,120}$/.test(key) && !key.includes('..')) {
      let data = null;
      if (sessionUser && sessionUser.safeKey) {
        const ownSnap = await fb.get(`${DB_PATHS.USERS}/${sessionUser.safeKey}/tests/${key}`);
        if (ownSnap.exists()) data = ownSnap.val();
      }
      if (!data) {
        const found = await findAccessiblePublicTest(sessionUser, key, { authorUid: owner });
        if (found) data = found.test;
      }
      if (data) {
        questions = (data.questions || []).map(normalizeQuestion).filter(Boolean);
        testName = data.name || key;
      }
    } else if (source === 'mock' && key) {
      const snap = await fb.get(`${DB_PATHS.MOCK_FANS}/${key}`);
      if (snap.exists()) {
        const data = snap.val();
        const rawQs = data.questions || [];
        questions = rawQs.map(q => {
          const opts = q.options || [];
          const strings = opts.map(o => o.text || '');
          const correctIdx = opts.findIndex(o => o.isCorrect);
          return {
            text: q.text || '',
            options: strings,
            correct: correctIdx >= 0 ? correctIdx : 0,
            is_double: false
          };
        });
        testName = 'Mock: ' + (data.name || key);
      }
    } else if (source === 'pre' && key) {
      const snap = await fb.get(`${DB_PATHS.PRE_GROUPS}/${key}`);
      if (snap.exists()) {
        const data = snap.val();
        const chunks = data.chunks || [];
        const selectedChunk = chunk ? chunks.find(c => c.id === chunk) : chunks[0];
        if (selectedChunk) {
          const rawQs = selectedChunk.questions || [];
          questions = rawQs.map(normalizeGameQuestion);
          testName = `PRE: ${data.title} — ${selectedChunk.name}`;
        }
      }
    }
  } catch (err) {
    console.error('loadGameQuestions error:', err);
  }

  // Shuffle and limit for mock
  if (source === 'mock' && questions.length > GAME_SETTINGS.MOCK_COUNT) {
    questions = questions.sort(() => Math.random() - 0.5).slice(0, GAME_SETTINGS.MOCK_COUNT);
  }

  return { questions, testName };
}

// 12/2026 (user qarori): mock/pre host qilish HAMMA uchun ochiq.
// Eski VIP/teacher sharti olib tashlandi — Cast va mashq to'plamlari
// VIP ham, oddiy foydalanuvchi ham bir xil ishlatadi.

// ── Host Game Page (with test data from query params) ──
router.get('/host', requireAuth, async (req, res) => {
  const { testName: tn, source, key, chunk, owner, time, type, auto } = req.query;
  
  let questions = [];
  let testName = tn || 'Test';

  if (source && key) {
    const loaded = await loadGameQuestions(source, key, chunk, req.session?.user || null, String(owner || ''));
    questions = loaded.questions;
    testName = loaded.testName;
  }

  // Cast modal settings
  const timePerQ = parseInt(time) || GAME_SETTINGS.DEFAULT_TIME;
  const gameType = type || 'score';
  const autoMode = auto !== '0'; // default true

  res.render('game/host', {
    title: 'Deborah — Host',
    characters: CARTOON_CHARS,
    timeOptions: GAME_SETTINGS.TIME_OPTIONS,
    defaultTime: GAME_SETTINGS.DEFAULT_TIME,
    existingCode: null,
    gameSess: {
      questions,
      test_name: testName,
      settings: { time_per_q: timePerQ, type: gameType, auto: autoMode, bg: 0 }
    },
  });
});

// ── Enter Game Page ──
router.get('/play', async (req, res) => {
  const code = String(req.query.code || '').trim();
  const isCastCode = /^[A-Z0-9]{6}$/i.test(code);

  // ── Cast participant boot: join code → session ID resolve ──
  if (code) {
    let sessionId = null;
    try {
      const store = await import('../services/cast/session-store.js');
      sessionId = await store.resolveSessionByCode(code);
      if (sessionId) {
        // meta/config ixtiyoriy boot ma'lumotlari — o'qishdagi xato o'yinchini
        // boshqa (legacy) sahifaga tashlab yubormasligi kerak.
        const [meta, fullConfig] = await Promise.all([
          store.getSessionMeta(sessionId).catch(() => null),
          store.getConfig(sessionId).catch(() => null),
        ]);
        return res.render('cast/participant', {
          title: 'Cast — Ishtirokchi',
          boot: {
            sessionId,
            role: 'participant',
            // C4-05: UI locale config'dan
            locale: (fullConfig && fullConfig.localization && fullConfig.localization.locale) || 'uz-Latn',
            socketPath: '/socket.io',
            initialRevision: 1,
            title: (meta && meta.title) || 'Cast',
            code,
            // C4-03: paper-card mode'ni client bilishi (card field ko'rsatish)
            config: {
              participation: (fullConfig && fullConfig.participation) || {},
            },
          },
          characters: [],
        });
      }
    } catch (err) {
      console.error('Cast play resolve error:', err.message);
    }

    // Cast formatidagi kod HAR DOIM Cast dizaynida ochiladi (QR bilan kirish).
    // Sessiya hali topilmasa ham eski o'yin sahifasiga tushmaydi: ism kiritilganda
    // xato shu sahifaning o'zida ko'rsatiladi. Login/registratsiya shart emas.
    if (isCastCode) {
      return res.render('cast/participant', {
        title: 'Cast — Ishtirokchi',
        boot: {
          sessionId: sessionId || null,
          role: 'participant',
          locale: 'uz-Latn',
          socketPath: '/socket.io',
          initialRevision: 1,
          title: 'Cast',
          code,
          castMiss: sessionId ? 0 : 1,
          config: { participation: {} },
        },
        characters: [],
      });
    }
  }

  // Legacy non-Cast game enter
  res.render('game/enter', {
    title: 'Deborah — O\'yinga Kirish',
    characters: CARTOON_CHARS,
    initialCode: code,
  });
});

// ── Host Game (via direct link with existing code) ──
router.get('/host/:code', requireAuth, async (req, res) => {
  // S16 BUG-106: :code whitelist'siz fb path'ga tushardi — traversal bilan
  // boshqa node'ni 'sessiya' sifatida host sahifasiga oqizish mumkin edi
  const code = req.params.code;
  if (!/^\d{5}$/.test(code)) return res.redirect('/user/panel');
  try {
    const snap = await fb.get(`game_sessions/${code}`);
    if (!snap.exists()) return res.redirect('/user/panel');

    res.render('game/host', {
      title: `Deborah — ${code}`,
      characters: CARTOON_CHARS,
      timeOptions: GAME_SETTINGS.TIME_OPTIONS,
      defaultTime: GAME_SETTINGS.DEFAULT_TIME,
      existingCode: code,
      session: snap.val(),
    });
  } catch (err) {
    console.error('Host route error:', err);
    res.redirect('/user/panel');
  }
});

export default router;
