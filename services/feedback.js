/**
 * Deborah — Fikr-mulohaza xizmati (yakuniy baho)
 * ------------------------------------------------------------------
 * O'yin/nazorat DAVOMIDA hech qanday fikr so'ralmaydi — faqat yakunda.
 *
 * Saqlash: feedback/<id>
 *   { id, scope: 'midterm'|'cast', refId, refTitle, ownerId,
 *     studentId, name, rating 1..5, comment, createdAt, archivedAt }
 *
 * Ko'rinish siyosati (user qarori):
 *   • 30 kun — fikr faol ko'rinadi (o'qituvchi/admin).
 *   • 30 kundan keyin avtomatik ARXIVGA o'tadi (o'chirilmaydi).
 *   • Arxivdan qayta ochish mumkin (restore).
 *   • Arxivda 1 yil turganlari butunlay tozalanadi.
 */
import crypto from 'crypto';
import { fb } from '../firebase/admin.js';

export const FEEDBACK_VISIBLE_DAYS = 30;
export const FEEDBACK_ARCHIVE_DAYS = 365;
const DAY = 24 * 60 * 60 * 1000;

export function newFeedbackId() {
  return `fb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function clip(v, n) {
  return String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, n);
}

/** Muddati o'tganlarni arxivlash va 1 yillik arxivni tozalash. */
export async function sweepFeedback() {
  const snap = await fb.get('feedback').catch(() => null);
  if (!snap || !snap.exists()) return;
  const all = snap.val() || {};
  const now = Date.now();
  const updates = {};
  const purge = [];
  Object.entries(all).forEach(([id, f]) => {
    if (!f || !f.createdAt) return;
    if (f.archivedAt) {
      if (now - Number(f.archivedAt) > FEEDBACK_ARCHIVE_DAYS * DAY) purge.push(id);
      return;
    }
    if (now - Number(f.createdAt) > FEEDBACK_VISIBLE_DAYS * DAY) {
      updates[`${id}/archivedAt`] = Number(f.createdAt) + FEEDBACK_VISIBLE_DAYS * DAY;
    }
  });
  if (Object.keys(updates).length) await fb.update('feedback', updates).catch(() => {});
  for (const id of purge) await fb.remove(`feedback/${id}`).catch(() => {});
}

/** Bitta fikrni saqlash (bir talaba = bitta fikr; qayta yuborilsa yangilanadi). */
export async function saveFeedback(input) {
  const scope = input.scope === 'cast' ? 'cast' : 'midterm';
  const refId = clip(input.refId, 140);
  const rating = Math.max(1, Math.min(5, Math.round(Number(input.rating) || 0)));
  const comment = clip(input.comment, 1000);
  const name = clip(input.name, 80);
  if (!refId) throw new Error('refId majburiy');
  if (!rating) throw new Error('Baho 1-5 oralig\'ida bo\'lishi kerak');

  const snap = await fb.get('feedback').catch(() => null);
  const all = snap && snap.exists() ? snap.val() || {} : {};
  const studentKey = clip(input.studentId, 140) || name.toLowerCase();
  const existing = Object.entries(all).find(([, f]) => f
    && f.scope === scope
    && f.refId === refId
    && (clip(f.studentId, 140) || String(f.name || '').toLowerCase()) === studentKey);

  const doc = {
    scope,
    refId,
    refTitle: clip(input.refTitle, 140),
    ownerId: clip(input.ownerId, 140),
    studentId: clip(input.studentId, 140),
    name,
    rating,
    comment,
    createdAt: existing ? (existing[1].createdAt || Date.now()) : Date.now(),
    updatedAt: Date.now(),
    archivedAt: null,
  };

  if (existing) {
    await fb.update(`feedback/${existing[0]}`, doc);
    return { id: existing[0], updated: true };
  }
  const id = newFeedbackId();
  await fb.set(`feedback/${id}`, { id, ...doc });
  return { id, updated: false };
}

/** Ro'yxat: sukut bo'yicha faol (30 kun), includeArchived bilan arxiv ham. */
export async function listFeedback({ scope, refId, ownerId, includeArchived = false } = {}) {
  await sweepFeedback();
  const snap = await fb.get('feedback').catch(() => null);
  const all = snap && snap.exists() ? snap.val() || {} : {};
  return Object.values(all)
    .filter(Boolean)
    .filter((f) => !scope || f.scope === scope)
    .filter((f) => !refId || f.refId === refId)
    .filter((f) => !ownerId || f.ownerId === ownerId)
    .filter((f) => includeArchived || !f.archivedAt)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function restoreFeedback(id) {
  await fb.update(`feedback/${id}`, {
    archivedAt: null,
    createdAt: Date.now(), // 30 kunlik ko'rinish qaytadan boshlanadi
    restoredAt: Date.now(),
  });
}

export async function deleteFeedback(id) {
  await fb.remove(`feedback/${id}`);
}

export const DAY_MS = DAY;
