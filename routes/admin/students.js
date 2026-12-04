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

// ── GET /admin/students — Talabalar va guruhlar (ikki alohida bo'lim) ──
router.get('/students', async (req, res) => {
  try {
    // Avval eski (normallashtirishdan oldin yaratilgan) takroriy guruhlarni
    // birlashtiramiz: II-82 / II82 / 82II — bitta guruh bo'lib qoladi.
    await mergeDuplicateGroups(req.session.admin?.username || 'admin').catch(() => ({}));
    const [studentsSnap, groupsSnap, usersSnap] = await Promise.all([
      fb.get('students'),
      fb.get('groups'),
      fb.get('users'),
    ]);
    const studentsObj = studentsSnap.exists() ? studentsSnap.val() : {};
    const groups = groupsSnap.exists() ? groupsSnap.val() : {};
    const users = usersSnap.exists() ? usersSnap.val() : {};

    // Ro'yxat kiritilgan tartibda: import paytida sort_order beriladi;
    // eski yozuvlarda created_at, undan keyin ism-familiya.
    const numOr = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const students = Object.entries(studentsObj)
      .map(([key, s]) => ({ id: key, ...s }))
      .sort((a, b) => numOr(a.created_at) - numOr(b.created_at)
        || numOr(a.sort_order) - numOr(b.sort_order)
        || `${a.familiya || ''} ${a.ism || ''}`.localeCompare(`${b.familiya || ''} ${b.ism || ''}`, 'uz'));

    // Guruh bo'yicha talabalar soni — guruhlar jadvali uchun
    const perGroup = {};
    students.forEach((s) => {
      if (s.group_id) perGroup[s.group_id] = (perGroup[s.group_id] || 0) + 1;
    });

    const teacherNameOf = (id) => {
      const u = id ? users[id] : null;
      return u ? (u.name || u.display_name || u.username || id) : '';
    };

    const groupsList = Object.entries(groups)
      .map(([id, g]) => ({
        id,
        title: g.title || id,
        kurs: g.kurs || '',
        yonalish: g.yonalish || '',
        teacherId: g.teacherId || '',
        teacherName: teacherNameOf(g.teacherId),
        studentCount: perGroup[id] || 0,
      }))
      .sort((a, b) => String(a.title).localeCompare(String(b.title), 'uz'));

    // Get teachers for assignment dropdown
    const teachers = Object.entries(users)
      .filter(([, u]) => u.role === 'teacher')
      .map(([key, u]) => ({ id: key, username: u.username || key, name: u.name || u.display_name || u.username || key }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'uz'));

    res.render('admin/students', {
      title: 'Talabalar va guruhlar',
      students,
      groups,
      groupsList,
      teachers,
      counts: {
        students: students.length,
        groups: groupsList.length,
        noTeacher: groupsList.filter((g) => !g.teacherId).length,
      },
      activeTab: 'students',
      csrfToken: req.session?.csrfToken || '',
    });
  } catch (err) {
    console.error('Students page error:', err);
    res.render('admin/students', {
      title: 'Talabalar va guruhlar',
      students: [],
      groups: {},
      groupsList: [],
      teachers: [],
      counts: { students: 0, groups: 0, noTeacher: 0 },
      error: err.message,
      csrfToken: '',
    });
  }
});

