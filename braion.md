# BRAION — Deborah: oraliq nazorat + cast/test bo'linishi + yakuniy fikr-mulohaza

Hujjat oxirgi ikki bosqichda qilingan ishlarning **tartibi, tuzilmasi va tahlili**. Har bir bo'lim
«nima qilindi → qanday ishlaydi → qanday tekshirildi» ko'rinishida.

---

## 1. Umumiy maqsad

1. Admin «Talabalar» va «Guruhlar» bo'limlarini tartibga keltirish (avvalgi bosqich).
2. O'qituvchi yaratgan **oraliq nazorat**: faqat guruhga biriktirilgan talabalar, faqat
   belgilangan hududdan (GPS), kod + ism + geofence bilan kiradi.
3. Oraliq nazoratni **yakuniy imtihon** sifatida mustahkamlash: start darvozasi, javoblarni
   saqlash, 3 marta chiqish = diskvalifikatsiya.
4. O'qituvchi **testlar bo'limini ajratish**: oddiy cast testlari va alohida «Oraliq nazorat».
5. **Shohsupa bonusi**: eng yuqori 7 talaba avtomatik ball oladi va guruhdagi talabada ko'rinadi.
6. **Fikr-mulohaza faqat yakunda**: o'yin/nazorat davomida hech narsa so'ralmaydi; 30 kun faol →
   arxiv → 1 yildan keyin tozalash.
7. Natijalar talaba topshirishi bilan o'qituvchida ko'rinadi.

---

## 2. Bajarilgan ishlar tartibi

