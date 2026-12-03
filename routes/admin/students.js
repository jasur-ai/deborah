/**
 * Deborah — Admin Student Management
 * Admin adds students (ism, familiya, guruh, yonalish), creates groups, assigns to teachers
 */

import { Router } from 'express';
import { fb } from '../../firebase/admin.js';
import { requireAdmin, requireAdminMfaStepUp } from '../../middleware/auth.js';
import { safeKey } from '../../utils/helpers.js';
import { DB_PATHS } from '../../utils/constants.js';
import { AUDIT_ACTIONS, logAuthEvent } from '../../src/modules/auth/audit.js';

const router = Router();
router.use(requireAdmin);

// ── GET /admin/students — Barcha talabalar ro'yxati ──
router.get('/students', async (req, res) => {
  try {
    const snap = await fb.get('students');
    const students = snap.exists() ? snap.val() : {};

    // Group students by group_id
    const groupsMap = {};
    Object.entries(students).forEach(([key, s]) => {
      const gid = s.group_id || 'ungsish';
      if (!groupsMap[gid]) groupsMap[gid] = [];
      groupsMap[gid].push({ id: key, ...s });
    });

    // Get groups for dropdown
    const groupsSnap = await fb.get('groups');
    const groups = groupsSnap.exists() ? groupsSnap.val() : {};

    // Get teachers for assignment dropdown
    const usersSnap = await fb.get('users');
    const users = usersSnap.exists() ? usersSnap.val() : {};
    const teachers = Object.entries(users)
      .filter(([, u]) => u.role === 'teacher' || u.role === 'teacher_pending')
      .map(([key, u]) => ({ id: key, username: u.username || key, name: u.name || u.username || key }));

    res.render('admin/students', {
      title: 'Talabalar boshqaruvi',
      students: Object.entries(students).map(([key, s]) => ({ id: key, ...s })),
      groups,
      teachers,
      activeTab: 'students',
      csrfToken: req.session?.csrfToken || '',
    });
  } catch (err) {
    console.error('Students page error:', err);
    res.render('admin/students', { title: 'Talabalar boshqaruvi', students: [], groups: {}, teachers: [], error: err.message, csrfToken: '' });
  }
});