// ── POST /admin/api/students — Yangi talaba qo'shish (bittalab, qo'lda) ──
router.post('/api/students', requireAdminMfaStepUp, async (req, res) => {
  try {
    const body = req.body || {};
    const ism = cleanField(body.ism, BULK_FIELD_LIMITS.ism);
    const familiya = cleanField(body.familiya, BULK_FIELD_LIMITS.familiya);
    if (!ism || !familiya) return res.status(400).json({ error: 'Ism va familiya majburiy' });

    let groupId = cleanField(body.group_id, 120);
    let guruh = cleanField(body.guruh, BULK_FIELD_LIMITS.guruh);
    let kurs = cleanField(body.kurs, BULK_FIELD_LIMITS.kurs);
    let yonalish = cleanField(body.yonalish, BULK_FIELD_LIMITS.yonalish);

    // Guruh nomi kiritilgan, lekin ID tanlanmagan bo'lsa — mavjud guruhni
    // normallashtirilgan nom bo'yicha topamiz yoki yangisini yaratamiz.
    // Shu bilan "II-82", "II82", "82II" bitta guruhga tushadi.
    if (!groupId && guruh) {
      const gAlias = await findOrCreateGroup({
        title: guruh,
        kurs,
        yonalish,
        actor: req.session.admin?.username || 'admin',
      });
      groupId = gAlias.id;
      guruh = gAlias.title;
      kurs = kurs || gAlias.kurs || '';
      yonalish = yonalish || gAlias.yonalish || '';
    }

    // Guruh tanlangan bo'lsa — nomi/kurs/yo'nalish guruhdan olinadi (yagona manba)
    if (groupId) {
      const gSnap = await fb.get(`groups/${groupId}`);
      if (gSnap.exists()) {
        const g = gSnap.val() || {};
        guruh = g.title || guruh;
        kurs = kurs || g.kurs || '';
        yonalish = yonalish || g.yonalish || '';
      }
    }

    const now = Date.now();
    const studentKey = safeKey(`${ism}_${familiya}_${now}`);
    await fb.set(`students/${studentKey}`, {
      ism,
      familiya,
      kurs,
      guruh,
      yonalish,
      group_id: groupId,
      sort_order: now,
      created_at: now,
      created_by: req.session.admin?.username || 'admin',
    });

    if (groupId) await syncGroupCount(groupId);

    await logAuthEvent({
      action: AUDIT_ACTIONS.STUDENT_ADDED,
      outcome: 'success',
      actorId: req.session.admin?.username || 'admin',
      details: { studentId: studentKey, ism, familiya, kurs, guruh, yonalish, group_id: groupId },
    });

    res.json({ success: true, studentId: studentKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Guruhdagi talabalar sonini qayta hisoblab yozadi. */
async function syncGroupCount(groupId) {
  if (!groupId) return;
  try {
    const [studentsSnap, groupSnap] = await Promise.all([fb.get('students'), fb.get(`groups/${groupId}`)]);
    if (!groupSnap.exists()) return;
    const students = studentsSnap.exists() ? studentsSnap.val() : {};
    const count = Object.values(students).filter((s) => s && s.group_id === groupId).length;
    await fb.update(`groups/${groupId}`, { studentCount: count });
  } catch (_) { /* fail-soft — ro'yxat baribir to'g'ri */ }
}

// ── POST /admin/api/students/bulk — Excel/qo'lda ro'yxatni import qilish ──
// Guruhlar varaqdagi «Guruh» ustuni bo'yicha topiladi; yo'q bo'lsa yaratiladi.
router.post('/api/students/bulk', requireAdminMfaStepUp, async (req, res) => {
  try {
    const body = req.body || {};
    const rawStudents = Array.isArray(body.students) ? body.students : null;
    if (!rawStudents) return res.status(400).json({ error: "Talabalar ro'yxati yuborilmadi" });
    if (rawStudents.length > BULK_MAX_STUDENTS) {
      return res.status(400).json({ error: `Bir importda ${BULK_MAX_STUDENTS} tadan ortiq talaba qo'shib bo'lmaydi` });
    }

    const fallbackGuruh = cleanField(body.guruh, BULK_FIELD_LIMITS.guruh);
    const students = [];
    const skipped = [];
    let sortOrder = 0;
    rawStudents.forEach((row, index) => {
      const ism = cleanField(row?.ism, BULK_FIELD_LIMITS.ism);
      const familiya = cleanField(row?.familiya, BULK_FIELD_LIMITS.familiya);
      if (!ism && !familiya) return; // bo'sh qator
      if (!ism || !familiya) {
        skipped.push({ row: index + 1, reason: 'ism_va_familiya_majburiy' });
        return;
      }
      students.push({
        ism,
        familiya,
        kurs: cleanField(row?.kurs, BULK_FIELD_LIMITS.kurs),
        yonalish: cleanField(row?.yonalish, BULK_FIELD_LIMITS.yonalish),
        guruh: cleanField(row?.guruh, BULK_FIELD_LIMITS.guruh) || fallbackGuruh,
        sort_order: sortOrder++,
      });
    });

    if (!students.length) {
      return res.status(400).json({ error: "Kamida bitta to'liq talaba qatori kerak (ism va familiya)", skipped });
    }

    const actor = req.session.admin?.username || 'admin';
    const stamp = Date.now();

    // Mavjud guruhlarni NORMALLASHTIRILGAN nom bo'yicha indekslaymiz:
    // "II-82", "II82" va "82II" — bitta guruh (raqam + harflar tartibi muhim emas).
    const groupsSnap = await fb.get('groups');
    const groups = groupsSnap.exists() ? groupsSnap.val() : {};
    const byKey = new Map();
    Object.entries(groups).forEach(([id, g]) => {
      const key = normalizeGroupKey(g?.title || id);
      if (key && !byKey.has(key)) byKey.set(key, { id, title: cleanField(g?.title || id, BULK_FIELD_LIMITS.guruh) });
    });
    const createdGroups = [];
    let gi = 0;

    for (const s of students) {
      if (!s.guruh) { s.group_id = ''; continue; }
      const key = normalizeGroupKey(s.guruh);
      let hit = key ? byKey.get(key) : null;
      if (!hit) {
        const gid = safeKey(`group_${s.guruh}_${stamp}_${gi++}`);
        await fb.set(`groups/${gid}`, {
          title: s.guruh,
          kurs: s.kurs || '',
          yonalish: s.yonalish || '',
          teacherId: '',
          studentCount: 0,
          created_at: stamp,
          created_by: actor,
        });
        hit = { id: gid, title: s.guruh };
        if (key) byKey.set(key, hit);
        createdGroups.push(s.guruh);
      }
      s.group_id = hit.id;
      // Bitta guruh ichida nom bir xil yozilishda saqlanadi (kanonik nom).
      s.guruh = hit.title;
    }

    // Kichik partiyalarda yozamiz
    for (let start = 0; start < students.length; start += 25) {
      const chunk = students.slice(start, start + 25);
      await Promise.all(
        chunk.map((s, offset) => {
          const studentKey = safeKey(`${s.ism}_${s.familiya}_${stamp}_${start + offset}`);
          return fb.set(`students/${studentKey}`, {
            ism: s.ism,
            familiya: s.familiya,
            kurs: s.kurs,
            guruh: s.guruh,
            yonalish: s.yonalish,
            group_id: s.group_id,
            sort_order: s.sort_order,
            created_at: stamp,
            created_by: actor,
          });
        })
      );
    }

    // Tegilgan guruhlarda talabalar sonini yangilaymiz
    const touched = [...new Set(students.map((s) => s.group_id).filter(Boolean))];
    await Promise.all(touched.map((gid) => syncGroupCount(gid)));

    await logAuthEvent({
      action: AUDIT_ACTIONS.STUDENT_ADDED,
      outcome: 'success',
      actorId: actor,
      details: { action: 'students:bulk_import', count: students.length, groupsCreated: createdGroups.length, skipped: skipped.length },
    });

    res.json({ success: true, created: students.length, groupsCreated: createdGroups, skipped });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /admin/api/students/:id — Talabani o'chirish ──
router.delete('/api/students/:id', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { id } = req.params;
    const snap = await fb.get(`students/${id}`).catch(() => null);
    const groupId = snap && snap.exists() ? (snap.val() || {}).group_id : '';
    await fb.remove(`students/${id}`);
    if (groupId) await syncGroupCount(groupId);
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

// ── Guruh nomini normallashtirish ──
// "II-82", "II82", "82II" → bir xil kalit ("82|ii"); "21-A" va "21-B" →
// har xil. Guruhning o'zi va harflari tartibi muhim emas, ajratuvchilar ham.
function normalizeGroupKey(name) {
  const raw = cleanField(name, BULK_FIELD_LIMITS.guruh).toLowerCase();
  if (!raw) return '';
  const tokens = raw.match(/[0-9]+|[a-z\u0430-\u044f\u0451]+/g) || [];
  if (!tokens.length) return '';
  return [...new Set(tokens)].sort().join('|');
}

/**
 * Guruhni normallashtirilgan nom bo'yicha topadi; topilmasa yaratadi.
 * Bo'sh maydonlarni (kurs/yo'nalish/o'qituvchi) to'ldiradi, mavjudini buzmaydi.
 */
async function findOrCreateGroup({ title, kurs = '', yonalish = '', teacherId = '', actor = 'admin' }) {
  const name = cleanField(title, BULK_FIELD_LIMITS.guruh);
  if (!name) return { id: '', title: '', kurs: '', yonalish: '', created: false };
  const snap = await fb.get('groups');
  const groups = snap.exists() ? snap.val() : {};
  const key = normalizeGroupKey(name);
  const hit = key
    ? Object.entries(groups).find(([id, g]) => normalizeGroupKey(g?.title || id) === key)
    : null;

  if (hit) {
    const [id, g] = hit;
    const patch = {};
    if (!g.teacherId && teacherId) patch.teacherId = teacherId;
    if (!g.kurs && kurs) patch.kurs = kurs;
    if (!g.yonalish && yonalish) patch.yonalish = yonalish;
    if (Object.keys(patch).length) {
      await fb.update(`groups/${id}`, patch).catch(() => {});
    }
    return {
      id,
      title: g.title || id,
      kurs: g.kurs || kurs,
      yonalish: g.yonalish || yonalish,
      created: false,
    };
  }

  const groupKey = safeKey(`group_${name}_${Date.now()}`);
  await fb.set(`groups/${groupKey}`, {
    title: name,
    kurs,
    yonalish,
    teacherId,
    studentCount: 0,
    created_at: Date.now(),
    created_by: actor,
  });
  return { id: groupKey, title: name, kurs, yonalish, created: true };
}

/**
 * Bir xil normallashtirilgan nomli guruhlarni birlashtiradi.
 * Kanonik guruh — eng ko'p talabali, teng bo'lsa eng eski. Talabalar
 * kanonikka ko'chiriladi, bo'sh maydonlar to'ldiriladi, ortiqchasi o'chadi.
 * Idempotent: takroriy chaqiruv hech narsani o'zgartirmaydi.
 */
async function mergeDuplicateGroups(actor = 'admin') {
  const [groupsSnap, studentsSnap] = await Promise.all([fb.get('groups'), fb.get('students')]);
  if (!groupsSnap.exists()) return { merged: 0, removed: 0 };
  const groups = groupsSnap.val() || {};
  const students = studentsSnap.exists() ? studentsSnap.val() || {} : {};

  const buckets = new Map();
  Object.entries(groups).forEach(([id, g]) => {
    const key = normalizeGroupKey(g?.title || id);
    if (!key) return;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push([id, g || {}]);
  });

  let merged = 0;
  let removed = 0;
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const countOf = (id) => Object.values(students).filter((s) => s && s.group_id === id).length;
    list.sort((a, b) => countOf(b[0]) - countOf(a[0]) || (Number(a[1].created_at) || 0) - (Number(b[1].created_at) || 0));
    const [canonId, canon] = list[0];
    const patch = {};
    for (const [dupId, dup] of list.slice(1)) {
      if (!canon.teacherId && dup.teacherId) { canon.teacherId = dup.teacherId; patch.teacherId = dup.teacherId; }
      if (!canon.kurs && dup.kurs) { canon.kurs = dup.kurs; patch.kurs = dup.kurs; }
      if (!canon.yonalish && dup.yonalish) { canon.yonalish = dup.yonalish; patch.yonalish = dup.yonalish; }
      for (const [sid, s] of Object.entries(students)) {
        if (s && s.group_id === dupId) {
          await fb.update(`students/${sid}`, { group_id: canonId, guruh: canon.title || canonId });
          s.group_id = canonId;
          s.guruh = canon.title || canonId;
        }
      }
      await fb.remove(`groups/${dupId}`);
      removed += 1;
    }
    if (Object.keys(patch).length) await fb.update(`groups/${canonId}`, patch);
    await syncGroupCount(canonId);
    merged += 1;
  }
  if (removed) {
    await logAuthEvent({
      action: AUDIT_ACTIONS.STUDENT_ADDED,
      outcome: 'success',
      actorId: actor,
      details: { action: 'groups:merge_duplicates', groupsMerged: merged, removed },
    }).catch(() => {});
  }
  return { merged, removed };
}

// ── POST /admin/api/groups — Yangi guruh yaratish (o'qituvchi biriktirish bilan) ──
// Takroriy nom (II-82 / II82 / 82II) — yangi guruh yaratmaydi, mavjudini qaytaradi.
router.post('/api/groups', requireAdminMfaStepUp, async (req, res) => {
  try {
    const { title, teacherId, description } = req.body;
    if (!title) return res.status(400).json({ error: 'Guruh nomi majburiy' });
    const actor = req.session.admin?.username || 'admin';
    const g = await findOrCreateGroup({ title, teacherId: teacherId || '', actor });
    if (!g.id) return res.status(400).json({ error: 'Guruh nomi majburiy' });
    if (!g.created && description) {
      await fb.update(`groups/${g.id}`, { description: cleanField(description, 500) }).catch(() => {});
    }
    await logAuthEvent({
      action: AUDIT_ACTIONS.STUDENT_ADDED,
      outcome: 'success',
      actorId: actor,
      details: { action: g.created ? 'group:create' : 'group:reuse', groupId: g.id, title: g.title, teacherId },
    });
    res.json({
      success: true,
      groupId: g.id,
      title: g.title,
      existing: !g.created,
      message: g.created ? undefined : `Bu guruh allaqachon mavjud: ${g.title}`,
    });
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
    const g = await findOrCreateGroup({
      title,
      kurs: fallbackKurs || students[0].kurs || '',
      yonalish: fallbackYonalish || students[0].yonalish || '',
      teacherId: body.teacherId || '',
      actor,
    });
    if (!g.id) return res.status(400).json({ error: 'Guruh nomi majburiy' });
    const groupKey = g.id;
    if (cleanField(body.description, 500)) {
      await fb.update(`groups/${groupKey}`, { description: cleanField(body.description, 500) }).catch(() => {});
    }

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
            guruh: s.guruh || g.title || title,
            yonalish: s.yonalish,
            group_id: groupKey,
            sort_order: s.sort_order,
            created_at: stamp,
            created_by: actor,
          });
        }),
      );
    }

    await syncGroupCount(groupKey);

    await logAuthEvent({
      action: AUDIT_ACTIONS.STUDENT_ADDED,
      outcome: 'success',
      actorId: actor,
      details: { action: g.created ? 'group:bulk_create' : 'group:bulk_append', groupId: groupKey, title: g.title || title, count: students.length, skipped: skipped.length },
    });

    res.json({ success: true, groupId: groupKey, title: g.title || title, existing: !g.created, created: students.length, skipped });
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
