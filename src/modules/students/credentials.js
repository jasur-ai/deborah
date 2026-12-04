/**
 * Deborah — Talabalarga avto Login va Parol berish tizimi
 * ------------------------------------------------------------------
 * Qoidalar (user qarori):
 *   1) Tartib raqami (1, 2, 3, ...) guruh ichidagi ro'yxat tartibi bo'yicha olinadi.
 *   2) Login avtomatik tanlanadi: masalan, `82-II` guruhidagi 3-talaba → `s82ii_03`
 *      (guruhsiz talaba bo'lsa → `talaba_03`).
 *   3) Boshlang'ich parol — O'zbek lotin alifbosi ketma-ketligi bo'yicha
 *      tartib raqamidagi harfning 8 marta takrorlanishi:
 *        1-odam → 'a' * 8 = 'aaaaaaaa'
 *        2-odam → 'b' * 8 = 'bbbbbbbb'
 *        3-odam → 'd' * 8 = 'dddddddd'  (o'zbek alifbosida: a, b, d, e, f, ...)
 *        4-odam → 'e' * 8 = 'eeeeeeee'
 *        ...
 *   4) Talaba birinchi marta shu login + parol bilan kirganda `/user/complete-account`
 *      sahifasiga yo'naltiriladi va o'z shaxsiy Email hamda yangi Parolini kiritib oladi!
 */

import { fb } from '../../../firebase/admin.js';
import { safeKey, hashPass } from '../../../utils/helpers.js';
import { normalizeUserRecord } from '../auth/user-schema.js';

/**
 * Rasmiy o'zbek lotin alifbosining yakka harflari ketma-ketligi:
 * 1:a, 2:b, 3:d, 4:e, 5:f, 6:g, 7:h, 8:i, 9:j, 10:k, 11:l, 12:m,
 * 13:n, 14:o, 15:p, 16:q, 17:r, 18:s, 19:t, 20:u, 21:v, 22:x, 23:y, 24:z
 */
export const UZB_ALPHABET = [
  'a', 'b', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm',
  'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'x', 'y', 'z',
];

const CYR_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', ғ: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z',
  и: 'i', й: 'y', к: 'k', қ: 'q', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ў: 'o', ф: 'f', х: 'x', ҳ: 'h', ц: 's', ч: 'ch', ш: 'sh',
  ъ: '', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function asciiSlug(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  let tr = '';
  for (const ch of lower) tr += CYR_MAP[ch] !== undefined ? CYR_MAP[ch] : ch;
  return tr.replace(/[^a-z0-9]+/g, '').slice(0, 16);
}

/**
 * Tartib raqami (1-based) bo'yicha boshlang'ich 8 belgili parol:
 * 1 → 'aaaaaaaa', 2 → 'bbbbbbbb', 3 → 'dddddddd', ...
 */
export function studentInitialPassword(orderNo) {
  const n = Math.max(1, Math.floor(Number(orderNo) || 1));
  const letter = UZB_ALPHABET[(n - 1) % UZB_ALPHABET.length];
  return letter.repeat(8);
}

/**
 * Guruh nomi va tartib raqami (1-based) bo'yicha avtomatik login bazasi:
 * ('82-II', 3) → 's82ii_03'; ('', 3) → 'talaba_03'
 */
export function buildStudentLoginBase(groupTitle, orderNo) {
  const n = Math.max(1, Math.floor(Number(orderNo) || 1));
  const numStr = String(n).padStart(2, '0');
  const slug = asciiSlug(groupTitle);
  return slug ? `s${slug}_${numStr}` : `talaba_${numStr}`;
}

/** Admin va Teacher jadvallari bilan bir xil barqaror saralash. */
export function compareStudentsInGroup(a, b) {
  const numOr = (v, fbVal) => (Number.isFinite(Number(v)) ? Number(v) : fbVal);
  const sa = numOr(a.sort_order, null);
  const sb = numOr(b.sort_order, null);
  if (sa !== null && sb !== null && sa !== sb) return sa - sb;
  const ca = numOr(a.created_at, 0);
  const cb = numOr(b.created_at, 0);
  if (ca !== cb) return ca - cb;
  return `${a.familiya || ''} ${a.ism || ''}`.localeCompare(`${b.familiya || ''} ${b.ism || ''}`, 'uz');
}

/**
 * Barcha talabalarga tartib raqami bo'yicha login va boshlang'ich parol
 * biriktiradi (allaqachon biriktirilganlarni buzmaydi, idempotent).
 *
 * @param {{ actor?: string, forceResetStudentId?: string|null }} opts
 */
