/**
 * Ommaviy testlar ko'rinishi (Role-scoped Public Test Visibility)
 * -------------------------------------------------------------------
 * Qoida:
 *  - O'qituvchi / admin ommaviy qilgan test (`publicScope: 'teacher'`)
 *    FAQAT o'qituvchilar / adminlarga ko'rinadi (talabalarga mutlaqo yopiq).
 *  - Talaba ommaviy qilgan test (`publicScope: 'student'`)
 *    FAQAT talabalarga ko'rinadi (ustozlarga va oraliq nazoratga chiqmaydi).
 */

import { fb } from '../../../firebase/admin.js';

const TEACHER_SIDE_ROLES = new Set(['teacher', 'admin', 'board', 'proctor', 'marker']);

/**
 * Foydalanuvchi roliga mos ommaviy doirani aniqlaydi.
 * @param {string|null|undefined} role
 * @returns {'teacher'|'student'}
 */
export function publicScopeForRole(role) {
  const r = String(role || '').trim().toLowerCase();
  return TEACHER_SIDE_ROLES.has(r) ? 'teacher' : 'student';
}

/**
 * `public_tests/{globalKey}` yozuvining muallif doirasini aniqlaydi.
 * Eski yozuvlarda `publicScope` / `authorRole` bo'lmasa `users/{authorUid}/role` dan o'qiydi.
 * @param {object} meta
 * @param {Map<string, string>} [usersCache]
 * @returns {Promise<'teacher'|'student'>}
 */
export async function resolvePublicScope(meta, usersCache = new Map()) {
  if (!meta || typeof meta !== 'object') return 'student';
  if (meta.publicScope === 'teacher' || meta.publicScope === 'student') {
    return meta.publicScope;
  }
  if (meta.authorRole) {
    return publicScopeForRole(meta.authorRole);
  }
  const uid = String(meta.authorUid || '').trim();
  if (!uid || !/^[A-Za-z0-9_.-]{1,128}$/.test(uid) || uid.includes('..')) {
    return 'student';
  }
  if (usersCache.has(uid)) {
    return publicScopeForRole(usersCache.get(uid));
  }
  let role = 'student';
  try {
    const rSnap = await fb.get(`users/${uid}/role`);
    if (rSnap.exists() && rSnap.val()) role = String(rSnap.val());
  } catch (_) {}
  usersCache.set(uid, role);
  return publicScopeForRole(role);
}

/**
 * Ko'ruvchi roli berilgan ommaviy testni ko'rish huquqiga egami?
 * @param {string|null|undefined} viewerRole
 * @param {object} meta
 * @param {Map<string, string>} [usersCache]
 * @returns {Promise<boolean>}
 */
export async function canViewerSeePublicTest(viewerRole, meta, usersCache = new Map()) {
  const viewerScope = publicScopeForRole(viewerRole);
  const testScope = await resolvePublicScope(meta, usersCache);
  return viewerScope === testScope;
}

/**
 * Ko'ruvchi roliga mos barcha ommaviy testlarni qaytaradi.
 * @param {object|null} viewer
 * @param {{ excludeSelf?: boolean }} [opts]
 * @returns {Promise<Array<object>>}
 */
export async function listAccessiblePublicTests(viewer, { excludeSelf = false } = {}) {
  if (!viewer || viewer.role === 'teacher_pending' || viewer.role === 'teacher_rejected') {
    return [];
  }
  const viewerScope = publicScopeForRole(viewer.role);
  if (!viewerScope) return [];

  const pubSnap = await fb.get('public_tests');
  if (!pubSnap.exists()) return [];
  const raw = pubSnap.val() || {};
  const viewerUid = viewer.safeKey || '';
  const entries = Object.entries(raw).filter(([, meta]) => {
    if (!meta || typeof meta !== 'object') return false;
    if (excludeSelf && viewerUid && meta.authorUid === viewerUid) return false;
    return true;
  });

  // Eski yozuvlarda `publicScope` / `authorRole` bo'lmasa muallif rolini parallel yuklaymiz
  const usersCache = new Map();
  const missingUids = [...new Set(
    entries
      .map(([, meta]) => {
        if (meta.publicScope === 'teacher' || meta.publicScope === 'student' || meta.authorRole) return '';
        const uid = String(meta.authorUid || '').trim();
        return uid && /^[A-Za-z0-9_.-]{1,128}$/.test(uid) && !uid.includes('..') ? uid : '';
      })
      .filter(Boolean)
  )];
  if (missingUids.length) {
    await Promise.all(missingUids.map(async (uid) => {
      let role = 'student';
      try {
        const rSnap = await fb.get(`users/${uid}/role`);
        if (rSnap.exists() && rSnap.val()) role = String(rSnap.val());
      } catch (_) {}
      usersCache.set(uid, role);
    }));
  }

  const list = [];
  for (const [globalKey, meta] of entries) {
    const scope = await resolvePublicScope(meta, usersCache);
    if (scope !== viewerScope) continue;
    list.push({
      globalKey,
      ...meta,
      publicScope: scope,
    });
  }
  return list;
}

/**
 * Kalit (va ixtiyoriy authorUid) bo'yicha ommaviy testni topadi, rolni tekshiradi
 * hamda muallif bazasida `isPublic === true` ekanini tasdiqlaydi.
 * @param {object|null} viewer
 * @param {string} testKey
 * @param {{ authorUid?: string }} [opts]
 * @returns {Promise<{ownerUid:string, testKey:string, meta:object, test:object, publicScope:'teacher'|'student'}|null>}
 */
export async function findAccessiblePublicTest(viewer, testKey, { authorUid = '' } = {}) {
  const key = String(testKey || '').trim();
  if (!key || !/^[A-Za-z0-9_.-]{1,120}$/.test(key) || key.includes('..')) return null;

  const owner = String(authorUid || '').trim();
  const validOwner = !!owner && /^[A-Za-z0-9_.-]{1,128}$/.test(owner) && !owner.includes('..');
  const viewerRole = viewer?.role || 'student';
  const usersCache = new Map();

  const tryCandidate = async (meta) => {
    if (!meta || typeof meta !== 'object') return null;
    if (meta.testKey !== key) return null;
    const uid = String(meta.authorUid || '').trim();
    if (!uid || !/^[A-Za-z0-9_.-]{1,128}$/.test(uid) || uid.includes('..')) return null;
    if (!(await canViewerSeePublicTest(viewerRole, meta, usersCache))) return null;

    const testSnap = await fb.get(`users/${uid}/tests/${key}`);
    if (!testSnap.exists()) return null;
    const data = testSnap.val();
    if (!data || data.isPublic !== true) return null;

    const scope = await resolvePublicScope(meta, usersCache);
    return {
      ownerUid: uid,
      testKey: key,
      meta,
      test: data,
      publicScope: scope,
    };
  };

  if (validOwner) {
    const exactSnap = await fb.get(`public_tests/${owner}__${key}`);
    if (exactSnap.exists()) {
      return await tryCandidate(exactSnap.val());
    }
    return null;
  }

  const pubSnap = await fb.get('public_tests');
  if (!pubSnap.exists()) return null;
  for (const meta of Object.values(pubSnap.val() || {})) {
    const hit = await tryCandidate(meta);
    if (hit) return hit;
  }
  return null;
}