// ── POST /admin/api/students — Yangi talaba qo'shish ──
router.post('/api/students', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { ism, familiya, guruh, yonalish, kurs, group_id } = req.body;
    if (!ism || !familiya) return res.status(400).json({ error: 'Ism va familiya majburiy' });

    const studentKey = safeKey(`${ism}_${familiya}_${Date.now()}`);
    await fb.set(`students/${studentKey}`, {
      ism,
      familiya,
      kurs: kurs || '',
      guruh: guruh || '',
      yonalish: yonalish || '',
      group_id: group_id || '',
      created_at: Date.now(),
      created_by: req.session.admin?.username || 'admin',
    });

    await logAuthEvent({
      action: AUDIT_ACTIONS.STUDENT_ADDED,
      outcome: 'success',
      actorId: req.session.admin?.username || 'admin',
      details: { studentId: studentKey, ism, familiya, kurs, guruh, yonalish, group_id },
    });

    res.json({ success: true, studentId: studentKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /admin/api/students/:id — Talabani o'chirish ──
router.delete('/api/students/:id', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { id } = req.params;
    await fb.remove(`students/${id}`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /admin/api/students/:id/move — Talabani boshqa guruhga o'tqizish ──
router.post('/api/students/:id/move', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { id } = req.params;
    const { group_id } = req.body;
    await fb.update(`students/${id}`, { group_id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /admin/api/groups — Barcha guruhlar ──
router.get('/api/groups', async (req, res) => {
  try {
    const snap = await fb.get('groups');
    const groups = snap.exists() ? snap.val() : {};
    const list = Object.entries(groups).map(([key, g]) => ({ id: key, ...g }));
    res.json({ groups: list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /admin/api/groups — Yangi guruh yaratish (o'qituvchi biriktirish bilan) ──
router.post('/api/groups', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { title, teacherId, description } = req.body;
    if (!title) return res.status(400).json({ error: 'Guruh nomi majburiy' });
    const groupKey = safeKey(`group_${title}_${Date.now()}`);
    await fb.set(`groups/${groupKey}`, {
      title,
      teacherId: teacherId || '',
      description: description || '',
      created_at: Date.now(),
      created_by: req.session.admin?.username || 'admin',
    });
    await logAuthEvent({
      action: AUDIT_ACTIONS.STUDENT_ADDED,
      outcome: 'success',
      actorId: req.session.admin?.username || 'admin',
      details: { action: 'group:create', groupId: groupKey, title, teacherId },
    });
    res.json({ success: true, groupId: groupKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /admin/api/groups/bulk — Guruh + talabalarni birga yaratish (Excel/qo'lda) ──
const BULK_MAX_STUDENTS = 500;
const BULK_FIELD_LIMITS = { ism: 80, familiya: 80, kurs: 30, yonalish: 160, guruh: 80 };

function cleanField(value, max) {
  return String(value == null ? '' : value).trim().replace(/\s+/g, ' ').slice(0, max);
}

router.post('/api/groups/bulk', requireAdminMfaStepUp, async (req, res) => {
  try {
    const body = req.body || {};
    const rawStudents = Array.isArray(body.students) ? body.students : null;
    if (!rawStudents) return res.status(400).json({ error: "Talabalar ro'yxati yuborilmadi" });
    if (rawStudents.length > BULK_MAX_STUDENTS) {
      return res.status(400).json({ error: `Bir guruhga ${BULK_MAX_STUDENTS} tadan ortiq talaba qo'shib bo'lmaydi` });
    }

    const fallbackKurs = cleanField(body.kurs, BULK_FIELD_LIMITS.kurs);
    const fallbackYonalish = cleanField(body.yonalish, BULK_FIELD_LIMITS.yonalish);
    const fallbackGuruh = cleanField(body.guruh, BULK_FIELD_LIMITS.guruh) || cleanField(body.title, BULK_FIELD_LIMITS.guruh);

    const students = [];
    const skipped = [];
    rawStudents.forEach((row, index) => {
      const ism = cleanField(row?.ism, BULK_FIELD_LIMITS.ism);
      const familiya = cleanField(row?.familiya, BULK_FIELD_LIMITS.familiya);
      if (!ism && !familiya) return; // bo'sh qator — e'tiborsiz
      if (!ism || !familiya) {
        skipped.push({ row: index + 1, reason: 'ism_va_familiya_majburiy' });
        return;
      }
      students.push({
        ism,
        familiya,
        kurs: cleanField(row?.kurs, BULK_FIELD_LIMITS.kurs) || fallbackKurs,
        yonalish: cleanField(row?.yonalish, BULK_FIELD_LIMITS.yonalish) || fallbackYonalish,
        guruh: cleanField(row?.guruh, BULK_FIELD_LIMITS.guruh) || fallbackGuruh || cleanField(body.title, BULK_FIELD_LIMITS.guruh),
      });
    });

    if (!students.length) {
      return res.status(400).json({ error: "Kamida bitta to'liq talaba qatori kerak (ism va familiya)", skipped });
    }

    const title = cleanField(body.title, BULK_FIELD_LIMITS.guruh) || students[0].guruh;
    if (!title) return res.status(400).json({ error: 'Guruh nomi majburiy' });

    const actor = req.session.admin?.username || 'admin';
    const groupKey = safeKey(`group_${title}_${Date.now()}`);
    await fb.set(`groups/${groupKey}`, {
      title,
      kurs: fallbackKurs || students[0].kurs || '',
      yonalish: fallbackYonalish || students[0].yonalish || '',
      teacherId: body.teacherId || '',
      description: cleanField(body.description, 500),
      studentCount: students.length,
      created_at: Date.now(),
      created_by: actor,
    });

    const stamp = Date.now();
    // Kichik partiyalarda yozamiz — 500 talabada ham ulanishni bo'g'maymiz
    for (let start = 0; start < students.length; start += 25) {
      const chunk = students.slice(start, start + 25);
      await Promise.all(
        chunk.map((s, offset) => {
          const studentKey = safeKey(`${s.ism}_${s.familiya}_${stamp}_${start + offset}`);
          return fb.set(`students/${studentKey}`, {
            ism: s.ism,
            familiya: s.familiya,
            kurs: s.kurs,
            guruh: s.guruh || title,
            yonalish: s.yonalish,
            group_id: groupKey,
            created_at: stamp,
            created_by: actor,
          });
        }),
      );
    }

    await logAuthEvent({
      action: AUDIT_ACTIONS.STUDENT_ADDED,
      outcome: 'success',
      actorId: actor,
      details: { action: 'group:bulk_create', groupId: groupKey, title, count: students.length, skipped: skipped.length },
    });

    res.json({ success: true, groupId: groupKey, created: students.length, skipped });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /admin/api/groups/:id — Guruhni tahrirlash (o'qituvchi biriktirish) ──
router.put('/api/groups/:id', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { id } = req.params;
    const { title, teacherId, description } = req.body;
    await fb.update(`groups/${id}`, {
      ...(title !== undefined ? { title } : {}),
      ...(teacherId !== undefined ? { teacherId } : {}),
      ...(description !== undefined ? { description } : {}),
      updated_at: Date.now(),
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /admin/api/groups/:id — Guruhni o'chirish ──
router.delete('/api/groups/:id', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { id } = req.params;
    await fb.remove(`groups/${id}`);
    // Barcha o'quvchilardan guruh_id ni tozalash
    const studentsSnap = await fb.get('students');
    if (studentsSnap.exists()) {
      const students = studentsSnap.val();
      for (const [key, s] of Object.entries(students)) {
        if (s.group_id === id) {
          await fb.update(`students/${key}`, { group_id: '' });
        }
      }
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
