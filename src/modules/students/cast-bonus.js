/**
 * Deborah — Kundalik Cast sessiyalari shohsupa (+7..+1) bonusi
 * ------------------------------------------------------------------
 * Oddiy kundalik Cast / o'yin sessiyalarida eng yuqori natija ko'rsatgan
 * Top 7 talaba avtomatik +7, +6, +5, +4, +3, +2, +1 bonus ball oladi.
 * Oraliq nazoratlarda esa bonus BERILMAYDI — u yerda faqat imtihon ballari chiqadi.
 */
import { fb } from '../../../firebase/admin.js';
import { safeKey } from '../../../utils/helpers.js';

export const CAST_PODIUM_BONUSES = [7, 6, 5, 4, 3, 2, 1];

function normAlias(s) {
  return String(s || '')
    .replace(/[‘’ʼʻ`´']/g, '')
    .toLowerCase()
    .replace(/[^a-zа-яё\u0400-\u04ff0-9\s-]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function studentMatchesAlias(student, rawAlias) {
  const q = normAlias(rawAlias);
  if (!q || !student) return false;
  const ism = normAlias(student.ism);
  const fam = normAlias(student.familiya);
  const login = normAlias(student.login);
  if (login && q === login) return true;
  if (!ism || !fam) return false;
  const direct = `${ism} ${fam}`;
  const reversed = `${fam} ${ism}`;
  if (q === direct || q === reversed) return true;
  const parts = q.split(' ').filter((t) => t.length > 1);
  if (parts.length < 2 || parts.length > 4) return false;
  return parts.every((t) => direct.includes(t));
}

/**
 * Top 7 reyting ro'yxatiga shohsupa bonus ballarini (+7..+1) belgilaydi.
 * Faqat ball > 0 bo'lgan ishtirokchilar bonus oladi.
 */
export function annotatePodiumBonuses(rankedEntries = []) {
  return (Array.isArray(rankedEntries) ? rankedEntries : [])
    .filter((e) => e && (Number(e.score) || 0) > 0)
    .slice(0, CAST_PODIUM_BONUSES.length)
    .map((e, i) => ({
      rank: Number(e.rank) || (i + 1),
      participantId: e.participantId || '',
      displayAlias: String(e.displayAlias || e.name || '—'),
      score: Number(e.score) || 0,
      bonusPoints: CAST_PODIUM_BONUSES[i] || 1,
    }));
}

/**
 * Barcha kundalik Cast sessiyalaridan yig'ilgan bonuslarni
 * `students/<sid>/bonus_points` maydoniga qayta hisoblab yozadi.
 */
export async function syncStudentCastBonuses(preloadedCastBonuses = null, preloadedStudents = null) {
  const [bonusSnap, studentsSnap] = await Promise.all([
    preloadedCastBonuses ? Promise.resolve(null) : fb.get('cast_bonus'),
    preloadedStudents ? Promise.resolve(null) : fb.get('students'),
  ]);
  const allBonuses = preloadedCastBonuses || (bonusSnap && bonusSnap.exists() ? bonusSnap.val() || {} : {});
  const students = preloadedStudents || (studentsSnap && studentsSnap.exists() ? studentsSnap.val() || {} : {});
  const totals = {};
  Object.values(allBonuses).forEach((entry) => {
    (entry && Array.isArray(entry.awards) ? entry.awards : []).forEach((a) => {
      if (!a || !a.studentId) return;
      totals[a.studentId] = (totals[a.studentId] || 0) + (Number(a.points) || 0);
    });
  });
  await Promise.all(
    Object.keys(students).map((sid) =>
      fb.update(`students/${sid}`, { bonus_points: totals[sid] || 0 }).catch(() => {})
    )
  );
  return totals;
}

/**
 * Kundalik Cast yakunida Top 7 g'olibga +7..+1 bonus yozadi va talaba ro'yxatidagi
 * ism/login mos kelsa `students/<sid>/bonus_points` ni yangilaydi.
 */
export async function awardDailyCastBonus({ sessionId, hostUsername = '', hostSafeKey = '', ranked = [] } = {}) {
  const podium = annotatePodiumBonuses(ranked);
  if (!sessionId || !podium.length) return podium;

  const [groupsSnap, studentsSnap, existingSnap] = await Promise.all([
    fb.get('groups').catch(() => null),
    fb.get('students').catch(() => null),
    fb.get('cast_bonus').catch(() => null),
  ]);
  const groups = groupsSnap && groupsSnap.exists() ? groupsSnap.val() || {} : {};
  const studentsObj = studentsSnap && studentsSnap.exists() ? studentsSnap.val() || {} : {};

  const hostGroupIds = new Set();
  if (hostUsername || hostSafeKey) {
    Object.entries(groups).forEach(([gid, g]) => {
      if (!g) return;
      if ((hostSafeKey && g.teacherId === hostSafeKey) || (hostUsername && g.teacherId === hostUsername)) {
        hostGroupIds.add(gid);
      }
    });
  }

  const allStudents = Object.entries(studentsObj)
    .filter(([, s]) => s && typeof s === 'object')
    .map(([id, s]) => ({ id, ...s }));
  const preferred = hostGroupIds.size
    ? allStudents.filter((s) => s.group_id && hostGroupIds.has(s.group_id))
    : [];

  const awards = [];
  const usedIds = new Set();
  podium.forEach((p) => {
    let matched = preferred.find((s) => !usedIds.has(s.id) && studentMatchesAlias(s, p.displayAlias))
      || allStudents.find((s) => !usedIds.has(s.id) && studentMatchesAlias(s, p.displayAlias))
      || null;
    if (matched) {
      usedIds.add(matched.id);
      p.studentId = matched.id;
    }
    awards.push({
      rank: p.rank,
      participantId: p.participantId || '',
      studentId: matched ? matched.id : '',
      name: p.displayAlias,
      score: p.score,
      points: p.bonusPoints,
    });
  });

  const recordKey = safeKey(sessionId);
  const record = {
    sessionId: String(sessionId),
    updatedAt: Date.now(),
    hostUsername: String(hostUsername || ''),
    awards,
  };
  await fb.set(`cast_bonus/${recordKey}`, record);

  const allBonuses = existingSnap && existingSnap.exists() ? existingSnap.val() || {} : {};
  allBonuses[recordKey] = record;
  if (awards.some((a) => a.studentId)) {
    await syncStudentCastBonuses(allBonuses, studentsObj).catch(() => {});
  }
  return podium;
}

export default {
  CAST_PODIUM_BONUSES,
  annotatePodiumBonuses,
  syncStudentCastBonuses,
  awardDailyCastBonus,
};