### Bosqich A — Admin talabalar/guruhlar (avvalgi bosqich)
- `views/admin/students.ejs` qayta yozildi: 3 stat karta, 2 tab (Talabalar / Guruhlar),
  kiritishning faqat 2 usuli (Excel drag&drop, qo'lda bittalab), qidiruv/filtr, guruhga
  o'qituvchi biriktirish, o'chirish.
- CSP muammosi yechildi: admin sahifalarida `script-src-attr 'none'` — barcha `onclick` lar
  `data-*` + delegated listener'ga o'tkazildi.
- `routes/admin/students.js`: `groupsList/counts`, `syncGroupCount()`, `POST /api/students/bulk`.

### Bosqich B — Oraliq nazorat (yadro)
- `routes/midterm.js` (yangi): o'qituvchi API + talaba oqimi.
- `views/midterm/join.ejs` — kod + ism + GPS.
- `views/midterm/exam.ejs` — imtihon sahifasi.
- `views/user/midterm.ejs` — o'qituvchi boshqaruvi (yaratish, kod, natijalar modali).
- `server.js` — mount (`userRoutes`dan oldin), `middleware/roles.js` — nav havolalari.

**Oqim:** o'qituvchi test + guruh + markaz (lat/lng) + radius + davomiylik → 6 xonali kod.
Talaba: kod → ism-familiya guruh ro'yxati bilan solishtiriladi → haversine masofa ≤ radius →
bir martalik `token` → imtihon.

### Bosqich C — Start, resume, diskvalifikatsiya
- `POST /api/midterm/start` — birinchi bosishda `startedAt` + `deadline`
  (`min(nazorat oxiri, start + davomiylik)`).
- `POST /api/midterm/answer` — autosave (o'zgarishda 700 ms debounce + har 20 s + sahifa yashirilganda).
- `POST /api/midterm/exit` — `visibilitychange`/`pagehide` orqali; 3-chiqishda `disqualified: true`,
  saqlangan javoblar baholanadi, urinish yopiladi.
- Qayta kirishda javoblar tiklanadi, start darvozasi chiqmaydi, ogohlantirish `n/3` ko'rsatadi.

### Bosqich D — Testlar bo'linishi + jonli natijalar
- `views/user/tests.ejs`: `.sec-tabs` — «Cast testlari» (joriy) / «Oraliq nazorat» (`/user/midterm`).
- `/user/midterm`: sahifa 12 s da bir marta yig'ilganlar soni/o'rtachani yangilaydi (faqat ko'rinib
  turganda, modal ochiq bo'lsa to'xtaydi).

### Bosqich E — Shohsupa bonusi
- `recomputeBonus(midtermId)` (`routes/midterm.js`):
  - diskvalifikatsiya qilinmagan, topshirilgan urinishlar `percent` desc, `submittedAt` asc;
  - top-7 → `7,6,5,4,3,2,1` ball;
  - `midterm_bonus/<id>` ga yoziladi, barcha nazoratlar bo'yicha jamlanib
    `students/<studentId>.bonus_points` yangilanadi.
- Trigger: har topshirishda, diskvalifikatsiyada va nazorat yopilganda.
- Ko'rinish: o'qituvchi natijalar modalida «🏆 Shohsupa bonusi», guruh talabalari ro'yxatida
  «Bonus ball: +N» (`views/ustoz.ejs`, `/api/teacher/groups/:id/students` orqali).

### Bosqich F — Yakuniy fikr-mulohaza + retention
- `services/feedback.js`: saqlash, avtomatik arxivlash, 1 yillik tozalash, ro'yxat, restore/delete.
- `routes/feedback.js`:
  - `POST /api/feedback` — `scope: midterm|cast`; midterm uchun `token` bilan urinish tekshiriladi
    va faqat tugagan urinishga ruxsat; cast uchun sessiya mavjudligi tekshiriladi; bir talaba =
    bitta fikr (qayta yuborilsa yangilanadi).
  - `GET /feedback/cast/:sessionId` — yakuniy ommaviy forma.
  - `GET /admin/feedback` — admin ro'yxati (Faol / Arxiv, scope filtri, restore/delete).
  - `GET /user/api/feedback` — o'qituvchi o'z testi/sessiyasi fikrlarini ko'radi.
- UI: `views/feedback/cast.ejs`, `views/admin/feedback.ejs`; imtihon yakunida (natija ekranida)
  baho 1–5 + izoh; `views/cast/results.ejs` da havola + fikrlar ro'yxati (15 s polling).
- O'yin davomida hech qanday fikr so'ralmaydi — faqat yakunda.

---

## 3. Ma'lumot modeli (Firebase RTDB)

| Node | Tarkibi |
|---|---|
| `midterms/<id>` | `id, code, title, testKey, testName, ownerId, groupId, groupTitle, center{lat,lng}, radiusM, opensAt, closesAt, durationMin, status, createdAt` |
| `midterm_codes/<CODE>` | `→ midtermId` |
| `midterm_attempts/<id>/<token>` | `token, studentId, name, joinedAt, startedAt, deadline, exits, answers{}, submitted, disqualified, correct, total, percent, detail[], distance, ip` |
| `midterm_bonus/<id>` | `{ updatedAt, awards: [{studentId,name,percent,rank,points}] }` |
| `students/<id>` | `ism, familiya, group_id, ..., bonus_points` |
| `feedback/<id>` | `id, scope, refId, refTitle, ownerId, studentId, name, rating(1–5), comment, createdAt, updatedAt, archivedAt` |

---

## 4. Fikr-mulohaza hayot sikli

| Bosqich | Qoida | Kim ko'radi |
|---|---|---|
| 0–30 kun | Faol | O'qituvchi (o'z testi), admin |
| 30 kundan keyin | Avtomatik arxiv (`archivedAt = createdAt + 30 kun`) | Faqat admin «Arxiv» tabida |
| Arxivdan qayta ochish | `archivedAt = null`, 30 kun qaytadan boshlanadi | Yana faol |
| Arxivda 1 yil | Butunlay o'chiriladi (`archivedAt + 365 kun`) | Hech kim |

Shohsupa/umumiy recordlarga fikr chiqmaydi. Tozalash `sweepFeedback()` orqali ro'yxat
ochilganda lazily bajariladi (fon job talab qilmaydi).

---

## 5. Rollar va huquqlar

| Amal | Talaba | O'qituvchi | Admin |
|---|---|---|---|
| Nazoratga kirish (kod+ism+GPS) | ✅ | ✅ | ✅ |
| Nazorat yaratish/yopish/o'chirish | — | ✅ (o'z guruhi) | ✅ |
| Natijalarni ko'rish | — | ✅ (o'z nazorati) | ✅ |
| Yakuniy fikr yuborish | ✅ (token/sessiya) | ✅ | ✅ |
| Fikrlarni ko'rish | — | ✅ (o'zi) | ✅ (hammasi) |
| Arxivdan restore/delete | — | — | ✅ |

---

## 6. Tekshiruv natijalari

| Tekshiruv | Natija |
|---|---|
| `npm run test:views` | 132/132 compile |
| `node --check` (midterm, feedback, server, roles) | toza |
| E2E (Chrome + geolocation): yaratish, geofence ichi/tashqarisi, ro'yxatda yo'q ism, start, resume, 1/2/3 chiqish, diskvalifikatsiya, natijalar | 27/27 |
| E2E: testlar 2 tab, yakuniy fikr yuborish, modalda bonus + fikr, admin sahifasi | 12/12 |
| Test builder: qo'lda savol + Excel drag&drop; cast studiyasi xatosiz | ✅ |
| `csrf-password-ux` | 7/7 |
| `role-shell` | 20/21 (1 eski, men tegmagan assert) |