export async function provisionStudentAccounts({ actor = 'system', forceResetStudentId = null } = {}) {
  const [studentsSnap, groupsSnap, usersSnap] = await Promise.all([
    fb.get('students'),
    fb.get('groups'),
    fb.get('users'),
  ]);

  if (!studentsSnap.exists()) return { provisioned: 0, synced: 0 };
  const studentsObj = studentsSnap.val() || {};
  const groupsObj = groupsSnap.exists() ? (groupsSnap.val() || {}) : {};
  const usersObj = usersSnap.exists() ? (usersSnap.val() || {}) : {};

  // Band qilingan loginlarni (userKey) yig'ib olamiz
  const takenOwnerByKey = new Map(); // userKey → studentId | '__external'
  for (const [uKey, u] of Object.entries(usersObj)) {
    if (!u) continue;
    takenOwnerByKey.set(uKey, u.student_id || '__external');
  }

  // Guruh bo'yicha guruhlab, har bir guruh ichida tartib raqamini (1..N) beramiz
  const byGroup = new Map(); // groupBucket → Array<{ id, ...student }>
  for (const [id, s] of Object.entries(studentsObj)) {
    if (!s || typeof s !== 'object') continue;
    const bucket = s.group_id || '__nogroup';
    if (!byGroup.has(bucket)) byGroup.set(bucket, []);
    byGroup.get(bucket).push({ id, ...s });
  }

  const now = Date.now();
  let provisioned = 0;
  let synced = 0;

  for (const [bucket, list] of byGroup.entries()) {
    list.sort(compareStudentsInGroup);
    const groupDoc = bucket !== '__nogroup' ? groupsObj[bucket] : null;
    const groupTitle = (groupDoc && groupDoc.title) || (list[0] && list[0].guruh) || '';

    for (let idx = 0; idx < list.length; idx += 1) {
      const s = list[idx];
      const orderNo = idx + 1;
      const forceReset = forceResetStudentId && s.id === forceResetStudentId;

      const existingLogin = String(s.login || '').trim().toLowerCase();
      const existingKey = existingLogin ? safeKey(existingLogin) : '';
      const existingUser = existingKey ? usersObj[existingKey] : null;

      // Agar hisob allaqachon mavjud bo'lsa va majburiy reset so'ralmagan bo'lsa:
      if (!forceReset && existingLogin && existingUser && (!existingUser.student_id || existingUser.student_id === s.id)) {
        const claimed = existingUser.must_setup_credentials === false;
        const patch = {};
        if (s.order_no !== orderNo) patch.order_no = orderNo;
        if (s.user_key !== existingKey) patch.user_key = existingKey;
        if (claimed && !s.credentials_claimed) {
          patch.credentials_claimed = true;
          patch.initial_password = '';
          if (existingUser.email) patch.email = existingUser.email;
        } else if (!claimed && !s.initial_password) {
          // Boshlang'ich parol yo'qolib qolgan bo'lsa qayta tiklaymiz
          const initPw = studentInitialPassword(orderNo);
          patch.initial_password = initPw;
          await fb.update(`users/${existingKey}`, {
            password: hashPass(initPw, existingKey),
            must_setup_credentials: true,
          });
        }
        if (Object.keys(patch).length) {
          await fb.update(`students/${s.id}`, patch);
          synced += 1;
        }
        continue;
      }

      // Yangi login tanlash (yoki reset paytida o'z loginini saqlab qolish)
      let login = forceReset && existingLogin ? existingLogin : buildStudentLoginBase(groupTitle, orderNo);
      let uKey = safeKey(login);
      let suffix = 2;
      while (takenOwnerByKey.has(uKey) && takenOwnerByKey.get(uKey) !== s.id) {
        login = `${buildStudentLoginBase(groupTitle, orderNo)}_${suffix++}`;
        uKey = safeKey(login);
      }
      takenOwnerByKey.set(uKey, s.id);

      const initialPassword = studentInitialPassword(orderNo);
      const fullName = `${s.ism || ''} ${s.familiya || ''}`.trim() || login;
      const passwordHash = hashPass(initialPassword, uKey);

      if (existingUser && existingUser.student_id === s.id) {
        await fb.update(`users/${uKey}`, {
          username: login,
          name: fullName,
          password: passwordHash,
          password_updated_at: now,
          must_setup_credentials: true,
          student_id: s.id,
          group_id: s.group_id || '',
          updated_at: now,
        });
      } else {
        const userRecord = {
          ...normalizeUserRecord({
            username: login,
            name: fullName,
            email: null,
            email_verified: false,
            role: 'student',
            isVip: false,
            password: passwordHash,
            password_updated_at: now,
            created_at: now,
            updated_at: now,
          }, uKey),
          must_setup_credentials: true,
          student_id: s.id,
          group_id: s.group_id || '',
          created_by: actor,
        };
        await fb.set(`users/${uKey}`, userRecord);
        usersObj[uKey] = userRecord;
      }

      await fb.update(`students/${s.id}`, {
        order_no: orderNo,
        login,
        user_key: uKey,
        initial_password: initialPassword,
        credentials_claimed: false,
        updated_at: now,
      });
      provisioned += 1;
    }
  }

  return { provisioned, synced };
}
