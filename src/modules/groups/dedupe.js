/**
 * Guruh nomlari, takroriy guruhlarni birlashtirish va noto'g'ri biriktirilgan
 * talabalarni o'z haqiqiy guruhiga ajratish (reconcile).
 *
 * Qoida (user qarori): guruh nomida faqat raqam va harflar muhim —
 * "II-82", "II82", "82-II" bir xil guruh; "81-II", "82-II", "83-II", "84-II"
 * esa 4 ta ALOHIDA guruh! Ajratuvchilar, registr va tokenlar tartibi ahamiyatsiz.
 */

import { fb } from '../../../firebase/admin.js';
import { safeKey } from '../../../utils/helpers.js';
import { AUDIT_ACTIONS, logAuthEvent } from '../auth/audit.js';

const GURUH_MAX = 80;
const FIELD_MAX = 160;

function cleanName(value, max = GURUH_MAX) {
  return String(value == null ? '' : value).trim().replace(/\s+/g, ' ').slice(0, max);
}

/** "II-82" | "II82" | "82-II" → "82|ii" ("2-2-A" → "2|2|a" !== "2|a") */
export function normalizeGroupKey(name) {
  const raw = cleanName(name).toLowerCase();
  if (!raw) return '';
  const tokens = raw.match(/[0-9]+|[a-z\u0430-\u044f\u0451]+/g) || [];
  if (!tokens.length) return '';
  return tokens.slice().sort().join('|');
}

/**
 * 1) Bir xil normallashtirilgan nomli takror guruhlarni kanonik guruhga birlashtiradi.
 * 2) Har bir talabaning `s.guruh` maydonini tekshiradi: agar talaba `s.guruh = "84-II"`
 *    bo'la turib `s.group_id` boshqa guruhga (masalan `"82-II"`) ulanib qolgan bo'lsa
 *    yoki `"84-II"` guruhi hali `groups` ichida yaratilmagan bo'lsa — `"84-II"` guruhini
 *    avtomatik yaratadi va talabani o'z haqiqiy guruhiga o'tkazadi!
 * 3) Barcha guruhlardagi `studentCount` qiymatini haqiqiy talabalar soniga tenglashtiradi.
 *
 * Idempotent: hammasi joyida bo'lsa hech qanday yozuv bajarmaydi.
 */
