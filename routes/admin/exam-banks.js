/**
 * Deborah — Admin Exam Banks Routes (/admin/yakuniy)
 * -------------------------------------------------------------------
 * Admin-only CRUD & bulk import helpers for Subtestlar + Mock yakuniy.
 * Inherits `requireAdmin` from parent router (`routes/admin.js`).
 */

import { Router } from 'express';
import { adminCopyFor } from './teachers.js';
import { AUDIT_ACTIONS, logAuthEvent } from '../../src/modules/auth/audit.js';
import {
  listExamBanksSummary,
  getExamBank,
  saveExamBank,
  deleteExamBank,
  isValidBankId,
} from '../../src/modules/exam-banks/service.js';
import { parseQuestionsText, toBankSlug, formatSubtestCode } from '../../src/modules/exam-banks/parser.js';

const router = Router();

router.get('/yakuniy', async (req, res) => {
  try {
    const adminCopy = await adminCopyFor(req);
    const banks = await listExamBanksSummary();
    res.render('admin/yakuniy', {
      title: 'Subtest va Mock Bazasi — Admin',
      banks,
      adminCopy,
      csrfToken: req.session?.csrfToken || '',
    });
  } catch (err) {
    console.error('Admin yakuniy render error:', err);
    res.status(500).render('error', { title: '500', message: 'Server xatosi', status: 500 });
  }
});

router.get('/api/yakuniy/banks', async (req, res) => {
  try {
    const banks = await listExamBanksSummary();
    res.json({ ok: true, banks });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/api/yakuniy/banks/:id', async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!isValidBankId(id)) return res.status(400).json({ ok: false, error: 'Noto\'g\'ri bank ID' });
    const bank = await getExamBank(id);
    if (!bank) return res.status(404).json({ ok: false, error: 'Baza topilmadi' });
    res.json({ ok: true, bank });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/api/yakuniy/parse-text', async (req, res) => {
  try {
    const rawText = String(req.body?.text || '');
    const questions = parseQuestionsText(rawText);
    res.json({ ok: true, questions, count: questions.length });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/api/yakuniy/banks/save', async (req, res) => {
  try {
    const id = req.body?.id ? String(req.body.id).trim() : null;
    const name = String(req.body?.name || '').trim();
    const questions = Array.isArray(req.body?.questions) ? req.body.questions : [];
    const actor = req.session?.admin?.username || 'admin';

    const result = await saveExamBank({ id, name, questions, actor });
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }

    logAuthEvent({
      action: AUDIT_ACTIONS.ADMIN_ACTION,
      outcome: 'success',
      method: 'admin',
      actorId: actor,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: {
        action: id ? 'exam_bank:update' : 'exam_bank:create',
        bankId: result.bank.id,
        count: result.bank.count,
        subtests: result.bank.subtestCount,
      },
    }).catch(() => {});

    return res.json({
      ok: true,
      bank: result.bank,
      previewFirst: formatSubtestCode(toBankSlug(name), 1),
    });
  } catch (err) {
    console.error('Admin yakuniy save error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/api/yakuniy/banks/delete', async (req, res) => {
  try {
    const id = String(req.body?.id || '').trim();
    const result = await deleteExamBank(id);
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }

    logAuthEvent({
      action: AUDIT_ACTIONS.ADMIN_ACTION,
      outcome: 'success',
      method: 'admin',
      actorId: req.session?.admin?.username || 'admin',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      details: { action: 'exam_bank:delete', bankId: id },
    }).catch(() => {});

    return res.json({ ok: true, id });
  } catch (err) {
    console.error('Admin yakuniy delete error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;
