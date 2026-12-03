/**
 * AUTH A-22 — NIST SP 800-63B-4 parol siyosati
 *
 * Qoidalar:
 *  - Min uzunlik: 8 belgi (foydalanuvchi qarori 2026-08-26 — 15 juda uzun deb bekor).
 *  - Kamida bitta harf + bitta raqam (foydalanuvchi talabi). Belgilarga boshqa
 *    cheklov YO'Q — maxsus belgi xohlagancha (NIST "shall not" bilan mos).
 *  - Max 128 belgi (OWASP ASVS) — silently truncate YO'Q, reject qilamiz.
 *  - Unicode: har Unicode code point 1 belgi (NIST) — [...s].length emas s.length.
 *  - zxcvbn (Dropbox) kuch indikatori 0-4; teacher/admin (requireStrong) uchun score >= 4.
 *  - Hints / security questions — yo'q.
 */

import zxcvbn from 'zxcvbn';

export const POLICY_MIN_LENGTH = 8; // Foydalanuvchi qarori (2026-08-26): min 8, harf+raqam
export const POLICY_MIN_LENGTH_MFA = 8; // NIST: MFA bilan
export const POLICY_MAX_LENGTH = 128; // OWASP ASVS

/**
 * Unicode code point soni (surrogate pair'lar 1 deb hisoblanadi — NIST).
 * @param {string} s
 * @returns {number}
 */
export function codePointLength(s) {
  if (!s) return 0;
  return [...s].length;
}

/**
 * zxcvbn kuch balli 0-4.
 * @param {string} password
 * @returns {number}
 */
export function passwordStrength(password) {
  if (!password) return 0;
  try {
    return zxcvbn(password).score;
  } catch {
    return 0; // fail-soft: hech qachon register'ni buzmaydi
  }
}

/**
 * Parolni siyosatga baholaydi.
 * @param {string} password
 * @param {{mfa?: boolean, requireStrong?: boolean}} opts
 *   mfa — user.twofa_enabled bo'lsa true (min 8).
 *   requireStrong — teacher/admin uchun true (zxcvbn score >= 4 SHART).
 * @returns {{ok: boolean, reason: string|null, score: number, min: number}}
 */
export function evaluatePassword(password, opts = {}) {
  const { mfa = false, requireStrong = false } = opts;
  const len = codePointLength(password || '');
  const min = mfa ? POLICY_MIN_LENGTH_MFA : POLICY_MIN_LENGTH;

  // Foydalanuvchi talabi (2026-08-26): kamida bitta harf + bitta raqam.
  // Belgilarga boshqa cheklov yo'q. zxcvbn'dan OLDIN — arzon tekshiruv.
  if (len >= min && (!/\p{L}/u.test(password) || !/\p{Nd}/u.test(password))) {
    return { ok: false, reason: 'passwordWeak', score: 0, min };
  }

  // D-33 (perf): uzunlik chegaralarini zxcvbn'dan OLDIN tekshiramiz — 128+
  // belgili parolda zxcvbn juda sekin (DoS xavfi); register/parse chegarasi
  // bor, lekin evaluatePassword to'g'ridan chaqirilganda ham himoya shart.
  if (len < min) {
    return { ok: false, reason: 'passwordMin', score: 0, min };
  }
  if (len > POLICY_MAX_LENGTH) {
    return { ok: false, reason: 'passwordMax', score: 0, min };
  }
  const score = passwordStrength(password);
  // NIST: complexity talabi yo'q — faqat uzunlik + (majburiy bo'lsa) kuch.
  // Alohida sabab kodi: 'passwordWeak' faqat harf/raqam yetishmaganda qaytadi;
  // bu yerda parol tarkibi to'g'ri, lekin zxcvbn bahosi past (juda oddiy).
  // Aks holda foydalanuvchi "harf va raqam kiriting" degan noto'g'ri xabarni
  // ko'rardi (harf va raqam bor bo'lsa ham).
  if (requireStrong && score < 4) {
    return { ok: false, reason: 'passwordStrength', score, min };
  }
  return { ok: true, reason: null, score, min };
}