E2E davomida `data/db.json` zaxiralanib, oxirida qaytarildi; vaqtinchalik skript va server
loglari o'chirildi.

---

## 7. Arxitektura qarorlari (nima uchun shunday)

1. **Login talab qilinmaydigan imtihon sahifasi** — cast join falsafasiga mos; xavfsizlik
   kod + guruh ro'yxati + geofence + bir martalik token bilan ta'minlanadi.
2. **Geofence serverda** — brauzerdan kelgan koordinata serverda haversine bilan tekshiriladi;
   faqat clientga tayanilmaydi. GPS soxtalashtirilishi mumkin (cheklov, quyida).
3. **Start/answer/exit alohida endpointlar** — resume va diskvalifikatsiya uchun holat serverda;
   sahifa yangilanishi urinishni yo'qotmaydi.
4. **Bonus recompute (idempotent)** — har safar top-7 qayta hisoblanadi, `students.bonus_points`
   barcha `midterm_bonus` yig'indisidan tiklanadi; ikki marta yozilishga chidamli.
5. **Fikr-mulohaza lazy retention** — alohida cron yo'q; har ro'yxat ochilishida arxivlash/tozalash.
6. **CSP-safe UI** — barcha yangi sahifalarda inline `onclick` yo'q, `data-*` + delegated listener.

---

## 8. Cheklovlar va keyingi qadamlar

- **Geofence** qurilma GPS'iga tayanadi; devtools bilan soxtalashtirish mumkin. Kuchaytirish:
  o'qituvchi sessiya davomida tasodifiy qayta tekshiruv (spot-check) so'rashi.
- **Cast yakuniy fikri** hozir sessiya natijalari sahifasidagi havola orqali yig'iladi
  (`/feedback/cast/:sessionId`); ishtirokchi sahifasida avtomatik «yakun» kartasi keyingi qadam.
