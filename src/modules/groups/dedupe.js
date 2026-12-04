/**
 * Guruh nomlari va takroriy guruhlarni birlashtirish.
 *
 * Qoida (user qarori): guruh nomida faqat raqam va harflar muhim —
 * "II-82", "II82", "82II" bir xil guruh; "21-A" va "21-B" boshqa guruh.
 * Ajratuvchilar, registr va tokenlar tartibi ahamiyatsiz.
 */

import { fb } from '../../../firebase/admin.js';
import { AUDIT_ACTIONS, logAuthEvent } from '../auth/audit.js';

const GURUH_MAX = 80;

function cleanName(value) {
  return String(value == null ? '' : value).trim().replace(/\s+/g, ' ').slice(0, GURUH_MAX);
}

/** "II-82" | "II82" | "82II" → "82|ii" */
export function normalizeGroupKey(name) {
  const raw = cleanName(name).toLowerCase();
  if (!raw) return '';
  const tokens = raw.match(/[0-9]+|[a-z\u0430-\u044f\u0451]+/g) || [];
  if (!tokens.length) return '';
  return [...new Set(tokens)].sort().join('|');
}

async function syncGroupCount(groupId) {
  if (!groupId) return;
  try {
    const [studentsSnap, groupSnap] = await Promise.all([fb.get('students'), fb.get(`groups/${groupId}`)]);
    if (!groupSnap.exists()) return;
    const students = studentsSnap.exists() ? studentsSnap.val() : {};
    const count = Object.values(students).filter((s) => s && s.group_id === groupId).length;
    await fb.update(`groups/${groupId}`, { studentCount: count });
  } catch (_) { /* fail-soft */ }
}

/**
 * Bir xil normallashtirilgan nomli guruhlarni birlashtiradi.
 * Kanonik guruh — eng ko'p talabali, teng bo'lsa eng eski. Talabalar
 * kanonikka ko'chiriladi, bo'sh maydonlar to'ldiriladi, ortiqchasi o'chadi.
 * Idempotent: takroriy chaqiruv hech narsani o'zgartirmaydi.
 */
export async function mergeDuplicateGroups(actor = 'system') {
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
