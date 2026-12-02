/**
 * Deborah — Teacher Invite / Promo Code Service
 * -------------------------------------------------------------------
 * Admin o'qituvchilar uchun bir martalik taklif kodlarini yaratadi,
 * holatini (Faol / Nofaol) almashtiradi va ro'yxatini kuzatadi.
 *
 * Qoidalar:
 *   - Kodlar HECH QACHON o'chirilmaydi (delete funksiyasi yo'q).
 *   - Faqat `used` (Ishlatildi / Ishlatilmadi) va `active` (Faol / Nofaol) kuzatiladi.
 *   - Allaqachon ishlatilgan kodni qayta faollashtirish/o'chirish mumkin emas.
 *   - `teacher_invites/{codeKey}` ostida saqlanadi.
 */

import crypto from 'crypto';
import { fb, USE_REAL_FIREBASE } from '../../../firebase/admin.js';
import { safeKey } from '../../../utils/helpers.js';
import { AUDIT_ACTIONS, logAuthEvent } from './audit.js';

export const TEACHER_INVITES_ROOT = 'teacher_invites';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * Taklif kodini normallashtiradi (bo'shliqlarsiz, katta harflar).
 * @param {string} raw
 * @returns {string|null}
 */
export function normalizeInviteCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9-]{6,32}$/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Kriptografik tasodifiy taklif kodi generatsiya qiladi: USTOZ-XXXX-XXXX.
 * @returns {string}
 */
export function generateInviteCodeString() {
  const bytes = crypto.randomBytes(8);
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 4; i++) {
    part1 += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    part2 += CODE_ALPHABET[bytes[i + 4] % CODE_ALPHABET.length];
  }
  return `USTOZ-${part1}-${part2}`;
}

/**
 * Yangi taklif kodi yaratadi (admin).
 * @param {{ createdBy?: string, note?: string }} [opts]
 * @returns {Promise<{ ok: true, invite: object } | { ok: false, error: string }>}
 */
export async function createTeacherInvite({ createdBy = 'admin', note = '' } = {}) {
  const cleanNote = String(note || '').trim().slice(0, 120);
  const actor = String(createdBy || 'admin').trim() || 'admin';

  let code = null;
  let codeKey = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = generateInviteCodeString();
    const key = safeKey(candidate);
    if (!key) continue;
    const existing = await fb.get(`${TEACHER_INVITES_ROOT}/${key}`);
    if (!existing.exists()) {
      code = candidate;
      codeKey = key;
      break;
    }
  }

  if (!code || !codeKey) {
    return { ok: false, error: 'code_generation_failed' };
  }

  const now = Date.now();
  const invite = {
    code,
    note: cleanNote,
    active: true,
    used: false,
    createdAt: now,
    createdBy: actor,
    updatedAt: now,
    updatedBy: null,
    usedAt: null,
    usedBy: null,
    usedByUserKey: null,
    usedByName: null,
    usedByEmail: null,
  };

  await fb.set(`${TEACHER_INVITES_ROOT}/${codeKey}`, invite);

  logAuthEvent({
    action: AUDIT_ACTIONS.ADMIN_ACTION,
    outcome: 'success',
    method: 'admin',
    actorId: actor,
    details: { op: 'teacher_invite_create', inviteId: code, note: cleanNote },
  }).catch(() => {});

  return { ok: true, invite };
}

/**
 * Barcha taklif kodlarini va statistikani qaytaradi (eng yangilari birinchi).
 * @returns {Promise<{ invites: object[], stats: { total: number, activeUnused: number, inactiveUnused: number, used: number } }>}
 */
export async function listTeacherInvites() {
  const snap = await fb.get(TEACHER_INVITES_ROOT);
  const raw = snap.exists() ? (snap.val() || {}) : {};
  const invites = Object.values(raw)
    .filter((item) => item && typeof item === 'object' && item.code)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

  let activeUnused = 0;
  let inactiveUnused = 0;
  let used = 0;

  for (const inv of invites) {
    if (inv.used) {
      used++;
    } else if (inv.active) {
      activeUnused++;
    } else {
      inactiveUnused++;
    }
  }

  return {
    invites,
    stats: {
      total: invites.length,
      activeUnused,
      inactiveUnused,
      used,
    },
  };
}

/**
 * Ishlatilmagan taklif kodini faol/nofaol holatga o'tkazadi.
 * @param {{ code: string, active: boolean, by?: string }} opts
 * @returns {Promise<{ ok: true, invite: object } | { ok: false, error: string }>}
 */