export async function mergeDuplicateGroups(actor = 'system') {
  const [groupsSnap, studentsSnap, midtermsSnap, attemptsSnap] = await Promise.all([
    fb.get('groups'),
    fb.get('students'),
    fb.get('midterms').catch(() => null),
    fb.get('midterm_attempts').catch(() => null),
  ]);

  const groups = groupsSnap.exists() ? (groupsSnap.val() || {}) : {};
  const students = studentsSnap.exists() ? (studentsSnap.val() || {}) : {};
  const midterms = midtermsSnap && midtermsSnap.exists() ? (midtermsSnap.val() || {}) : {};
  const attempts = attemptsSnap && attemptsSnap.exists() ? (attemptsSnap.val() || {}) : {};

  if (!Object.keys(groups).length && !Object.keys(students).length) {
    return { merged: 0, removed: 0, created: 0, reassigned: 0 };
  }

  // ── 1-BOSQICH: Bir xil kalitli takror guruhlarni birlashtirish ──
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
      for (const [midId, m] of Object.entries(midterms)) {
        if (!m) continue;
        if (Array.isArray(m.groupIds) && m.groupIds.includes(dupId)) {
          const nextIds = [...new Set(m.groupIds.map((gid) => (gid === dupId ? canonId : gid)).filter(Boolean))];
          const savedMap = new Map(
            (Array.isArray(m.groups) ? m.groups : [])
              .filter((g) => g && g.id)
              .map((g) => [String(g.id), String(g.title || g.id)])
          );
          const nextGroups = nextIds.map((gid) => ({
            id: gid,
            title: gid === canonId ? (canon.title || canonId) : (groups[gid]?.title || savedMap.get(gid) || gid),
          }));
          const nextPrimaryId = nextIds[0] || canonId;
          const nextGroupTitle = nextGroups.map((g) => g.title).join(', ') || canon.title || canonId;
          await fb.update(`midterms/${midId}`, {
            groupId: nextPrimaryId,
            groupTitle: nextGroupTitle,
            groupIds: nextIds,
            groups: nextGroups,
          }).catch(() => {});
          m.groupId = nextPrimaryId;
          m.groupTitle = nextGroupTitle;
          m.groupIds = nextIds;
          m.groups = nextGroups;
        } else if (m.groupId === dupId) {
          await fb.update(`midterms/${midId}`, { groupId: canonId, groupTitle: canon.title || canonId }).catch(() => {});
          m.groupId = canonId;
          m.groupTitle = canon.title || canonId;
        }
      }
      for (const [midId, attMap] of Object.entries(attempts)) {
        for (const [tok, att] of Object.entries(attMap || {})) {
          if (att && att.groupId === dupId) {
            await fb.update(`midterm_attempts/${midId}/${tok}`, { groupId: canonId, groupTitle: canon.title || canonId }).catch(() => {});
            att.groupId = canonId;
            att.groupTitle = canon.title || canonId;
          }
        }
      }
      await fb.remove(`groups/${dupId}`);
      delete groups[dupId];
      removed += 1;
    }
    if (Object.keys(patch).length) await fb.update(`groups/${canonId}`, patch);
    merged += 1;
  }

  // ── 2-BOSQICH: Talabalarning `guruh` yozuvi bilan `group_id` mosligini tiklash ──
  // (Masalan, 81-II, 82-II, 83-II, 84-II talabalari bitta 82-II group_id ga tushib qolgan bo'lsa,
  // har bir guruh alohida yaratilib, o'z talabalari ajratib beriladi.)
  const byKey = new Map();
  Object.entries(groups).forEach(([id, g]) => {
    const k = normalizeGroupKey(g?.title || id);
    if (k && !byKey.has(k)) byKey.set(k, [id, g || {}]);
  });

  const now = Date.now();
  let created = 0;
  let reassigned = 0;
  let seq = 0;

  for (const [sid, s] of Object.entries(students)) {
    if (!s || typeof s !== 'object') continue;
    const rawGuruh = cleanName(s.guruh);
    const curGroup = s.group_id ? groups[s.group_id] : null;

    if (rawGuruh) {
      const wantKey = normalizeGroupKey(rawGuruh);
      const curKey = curGroup ? normalizeGroupKey(curGroup.title || s.group_id) : '';
      if (wantKey && wantKey !== curKey) {
        let hit = byKey.get(wantKey);
        if (!hit) {
          const newGid = safeKey(`group_${rawGuruh}_${now}_${seq++}`);
          const newDoc = {
            title: rawGuruh,
            kurs: cleanName(s.kurs, 30) || (curGroup && curGroup.kurs) || '',
            yonalish: cleanName(s.yonalish, FIELD_MAX) || (curGroup && curGroup.yonalish) || '',
            teacherId: (curGroup && curGroup.teacherId) || '',
            studentCount: 0,
            created_at: now,
            created_by: actor,
          };
          await fb.set(`groups/${newGid}`, newDoc);
          groups[newGid] = newDoc;
          hit = [newGid, newDoc];
          byKey.set(wantKey, hit);
          created += 1;
        }
        const [targetId, targetDoc] = hit;
        const canonTitle = targetDoc.title || rawGuruh;
        await fb.update(`students/${sid}`, { group_id: targetId, guruh: canonTitle });
        s.group_id = targetId;
        s.guruh = canonTitle;
        reassigned += 1;
      } else if (curGroup && curGroup.title && s.guruh !== curGroup.title) {
        await fb.update(`students/${sid}`, { guruh: curGroup.title });
        s.guruh = curGroup.title;
      }
    } else if (curGroup && curGroup.title) {
      await fb.update(`students/${sid}`, { guruh: curGroup.title });
      s.guruh = curGroup.title;
    } else if (s.group_id && !curGroup) {
      await fb.update(`students/${sid}`, { group_id: '' });
      s.group_id = '';
    }
  }

  // ── 3-BOSQICH: Barcha guruhlarda `studentCount` ni haqiqiy songa sinxronlash ──
  const counts = {};
  Object.values(students).forEach((s) => {
    if (s && s.group_id) counts[s.group_id] = (counts[s.group_id] || 0) + 1;
  });
  for (const [gid, g] of Object.entries(groups)) {
    const actual = counts[gid] || 0;
    if (Number(g?.studentCount) !== actual) {
      await fb.update(`groups/${gid}`, { studentCount: actual }).catch(() => {});
      if (g) g.studentCount = actual;
    }
  }

  if (removed || created || reassigned) {
    await logAuthEvent({
      action: AUDIT_ACTIONS.STUDENT_ADDED,
      outcome: 'success',
      actorId: actor,
      details: { action: 'groups:reconcile', groupsMerged: merged, removed, groupsCreated: created, studentsReassigned: reassigned },
    }).catch(() => {});
  }

  return { merged, removed, created, reassigned };
}