- **Bonus** hozir oraliq nazorat bo'yicha; cast sessiyalari uchun ham xuddi shu model qo'llanishi
  mumkin (`cast_sessions` natijalari → `midterm_bonus` o'rniga `session_bonus`).
- **Fikr-mulohaza eksporti** (CSV) hali yo'q; admin sahifasida faqat ko'rish/restore/delete.
- **Testlar bo'limi** hozir ikki tab (Cast testlari / Oraliq nazorat); kelajakda oraliq nazorat
  ro'yxatini shu sahifaning ichida ko'rsatish mumkin.
- **Arxiv tozalash** `sweepFeedback()` chaqirilganda ishlaydi; kafolatlangan kunlik tozalash uchun
  fon job qo'shilishi kerak.

---

## 9. Fayllar xaritasi

```
routes/midterm.js          — oraliq nazorat: join, start, answer, exit, submit, teacher API, bonus
routes/feedback.js         — yakuniy fikr API, cast formasi, admin sahifa, o'qituvchi API
services/feedback.js       — saqlash + 30 kun/1 yil retention
views/midterm/join.ejs     — kod + ism + GPS
views/midterm/exam.ejs     — start darvozasi, taymer, autosave, chiqishlar, natija + fikr formasi
views/user/midterm.ejs     — o'qituvchi boshqaruvi, natijalar/bonus/fikr modali, jonli yangilanish
views/feedback/cast.ejs    — cast yakuniy ommaviy formasi
views/admin/feedback.ejs   — admin: faol/arxiv, restore/delete
views/user/tests.ejs       — «Cast testlari / Oraliq nazorat» tablari
views/cast/results.ejs     — yakuniy fikr havolasi + ro'yxat
views/ustoz.ejs            — guruh talabalarida bonus ball
middleware/roles.js        — nav: o'qituvchi/talaba «Oraliq nazorat», admin «Fikr-mulohazalar»
server.js                  — midterm + feedback mount
```

---

## 10. Mobil (telefon) tuzatishlari — 12/2026

### 10.1. Qanday tekshirildi

1. **Avtomatik audit** — `npm run audit:mobile` (`scripts/mobile-audit.mjs`), 390×844 (iPhone 14):
   gorizontal overflow, ekrandan chiqqan element, 44px dan kichik tap-target, 12px dan kichik matn,
   fixed elementlar ustma-ustligi. Ro'yxatga yangi sahifalar qo'shildi: `/midterm`, `/admin/students`,
   `/admin/feedback`; 410 qaytaradigan eski sahifalar (presentations, ai-studio, canva) olib tashlandi — 21 sahifa.
2. **Vizual tekshiruv** — 390px'da 30+ sahifa skrinshoti: landing, login/register, panel, tests,
   midterm (join/exam/intro/question/result/live), create-test, teacher, admin (dashboard/students/users/feedback),
   cast (participant/director/projector/results/feedback), practice, practice-history, modallar.
3. **Tor ekran** — 360px va 320px'da panel, tests, midterm, create-test, practice, practice-history va admin
   sahifalari overflow/tap-target/matn bo'yicha tekshirildi.

**Topilgan asosiy muammolar:** har sahifada 4 ta ogohlantirish kartasi (passkey/parol/consent/email)
butun birinchi ekranni egallab, asosiy kontentni pastga surib yuborardi; oraliq nazorat natijalari jadvali
modalda 7 ustun bilan tor ekranga sig'masdi; `practice-history` sahifasi dark temada ham yorug' qog'oz
bo'lib qolardi; testlar filtresi 4 ta to'liq keng select bilan vertikal joy egallardi; bir qator mikro-matnlar
(admin badge/stat, mashq yorliqlari, bo'sh holat matnlari) 10–11px edi; test builder va admin amal
tugmalari 32–40px tap-target bilan qolgan edi.

### 10.2. Tuzatishlar

| # | Muammo | Yechim | Fayl |
|---|--------|--------|------|
| 1 | Nudge bannerlar kontentni bosadi | ≤640px: ixcham qator (26px ikonka, kichik matn, o'ng tomonda auto-width 44px tugma), `body` prefiksi bilan sahifa inline CSS'idan ustun | `public/css/mobile.css` |
| 2 | Mikro-matn < 12px | Admin badge/stat/pill, o'quvchi yorliqlari, bo'sh holat, `hi-sub`, `gi-drop-sub`, `st-count-btn` va b. — 12px pol | `public/css/mobile.css` |
| 3 | Testlar filtri juda uzun | ≤640px 2 ustunli grid (qidiruv va sanoq to'liq kenglikda) | `public/css/mobile.css` |
| 4 | Natijalar jadvali modalda kesiladi | `mtq-table-wrap` + ≤640px jadval kartaga aylanadi (`data-label` bilan har bir qiymat nomlanadi), modal `90dvh` | `views/user/midterm.ejs` |
| 5 | `practice-history` temaga mos emas | Dark tema uchun fon/karta/badge/empty overrides | `views/user/practice-history.ejs` |
| 6 | 32–40px tap-targetlar | `tb-outline-toggle`, `tb-back`, `mt-back`, `mt-brand`, `shell-account-btn`, `fb-tab`, `mfa-nudge-*`, `mfa-copy-btn`, `admin-link-btn`, `dt-actions .btn-sm` → 44px | `public/css/mobile.css` |
| 7 | Mashq sahnasidagi 9–11px yorliqlar | `sc-top`, `sc-code`, `sc-live`, `.beam .tx` → 12px | `public/css/question-stage.css` |
| 8 | Admin kartochka sarlavhasi 11px | `.admin-card-title` 15px, admin sidebar label 12px | `public/css/mobile.css` |
| 9 | Audit eski sahifalarni tekshirardi | Yangi sahifalar qo'shildi, 410 sahifalar olib tashlandi | `scripts/mobile-audit.mjs` |

### 10.3. Tekshiruv natijalari

- `npm run audit:mobile` — **0 muammo / 21 sahifa (PASS)**, talaba roli bilan ham tasdiqlandi.
- Tor ekran (360/320px) — sahifa overflow'i yo'q; qolgan yagona 24×24 element — checkbox (WCAG 2.5.8
  bo'yicha minimal 24px, ustiga bosiladigan 44px chip ichida).
- `npm run test:views` — **134/134** view compile.
- `npx vitest run tests/integration/midterm-dedupe.test.js` — **6/6** (exit→0%, 3-chi chiqishda diskvalifikatsiya,
  top-7 bonus, potok/guruh mantiqi) — mobil CSS o'zgarishlari funksiyaga tegmagani tasdiqlandi.

### 10.4. Cheklov

Vizual tekshiruv Chromium mobil emulyatsiyasida (390/360/320px) bajarildi; haqiqiy iOS Safari va
Android Chrome qurilmasida alohida tekshirilmagan. `safe-area-inset` qoidalari avvalgidek amal qiladi.
