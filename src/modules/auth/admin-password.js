/**
 * Deborah — Admin (super-admin) parolini saqlash
 * ------------------------------------------------------------------
 * ADMIN_PASS env'dan keladi; ammo admin profilidan parolni almashtirish
 * uchun argon2 hash DB'da saqlanadi (settings/admin_security/password_hash).
 * Mavjud bo'lsa — login/reauth shu hash'ni tekshiradi, aks holda env'ga
 * qaytadi (timing-safe). Shu bilan eski o'rnatishlar buzilmaydi.
 *
 * @module admin-password
 */
import crypto from 'node:crypto';
import { fb } from '../../../firebase/admin.js';
import { hashPassword, verifyPassword } from '../../../utils/helpers.js';
import CONFIG from '../../config/env.js';

const HASH_PATH = 'settings/admin_security/password_hash';
const UPDATED_PATH = 'settings/admin_security/password_updated_at';

/** DB'dagi custom hash (bo'lmasa null). Xato bo'lsa — null (env fallback). */
export async function getAdminPasswordHash() {
  try {
    const snap = await fb.get(HASH_PATH);
    return snap && snap.exists() ? snap.val() : null;
  } catch (_) {
    return null;
  }
}

/** Parolni tekshirish: avval DB hash, keyin env (timing-safe). */
export async function verifyAdminPassword(plain) {
  if (typeof plain !== 'string' || plain.length === 0) return false;
  const hash = await getAdminPasswordHash();
  if (hash) return verifyPassword(plain, hash);

  const a = Buffer.from(plain);
  const b = Buffer.from(String(CONFIG.ADMIN_PASS || ''));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Yangi parolni argon2id hash sifatida saqlash. */
export async function setAdminPassword(plain) {
  const hash = await hashPassword(plain);
  await fb.set(HASH_PATH, hash);
  await fb.set(UPDATED_PATH, Date.now());
  return true;
}

/** Profil UI uchun holat ma'lumoti (hash hech qachon chiqmaydi). */
export async function getAdminPasswordInfo() {
  const hash = await getAdminPasswordHash();
  let updatedAt = null;
  if (hash) {
    try {
      const snap = await fb.get(UPDATED_PATH);
      updatedAt = snap && snap.exists() ? snap.val() : null;
    } catch (_) {}
  }
  return { custom: Boolean(hash), updatedAt };
}
