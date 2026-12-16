/**
 * Deborah — Student-Only Subtestlar & Mock Yakuniy Routes (/user/yakuniy)
 * -------------------------------------------------------------------
 * Strictly isolated to authenticated users with role === 'student'.
 * Teachers, pending teachers, admins, and other roles receive stealth 404
 * on HTML or 403 on API.
 */

import { Router } from 'express';
import crypto from 'crypto';
import { PANEL_COPY, resolvePanelLang, htmlLangOf } from '../data/panel-i18n.js';
import {
  isValidBankId,
  targetKeyForSubtest,
  targetKeyForMock,
  getStudentCatalog,
  getTargetLeaderboardAndHistory,
  buildSubtestPayload,
  gradeAndRecordSubtest,
  buildMockAttempt,
  gradeAndRecordMock,
} from '../src/modules/exam-banks/service.js';

const router = Router();

/** Strict Student-Only guard: hides & blocks /user/yakuniy from teachers and other roles. */
function requireStrictStudent(req, res, next) {
  const isApi = (req.originalUrl || req.path || '').startsWith('/user/api/');
  if (!req.session || !req.session.user) {
    if (isApi) return res.status(401).json({ ok: false, error: 'Tizimga kiring' });
    return res.redirect('/#auth');
  }
  const role = req.session.user.role || 'student';
  if (req.session.admin || role !== 'student') {
    if (isApi) {
      return res.status(403).json({ ok: false, error: "Bu bo'lim faqat talabalar uchun" });
    }
    return res.status(404).render('error', {
      title: '404 — Sahifa topilmadi',
      message: "So'ralgan sahifa mavjud emas",
      status: 404,
    });
  }
  next();
}

router.use(['/user/yakuniy', '/user/api/yakuniy'], requireStrictStudent);

router.get('/user/yakuniy', async (req, res) => {
  try {
    const user = req.session.user;
    const panelLang = resolvePanelLang(req.cookies?.lang);
    const panelCopy = PANEL_COPY[panelLang] || PANEL_COPY.uz;
    const htmlLang = htmlLangOf(panelLang);
    const initialTab = req.query.tab === 'mock' ? 'mock' : 'subtest';
    const initialCatalog = await getStudentCatalog(user.safeKey);

    res.render('user/yakuniy', {
      title: initialTab === 'mock' ? 'Mock yakuniy — Deborah' : 'Subtestlar — Deborah',
      active: initialTab === 'mock' ? 'yakuniy-mock' : 'yakuniy-subtest',
      initialTab,
      username: user.username || user.safeKey,
      role: 'student',
      panelLang,
      panelCopy,
      fullCopy: panelCopy,
      htmlLang,
      initialCatalog,
      csrfToken: req.session?.csrfToken || '',
    });
  } catch (err) {
    console.error('Student yakuniy page error:', err);
    res.status(500).render('error', { title: '500', message: 'Server xatosi', status: 500 });
  }
});

