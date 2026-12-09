/**
 * Deborah — Admin Subtest & Mock Question Bank Editor (/admin/yakuniy)
 * -------------------------------------------------------------------
 * Supports:
 *   - Drag & Drop (.xlsx, .xls, .csv, .txt, .json) using local XLSX + parser
 *   - Text paste import (++++/====/# and 1. A) *B))
 *   - Manual question add / edit / reorder / delete
 *   - 25-per-subtest paginated DOM rendering so 300-1000+ questions stay snappy
 *   - Live subtest code preview (<slug>_01 .. <slug>_10 ..)
 *   - Safe Save & Delete (targeted strictly at bank ID, never touching users)
 */
(function () {
  'use strict';

  const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
  const SUBTEST_SIZE = 25;

  const state = {
    banks: Array.isArray(window.__INIT_BANKS__) ? window.__INIT_BANKS__ : [],
    editingId: null,
    name: '',
    questions: [],
    activeSubPage: 0,
    search: '',
    saving: false,
    csrfToken: '',
  };

  const $ = (id) => document.getElementById(id);

  function syncCsrf(tok) {
    if (!tok || typeof tok !== 'string') return '';
    state.csrfToken = tok;
    window.__CSRF_TOKEN = tok;
    const inp = $('csrf-token');
    if (inp) inp.value = tok;
    return tok;
  }

  function csrf() {
    return state.csrfToken || $('csrf-token')?.value || window.__CSRF_TOKEN || '';
  }

  async function refreshCsrf() {
    try {
      const r = await fetch('/api/csrf-token', { credentials: 'same-origin', cache: 'no-store' });
      const d = await r.json().catch(() => ({}));
      if (d && d.csrfToken) return syncCsrf(d.csrfToken);
    } catch (_) {}
    return csrf();
  }

  async function postJson(url, payload) {
    let tok = csrf();
    if (!tok) tok = await refreshCsrf();
    const doFetch = (t) => fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': t },
      credentials: 'same-origin',
      body: JSON.stringify(Object.assign({}, payload || {}, { _csrf: t })),
    });
    let r = await doFetch(tok);
    if (r.status === 403) {
      const errBody = await r.clone().json().catch(() => ({}));
      if (!errBody || errBody.code !== 'ORIGIN_BLOCKED') {
        const fresh = await refreshCsrf();
        if (fresh) r = await doFetch(fresh);
      }
    }
    const d = await r.json().catch(() => ({}));
    return { r, d };
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toSlug(name) {
    const cyr = {
      а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'yo',ж:'j',з:'z',и:'i',й:'y',к:'k',
      л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'x',ц:'ts',
      ч:'ch',ш:'sh',щ:'sh',ъ:'',ы:'i',ь:'',э:'e',ю:'yu',я:'ya',ў:'o',қ:'q',ғ:'g',ҳ:'h',
    };
    const low = String(name || '').trim().toLowerCase().replace(/[ʻ’'`"]/g, '')
      .split('').map((c) => (cyr[c] !== undefined ? cyr[c] : c)).join('');
    const slug = low.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
    return slug || 'fan';
  }

  function subCode(slug, oneBased) {
    return slug + '_' + String(oneBased).padStart(2, '0');
  }

  function showAlert(msg, ok) {
    const el = $('ay-alert');
    if (!el) return;
    el.textContent = msg;
    el.className = 'msg ' + (ok ? 'ok' : 'err');
    el.classList.remove('ay-hidden');
    clearTimeout(showAlert._t);
    showAlert._t = setTimeout(() => { el.classList.add('ay-hidden'); }, 5000);
  }

  function makeQuestion(partial, idxHint) {
    const opts = Array.isArray(partial?.options)
      ? partial.options.map((o) => String(typeof o === 'object' && o ? (o.text || '') : (o || ''))).filter(Boolean).slice(0, 6)
      : [];
    while (opts.length < 4) opts.push('');
    let correct = Number.isFinite(Number(partial?.correct)) ? Math.floor(Number(partial.correct)) : 0;
    if (correct < 0 || correct >= opts.length) correct = 0;
    return {
      id: String(partial?.id || ('q_' + Date.now().toString(36) + '_' + (idxHint || Math.random().toString(36).slice(2, 6)))),
      text: String(partial?.text || ''),
      options: opts,
      correct,
      explanation: String(partial?.explanation || ''),
    };
  }

  function renderBankList() {
    const wrap = $('ay-bank-list');
    if (!wrap) return;
    if (!state.banks.length) {
      wrap.innerHTML = '<div class="admin-empty">Hali bazalar yo\'q — o\'ng tomondan yangi fan bazasini yarating.</div>';
      return;
    }
    wrap.innerHTML = state.banks.map((b) => {
      const activeCls = b.id === state.editingId ? ' is-active' : '';
      const first = b.subtests && b.subtests[0] ? b.subtests[0].code : (b.slug + '_01');
      const last = b.subtests && b.subtests.length ? b.subtests[b.subtests.length - 1].code : first;
      const rangeInfo = b.subtestCount > 1 ? `${first} … ${last}` : first;
      return (
        '<div class="ay-bank-item' + activeCls + '">' +
          '<div>' +
            '<div class="ay-bank-name">' + esc(b.name) + '</div>' +
            '<div class="ay-bank-meta">' + b.count + ' ta savol · ' + b.subtestCount + ' ta subtest (' + esc(rangeInfo) + ') · Mock: ' + b.mockCount + ' ta random</div>' +
          '</div>' +
          '<div class="ay-bank-actions">' +
            '<button type="button" class="btn ay-btn-sm" data-ay-edit="' + esc(b.id) + '">Tahrirlash</button>' +
            '<button type="button" class="btn btn-danger ay-btn-sm" data-ay-del="' + esc(b.id) + '" data-ay-name="' + esc(b.name) + '">O\'chirish</button>' +
          '</div>' +
        '</div>'
      );
    }).join('');
  }

  function updateSummaryAndPreview() {
    const total = state.questions.length;
    const slug = toSlug(state.name || 'fan');
    const subCount = total ? Math.ceil(total / SUBTEST_SIZE) : 0;
    const mockCount = Math.min(SUBTEST_SIZE, total);

    const previewEl = $('ay-preview-strip');
    if (previewEl) {
      if (!total) {
        previewEl.innerHTML = 'Nom: <code>' + esc(slug) + '</code> — savol qo\'shilsa 25 tadan subtestlar (<code>' + esc(subCode(slug, 1)) + '</code>, <code>' + esc(subCode(slug, 2)) + '</code>…) avtomatik tuziladi.';
      } else {
        const samples = [];
        for (let i = 0; i < subCount && i < 4; i++) {
          const s = i * SUBTEST_SIZE + 1;
          const e = Math.min((i + 1) * SUBTEST_SIZE, total);
          samples.push(subCode(slug, i + 1) + ' (' + s + '–' + e + ')');
        }
        if (subCount > 4) {
          const lastS = (subCount - 1) * SUBTEST_SIZE + 1;
          samples.push('… ' + subCode(slug, subCount) + ' (' + lastS + '–' + total + ')');
        }
        previewEl.innerHTML =
          '<strong>Subtestlar (' + subCount + ' ta):</strong> ' + esc(samples.join(', ')) +
          ' · <strong>Mock yakuniy:</strong> ' + mockCount + ' ta random savol (variantlar shuffle).';
      }
    }

    const sumEl = $('ay-save-summary');
    if (sumEl) {
      sumEl.textContent = total + ' ta savol · ' + subCount + ' ta subtest · Mock: ' + mockCount + ' ta';
    }
    const delBtn = $('ay-delete-cur-btn');
    if (delBtn) delBtn.classList.toggle('ay-hidden', !state.editingId);

    const head = $('ay-editor-heading');
    if (head) {
      head.textContent = state.editingId ? ('Tahrirlash: ' + (state.name || 'Baza')) : 'Yangi test bazasi';
    }
  }

  function renderSubtabs() {
    const wrap = $('ay-subtabs');
    if (!wrap) return;
    if (state.search.trim()) {
      wrap.innerHTML = '';
      return;
    }
    const total = state.questions.length;
    if (!total) {
      wrap.innerHTML = '';
      return;
    }
    const slug = toSlug(state.name || 'fan');
    const pages = Math.ceil(total / SUBTEST_SIZE);
    if (state.activeSubPage >= pages) state.activeSubPage = pages - 1;
    if (state.activeSubPage < 0) state.activeSubPage = 0;

    let html = '';
    for (let p = 0; p < pages; p++) {
      const start = p * SUBTEST_SIZE + 1;
      const end = Math.min((p + 1) * SUBTEST_SIZE, total);
      const cls = p === state.activeSubPage ? 'ay-subtab is-active' : 'ay-subtab';
      html += '<button type="button" class="' + cls + '" data-ay-page="' + p + '">' + esc(subCode(slug, p + 1)) + ' (' + start + '–' + end + ')</button>';
    }
    wrap.innerHTML = html;
  }

  function renderQuestions() {
    const wrap = $('ay-q-list');
    if (!wrap) return;
    updateSummaryAndPreview();
    renderSubtabs();

    if (!state.questions.length) {
      wrap.innerHTML = '<div class="admin-empty">Hali savol yo\'q — fayl tashlang, matn joylang yoki qo\'lda qo\'shing.</div>';
      return;
    }

    const qSearch = state.search.trim().toLowerCase();
    const indices = [];
    if (qSearch) {
      for (let i = 0; i < state.questions.length; i++) {
        const q = state.questions[i];
        const hay = (q.text + ' ' + q.options.join(' ')).toLowerCase();
        if (hay.includes(qSearch)) indices.push(i);
        if (indices.length >= 40) break;
      }
      if (!indices.length) {
        wrap.innerHTML = '<div class="admin-empty">Qidiruv bo\'yicha savol topilmadi.</div>';
        return;
      }
    } else {
      const start = state.activeSubPage * SUBTEST_SIZE;
      const end = Math.min(start + SUBTEST_SIZE, state.questions.length);
      for (let i = start; i < end; i++) indices.push(i);
    }

    wrap.innerHTML = indices.map((gi) => {
      const q = state.questions[gi];
      const optsHtml = q.options.map((opt, oi) => (
        '<div class="ay-opt-row">' +
          '<input type="radio" class="ay-opt-radio" name="ay_corr_' + gi + '" value="' + oi + '" data-ay-corr="' + gi + '"' + (q.correct === oi ? ' checked' : '') + ' aria-label="To\'g\'ri javob ' + LETTERS[oi] + '">' +
          '<span class="ay-opt-tag">' + LETTERS[oi] + '</span>' +
          '<input type="text" class="inp" value="' + esc(opt) + '" data-ay-opt="' + gi + ':' + oi + '" placeholder="' + LETTERS[oi] + ' variant">' +
        '</div>'
      )).join('');

      return (
        '<div class="ay-q-card" data-ay-qcard="' + gi + '">' +
          '<div class="ay-q-head">' +
            '<span class="ay-q-num">Savol #' + (gi + 1) + '</span>' +
            '<div class="ay-q-ctrl">' +
              '<button type="button" class="btn ay-btn-sm" data-ay-move="' + gi + ':-1"' + (gi === 0 ? ' disabled' : '') + ' title="Yuqoriga">↑</button>' +
              '<button type="button" class="btn ay-btn-sm" data-ay-move="' + gi + ':1"' + (gi === state.questions.length - 1 ? ' disabled' : '') + ' title="Pastga">↓</button>' +
              '<button type="button" class="btn btn-danger ay-btn-sm" data-ay-qdel="' + gi + '">O\'chirish</button>' +
            '</div>' +
          '</div>' +
          '<textarea class="inp" rows="2" data-ay-qtext="' + gi + '" placeholder="Savol matni...">' + esc(q.text) + '</textarea>' +
          '<div class="ay-opt-grid">' + optsHtml + '</div>' +
          '<div style="margin-top:8px"><input type="text" class="inp" value="' + esc(q.explanation || '') + '" data-ay-qexp="' + gi + '" placeholder="Tahlil / izoh (ixtiyoriy)"></div>' +
        '</div>'
      );
    }).join('');
  }

  function startNewBank() {
    state.editingId = null;
    state.name = '';
    state.questions = [];
    state.activeSubPage = 0;
    state.search = '';
    if ($('ay-bank-name')) $('ay-bank-name').value = '';
    if ($('ay-search-q')) $('ay-search-q').value = '';
    if ($('ay-drop-status')) $('ay-drop-status').textContent = 'Qo\'llab-quvvatlanadi: .xlsx, .xls, .csv, .txt (++++/1. A) B)), .json';
    renderBankList();
    renderQuestions();
  }

  async function refreshBankList() {
    try {
      const r = await fetch('/admin/api/yakuniy/banks', { credentials: 'same-origin' });
      const d = await r.json();
      if (r.ok && d.ok) {
        state.banks = d.banks || [];
        renderBankList();
      }
    } catch (_) {}
  }

  async function loadBankForEdit(bankId) {
    try {
      const r = await fetch('/admin/api/yakuniy/banks/' + encodeURIComponent(bankId), { credentials: 'same-origin' });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || 'Yuklab bo\'lmadi');
      state.editingId = d.bank.id;
      state.name = d.bank.name || '';
      state.questions = (d.bank.questions || []).map((q, i) => makeQuestion(q, i));
      state.activeSubPage = 0;
      state.search = '';
      if ($('ay-bank-name')) $('ay-bank-name').value = state.name;
      if ($('ay-search-q')) $('ay-search-q').value = '';
      renderBankList();
      renderQuestions();
      showAlert('"' + state.name + '" yuklandi (' + state.questions.length + ' ta savol)', true);
    } catch (e) {
      showAlert('Xato: ' + e.message, false);
    }
  }

  function parseRowsInBrowser(rows) {
    if (!Array.isArray(rows) || !rows.length) return [];
    let sawZero = false;
    for (let i = 0; i < Math.min(rows.length, 40); i++) {
      const r = rows[i];
      if (Array.isArray(r) && String(r[5] ?? '').trim() === '0') sawZero = true;
    }
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!Array.isArray(r)) continue;
      const text = String(r[0] ?? '').trim();
      if (!text) continue;
      if (i === 0) {
        const h0 = text.toLowerCase();
        const h1 = String(r[1] ?? '').trim().toLowerCase();
        if ((h0.includes('savol') || h0.includes('question')) && (h1.includes('variant') || h1.includes('javob') || h1.includes("to'g'ri"))) {
          continue;
        }
      }
      const cells = r.slice(1).map((c) => String(c ?? '').trim());
      let ansCol = 4;
      if (cells.length > 5 && !cells[4] && cells[5]) ansCol = 5;
      else if (cells.length >= 6 && cells[4] && cells[5] && /^[A-Fa-f0-6]$/.test(cells[6] || '')) ansCol = 6;

      let correct = -1;
      const opts = [];
      for (let j = 0; j < ansCol && opts.length < 6; j++) {
        let t = cells[j];
        if (!t) continue;
        if (/^[+*✓✔]\s*/.test(t)) {
          if (correct < 0) correct = opts.length;
          t = t.replace(/^[+*✓✔]\s*/, '').trim();
        }
        if (t) opts.push(t);
      }
      if (opts.length < 2) continue;

      if (correct < 0) {
        const tok = String(cells[ansCol] || '').trim().toUpperCase();
        const li = LETTERS.indexOf(tok.charAt(0));
        if (li >= 0 && tok.length <= 2 && li < opts.length) correct = li;
        else if (/^\d+$/.test(tok)) {
          const n = parseInt(tok, 10);
          if (sawZero) correct = (n >= 0 && n < opts.length) ? n : 0;
          else correct = (n >= 1 && n <= opts.length) ? (n - 1) : (n >= 0 && n < opts.length ? n : 0);
        } else {
          correct = 0;
        }
      }
      out.push(makeQuestion({ text, options: opts, correct, explanation: String(cells[ansCol + 1] || '').trim() }, i));
    }
    return out;
  }

  async function importTextViaServer(rawText, replace) {
    try {
      const { r, d } = await postJson('/admin/api/yakuniy/parse-text', { text: rawText });
      if (!r.ok || !d.ok) throw new Error(d.error || 'Matn tahlil qilinmadi');
      if (!d.questions || !d.questions.length) {
        showAlert("Matndan savollar ajratib bo'lmadi — formatni tekshiring.", false);
        return;
      }
      const imported = d.questions.map((q, i) => makeQuestion(q, i));
      if (replace) state.questions = imported;
      else state.questions = state.questions.concat(imported);
      if (!state.name && $('ay-bank-name')?.value) state.name = $('ay-bank-name').value.trim();
      state.activeSubPage = 0;
      renderQuestions();
      showAlert(imported.length + ' ta savol yuklandi! Endi tahrirlab Saqlash tugmasini bosing.', true);
    } catch (e) {
      showAlert('Import xato: ' + e.message, false);
    }
  }

  function handleUploadedFile(file) {
    if (!file) return;
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!state.name.trim()) {
      const baseName = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      if (baseName) {
        state.name = baseName;
        if ($('ay-bank-name')) $('ay-bank-name').value = baseName;
      }
    }

    if (ext === 'txt' || ext === 'json') {
      const reader = new FileReader();
      reader.onload = (ev) => importTextViaServer(String(ev.target?.result || ''), state.questions.length === 0);
      reader.readAsText(file, 'utf-8');
      return;
    }

    if (typeof window.XLSX === 'undefined') {
      showAlert('XLSX kutubxonasi yuklanmadi — sahifani yangilab qayta urinib ko\'ring.', false);
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const data = new Uint8Array(ev.target.result);
        const wb = window.XLSX.read(data, { type: 'array' });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
        const parsed = parseRowsInBrowser(rows);
        if (!parsed.length) {
          showAlert("Fayldan savollar topilmadi. Shablon ustunlarini tekshiring.", false);
          return;
        }
        state.questions = state.questions.concat(parsed);
        state.activeSubPage = 0;
        if ($('ay-drop-status')) $('ay-drop-status').textContent = file.name + ' — ' + parsed.length + ' ta savol qo\'shildi';
        renderQuestions();
        showAlert(parsed.length + ' ta savol qo\'shildi!', true);
      } catch (err) {
        showAlert('Fayl o\'qilmadi: ' + err.message, false);
      }
    };
    reader.readAsArrayBuffer(file);
  }

  function downloadTemplate() {
    if (typeof window.XLSX === 'undefined') {
      showAlert('XLSX kutubxonasi yuklanmadi', false);
      return;
    }
    const wb = window.XLSX.utils.book_new();
    const rows = [
      ['Savol', 'Variant A', 'Variant B', 'Variant C', 'Variant D', "To'g'ri javob (A/B/C/D)", 'Izoh (ixtiyoriy)'],
      ['Elektr tokining o\'lchov birligi nima?', 'Volt', 'Amper', 'Om', 'Vatt', 'B', 'SI tizimida tok kuchi birligi — Amper'],
      ['Om qonuni qaysi formula bilan ifodalanadi?', 'I = U / R', 'P = U * I', 'U = R / I', 'R = U * I', 'A', ''],
    ];
    const ws = window.XLSX.utils.aoa_to_sheet(rows);
    window.XLSX.utils.book_append_sheet(wb, ws, 'Savollar');
    window.XLSX.writeFile(wb, 'deborah-subtest-mock-shablon.xlsx');
  }

  async function saveBank() {
    if (state.saving) return;
    const name = ($('ay-bank-name')?.value || '').trim();
    state.name = name;
    if (!name) {
      showAlert('Fan yoki baza nomini kiriting!', false);
      $('ay-bank-name')?.focus();
      return;
    }
    const clean = state.questions.map((q) => ({
      id: q.id,
      text: String(q.text || '').trim(),
      options: q.options.map((o) => String(o || '').trim()).filter(Boolean),
      correct: q.correct,
      explanation: String(q.explanation || '').trim(),
    })).filter((q) => q.text && q.options.length >= 2);

    if (!clean.length) {
      showAlert("Kamida 1 ta to'liq savol (matn + 2 ta variant) bo'lishi kerak!", false);
      return;
    }

    state.saving = true;
    const btn = $('ay-save-btn');
    if (btn) btn.disabled = true;

    try {
      const { r, d } = await postJson('/admin/api/yakuniy/banks/save', { id: state.editingId, name, questions: clean });
      if (!r.ok || !d.ok) throw new Error(d.error || 'Saqlanmadi');
      state.editingId = d.bank.id;
      await refreshBankList();
      updateSummaryAndPreview();
      showAlert('"' + d.bank.name + '" saqlandi — ' + d.bank.count + ' ta savol (' + d.bank.subtestCount + ' ta subtest)!', true);
    } catch (e) {
      showAlert('Saqlashda xato: ' + e.message, false);
    } finally {
      state.saving = false;
      if (btn) btn.disabled = false;
    }
  }

  async function deleteBank(bankId, bankName) {
    if (!confirm('"' + bankName + '" bazasini o\'chirishni tasdiqlaysizmi? (Foydalanuvchilarga ta\'sir qilmaydi)')) return;
    try {
      const { r, d } = await postJson('/admin/api/yakuniy/banks/delete', { id: bankId });
      if (!r.ok || !d.ok) throw new Error(d.error || 'O\'chirilmadi');
      if (state.editingId === bankId) startNewBank();
      await refreshBankList();
      showAlert('"' + bankName + '" bazasi o\'chirildi.', true);
    } catch (e) {
      showAlert('O\'chirish xato: ' + e.message, false);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    syncCsrf($('csrf-token')?.value || window.__CSRF_TOKEN || '');
    window.addEventListener('pageshow', (e) => { if (e.persisted) refreshCsrf(); });
    const drawerBtn = $('ay-drawer-btn');
    const drawerOv = $('admin-drawer-overlay');
    const toggleDrawer = () => {
      const open = document.body.classList.toggle('admin-nav-open');
      if (drawerBtn) drawerBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    if (drawerBtn) drawerBtn.addEventListener('click', toggleDrawer);
    if (drawerOv) drawerOv.addEventListener('click', toggleDrawer);

    renderBankList();
    renderQuestions();

    $('ay-bank-name')?.addEventListener('input', (e) => {
      state.name = e.target.value;
      updateSummaryAndPreview();
      renderSubtabs();
    });

    $('ay-new-btn')?.addEventListener('click', startNewBank);
    $('ay-tpl-btn')?.addEventListener('click', downloadTemplate);
    $('ay-save-btn')?.addEventListener('click', saveBank);
    $('ay-delete-cur-btn')?.addEventListener('click', () => {
      if (state.editingId) deleteBank(state.editingId, state.name || state.editingId);
    });

    $('ay-add-q-btn')?.addEventListener('click', () => {
      state.questions.push(makeQuestion({ text: '', options: ['', '', '', ''], correct: 0 }, state.questions.length + 1));
      state.search = '';
      if ($('ay-search-q')) $('ay-search-q').value = '';
      state.activeSubPage = Math.max(0, Math.ceil(state.questions.length / SUBTEST_SIZE) - 1);
      renderQuestions();
    });

    $('ay-search-q')?.addEventListener('input', (e) => {
      state.search = e.target.value || '';
      renderQuestions();
    });

    $('ay-toggle-paste')?.addEventListener('click', () => {
      $('ay-paste-box')?.classList.toggle('ay-hidden');
    });
    $('ay-parse-cancel')?.addEventListener('click', () => {
      $('ay-paste-box')?.classList.add('ay-hidden');
    });
    $('ay-parse-append')?.addEventListener('click', () => {
      importTextViaServer($('ay-paste-text')?.value || '', false);
      $('ay-paste-box')?.classList.add('ay-hidden');
    });
    $('ay-parse-replace')?.addEventListener('click', () => {
      importTextViaServer($('ay-paste-text')?.value || '', true);
      $('ay-paste-box')?.classList.add('ay-hidden');
    });

    const dz = $('ay-dropzone');
    const fi = $('ay-file-inp');
    if (dz && fi) {
      dz.addEventListener('click', () => fi.click());
      dz.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); }
      });
      dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('is-drag'); });
      dz.addEventListener('dragleave', () => dz.classList.remove('is-drag'));
      dz.addEventListener('drop', (e) => {
        e.preventDefault();
        dz.classList.remove('is-drag');
        const f = e.dataTransfer?.files?.[0];
        if (f) handleUploadedFile(f);
      });
      fi.addEventListener('change', () => {
        const f = fi.files?.[0];
        if (f) handleUploadedFile(f);
        fi.value = '';
      });
    }

    $('ay-bank-list')?.addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-ay-edit]');
      if (editBtn) return loadBankForEdit(editBtn.getAttribute('data-ay-edit'));
      const delBtn = e.target.closest('[data-ay-del]');
      if (delBtn) return deleteBank(delBtn.getAttribute('data-ay-del'), delBtn.getAttribute('data-ay-name') || 'Baza');
    });

    $('ay-subtabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ay-page]');
      if (!btn) return;
      state.activeSubPage = parseInt(btn.getAttribute('data-ay-page'), 10) || 0;
      renderQuestions();
    });

    const qList = $('ay-q-list');
    if (qList) {
      qList.addEventListener('input', (e) => {
        const qt = e.target.closest('[data-ay-qtext]');
        if (qt) {
          const gi = parseInt(qt.getAttribute('data-ay-qtext'), 10);
          if (state.questions[gi]) state.questions[gi].text = qt.value;
          return;
        }
        const qo = e.target.closest('[data-ay-opt]');
        if (qo) {
          const [gi, oi] = qo.getAttribute('data-ay-opt').split(':').map(Number);
          if (state.questions[gi]) state.questions[gi].options[oi] = qo.value;
          return;
        }
        const qe = e.target.closest('[data-ay-qexp]');
        if (qe) {
          const gi = parseInt(qe.getAttribute('data-ay-qexp'), 10);
          if (state.questions[gi]) state.questions[gi].explanation = qe.value;
        }
      });

      qList.addEventListener('change', (e) => {
        const cr = e.target.closest('[data-ay-corr]');
        if (cr) {
          const gi = parseInt(cr.getAttribute('data-ay-corr'), 10);
          if (state.questions[gi]) state.questions[gi].correct = parseInt(cr.value, 10) || 0;
        }
      });

      qList.addEventListener('click', (e) => {
        const mv = e.target.closest('[data-ay-move]');
        if (mv) {
          const [gi, dir] = mv.getAttribute('data-ay-move').split(':').map(Number);
          const ni = gi + dir;
          if (ni >= 0 && ni < state.questions.length) {
            const tmp = state.questions[gi];
            state.questions[gi] = state.questions[ni];
            state.questions[ni] = tmp;
            renderQuestions();
          }
          return;
        }
        const dl = e.target.closest('[data-ay-qdel]');
        if (dl) {
          const gi = parseInt(dl.getAttribute('data-ay-qdel'), 10);
          state.questions.splice(gi, 1);
          renderQuestions();
        }
      });
    }
  });
})();