export async function toggleTeacherInviteActive({ code, active, by = 'admin' }) {
  const norm = normalizeInviteCode(code);
  if (!norm) return { ok: false, error: 'not_found' };
  const codeKey = safeKey(norm);
  const path = `${TEACHER_INVITES_ROOT}/${codeKey}`;
  const snap = await fb.get(path);
  if (!snap.exists()) return { ok: false, error: 'not_found' };

  const cur = snap.val();
  if (!cur || typeof cur !== 'object') return { ok: false, error: 'not_found' };
  if (cur.used === true) return { ok: false, error: 'already_used' };

  const nextActive = Boolean(active);
  const actor = String(by || 'admin').trim() || 'admin';
  const now = Date.now();
  const updated = {
    ...cur,
    active: nextActive,
    updatedAt: now,
    updatedBy: actor,
  };

  await fb.set(path, updated);

  logAuthEvent({
    action: AUDIT_ACTIONS.ADMIN_ACTION,
    outcome: 'success',
    method: 'admin',
    actorId: actor,
    details: { op: 'teacher_invite_toggle', inviteId: norm, active: nextActive },
  }).catch(() => {});

  return { ok: true, invite: updated };
}

/**
 * Taklif kodini o'qib, yaroqliligini tekshiradi (holatni o'zgartirmasdan).
 * @param {string} rawCode
 * @returns {Promise<{ ok: true, invite: object } | { ok: false, error: 'invalid_code' | 'already_used' | 'inactive_code' }>}
 */
export async function validateTeacherInvite(rawCode) {
  const norm = normalizeInviteCode(rawCode);
  if (!norm) return { ok: false, error: 'invalid_code' };

  const codeKey = safeKey(norm);
  const snap = await fb.get(`${TEACHER_INVITES_ROOT}/${codeKey}`);
  if (!snap.exists()) return { ok: false, error: 'invalid_code' };

  const invite = snap.val();
  if (!invite || typeof invite !== 'object') return { ok: false, error: 'invalid_code' };
  if (invite.used === true) return { ok: false, error: 'already_used' };
  if (invite.active !== true) return { ok: false, error: 'inactive_code' };

  return { ok: true, invite };
}

/**
 * Taklif kodini atomik tarzda ishlatilgan deb belgilaydi.
 * @param {{ rawCode: string, userKey: string, username: string, name?: string, email?: string }} opts
 * @returns {Promise<{ ok: true, invite: object } | { ok: false, error: 'invalid_code' | 'already_used' | 'inactive_code' }>}
 */
export async function redeemTeacherInvite({ rawCode, userKey, username, name = '', email = '' }) {
  const norm = normalizeInviteCode(rawCode);
  if (!norm) return { ok: false, error: 'invalid_code' };

  const codeKey = safeKey(norm);
  const path = `${TEACHER_INVITES_ROOT}/${codeKey}`;
  const preSnap = await fb.get(path);
  if (!preSnap.exists()) return { ok: false, error: 'invalid_code' };

  const pre = preSnap.val();
  if (!pre || typeof pre !== 'object') return { ok: false, error: 'invalid_code' };
  if (pre.used === true) return { ok: false, error: 'already_used' };
  if (pre.active !== true) return { ok: false, error: 'inactive_code' };

  const now = Date.now();
  const cleanUserKey = safeKey(userKey);
  const txRes = await fb.transaction(path, (cur) => {
    const base = cur || (USE_REAL_FIREBASE ? pre : null);
    if (!base || typeof base !== 'object') return undefined;
    if (base.used === true || base.active !== true) return undefined;
    return {
      ...base,
      used: true,
      active: false,
      usedAt: now,
      usedBy: String(username || ''),
      usedByUserKey: cleanUserKey,
      usedByName: String(name || '').trim().slice(0, 100),
      usedByEmail: String(email || '').trim().slice(0, 120),
      updatedAt: now,
    };
  });

  if (!txRes || !txRes.committed || !txRes.value) {
    const afterSnap = await fb.get(path);
    const after = afterSnap.exists() ? afterSnap.val() : null;
    if (!after) return { ok: false, error: 'invalid_code' };
    if (after.used === true) return { ok: false, error: 'already_used' };
    return { ok: false, error: 'inactive_code' };
  }

  logAuthEvent({
    action: AUDIT_ACTIONS.ADMIN_ACTION,
    outcome: 'success',
    method: 'invite',
    actorId: cleanUserKey,
    details: { op: 'teacher_invite_redeem', inviteId: norm, username: String(username || '') },
  }).catch(() => {});

  return { ok: true, invite: txRes.value };
}