router.get('/user/api/yakuniy/catalog', async (req, res) => {
  try {
    const banks = await getStudentCatalog(req.session.user.safeKey);
    res.json({ ok: true, banks, csrfToken: req.session?.csrfToken || '' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/user/api/yakuniy/results', async (req, res) => {
  try {
    const type = String(req.query.type || '').trim();
    const bankId = String(req.query.bankId || '').trim();
    if (!isValidBankId(bankId)) {
      return res.status(400).json({ ok: false, error: 'Noto\'g\'ri bank ID' });
    }

    let targetKey = null;
    if (type === 'mock') {
      targetKey = targetKeyForMock(bankId);
    } else if (type === 'subtest') {
      const subIndex = parseInt(String(req.query.subIndex ?? ''), 10);
      if (!Number.isFinite(subIndex) || subIndex < 0) {
        return res.status(400).json({ ok: false, error: 'Noto\'g\'ri subtest indeksi' });
      }
      targetKey = targetKeyForSubtest(bankId, subIndex);
    } else {
      return res.status(400).json({ ok: false, error: 'type=subtest|mock bo\'lishi kerak' });
    }

    const data = await getTargetLeaderboardAndHistory(targetKey, req.session.user.safeKey);
    res.json({ ok: true, targetKey, csrfToken: req.session?.csrfToken || '', ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/user/api/yakuniy/subtest/start', async (req, res) => {
  try {
    const bankId = String(req.body?.bankId || '').trim();
    const subIndex = parseInt(String(req.body?.subIndex ?? ''), 10);
    const onlyQuestionIds = Array.isArray(req.body?.onlyQuestionIds) ? req.body.onlyQuestionIds : null;

    const payload = await buildSubtestPayload(bankId, subIndex, { onlyQuestionIds });
    if (!payload.ok) return res.status(404).json(payload);
    res.json(payload);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/user/api/yakuniy/subtest/submit', async (req, res) => {
  try {
    const bankId = String(req.body?.bankId || '').trim();
    const subIndex = parseInt(String(req.body?.subIndex ?? ''), 10);
    const answers = req.body?.answers && typeof req.body.answers === 'object' ? req.body.answers : {};
    const questionIds = Array.isArray(req.body?.questionIds) ? req.body.questionIds : null;
    const durationSec = Number(req.body?.durationSec || 0);
    const isRetryMistakes = !!req.body?.isRetryMistakes;

    const user = req.session.user;
    const out = await gradeAndRecordSubtest({
      bankId,
      subIndex,
      userSafeKey: user.safeKey,
      username: user.username || user.safeKey,
      answers,
      questionIds,
      durationSec,
      isRetryMistakes,
    });
    if (!out.ok) return res.status(400).json(out);
    res.json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/user/api/yakuniy/mock/start', async (req, res) => {
  try {
    const bankId = String(req.body?.bankId || '').trim();
    const onlyQuestionIds = Array.isArray(req.body?.onlyQuestionIds) ? req.body.onlyQuestionIds : null;

    const built = await buildMockAttempt(bankId, { onlyQuestionIds });
    if (!built.ok) return res.status(404).json(built);

    const attemptId = 'mk_' + crypto.randomBytes(8).toString('hex');
    const store = req.session.yakuniyMockAttempts || {};
    const keys = Object.keys(store);
    if (keys.length >= 8) {
      keys.sort((a, b) => (store[a]?.createdAt || 0) - (store[b]?.createdAt || 0));
      while (keys.length >= 8) {
        const oldest = keys.shift();
        if (oldest) delete store[oldest];
      }
    }
    store[attemptId] = {
      bankId,
      isRetryMistakes: built.isRetryMistakes,
      secretItems: built.secretItems,
      createdAt: Date.now(),
    };
    req.session.yakuniyMockAttempts = store;

    return req.session.save((saveErr) => {
      if (saveErr) return res.status(500).json({ ok: false, error: 'Sessiya saqlanmadi' });
      return res.json({
        ok: true,
        attemptId,
        bank: built.bank,
        isRetryMistakes: built.isRetryMistakes,
        questions: built.clientQuestions,
      });
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/user/api/yakuniy/mock/submit', async (req, res) => {
  try {
    const attemptId = String(req.body?.attemptId || '').trim();
    const answers = req.body?.answers && typeof req.body.answers === 'object' ? req.body.answers : {};
    const durationSec = Number(req.body?.durationSec || 0);

    const store = req.session.yakuniyMockAttempts || {};
    const entry = store[attemptId];
    if (!entry) {
      return res.status(400).json({ ok: false, error: 'Mock urinishi topilmadi yoki yakunlangan' });
    }
    delete store[attemptId];
    req.session.yakuniyMockAttempts = store;

    const user = req.session.user;
    const graded = await gradeAndRecordMock({
      bankId: entry.bankId,
      secretItems: entry.secretItems,
      userSafeKey: user.safeKey,
      username: user.username || user.safeKey,
      answers,
      durationSec,
      isRetryMistakes: entry.isRetryMistakes,
    });
    if (!graded.ok) return res.status(400).json(graded);

    return req.session.save(() => res.json(graded));
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;
