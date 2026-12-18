/**
 * Deborah — Student Subtest & Mock Yakuniy UI (/user/yakuniy)
 * -------------------------------------------------------------------
 * - CSRF-resilient JSON POSTs (syncs from GET /catalog, GET /results, &
 *   /api/csrf-token with transparent 403 retry)
 * - Clean catalog (Subtest | Mock yakuniy) -> Detail Modal -> Focused Runner
 *   -> Score Hero + Tahlil / Top-10 / History + Mistake-Only Retry
 */
(function () {
  'use strict';

  const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
  const $ = (id) => document.getElementById(id);

  const initialTab = window.__YK_INITIAL_TAB__ === 'mock'
    || new URLSearchParams(window.location.search).get('tab') === 'mock'
    ? 'mock'
    : 'subtest';

  const state = {
    catalog: Array.isArray(window.__YK_CATALOG__) ? window.__YK_CATALOG__ : [],
    activeTab: initialTab, // 'subtest' | 'mock'
    selectedBankId: 'all',
    searchQuery: '',
    statusFilter: 'all', // 'all' | 'todo' | 'done'
    modalTarget: null,    // { type: 'subtest'|'mock', bankId, subIndex? }
    modalTab: 'top10',    // 'top10' | 'history'
    resultTab: 'review',  // 'review' | 'top10' | 'history'
    run: null,            // { mode, bankId, subIndex?, attemptId?, title, questions, answers, curIdx, startedAt, timerId, isRetryMistakes }
    lastResult: null,
    showAllReview: false,
    csrfToken: '',
    starting: false,
    finishing: false,
  };

  function syncModeChrome() {
    const isMock = state.activeTab === 'mock';
    const kicker = $('yk-mode-kicker');
    const title = $('yk-page-title');
    const sub = $('yk-page-sub');
    if (kicker) kicker.textContent = isMock ? 'Imtihon simulyatsiyasi' : 'Bosqichma-bosqich mashq';
    if (title) title.textContent = isMock ? 'Mock yakuniy' : 'Subtestlar';
    if (sub) {
      sub.textContent = isMock
        ? 'Bazadan tasodifiy 25 ta savol va aralash variantlar — tahlil oxirida chiqadi.'
        : 'Har bir fandan tartiblangan 25 talik subtestlar — javob darhol tekshiriladi.';
    }
    document.querySelectorAll('[data-yk-tab]').forEach((b) => {
      const act = b.getAttribute('data-yk-tab') === state.activeTab;
      b.classList.toggle('is-active', act);
      b.setAttribute('aria-pressed', act ? 'true' : 'false');
    });
    document.querySelectorAll('[data-yk-nav]').forEach((link) => {
      const act = link.getAttribute('data-yk-nav') === state.activeTab;
      link.classList.toggle('active', act);
      link.setAttribute('aria-current', act ? 'page' : 'false');
    });
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', state.activeTab);
      window.history.replaceState({}, '', url.pathname + url.search);
    } catch (_) {}
  }

  function updateSummaryStats() {
    const allBanks = state.catalog || [];
    const totalBanks = allBanks.length;
    let totalSubtests = 0;
    let doneSubtests = 0;
    let doneMocks = 0;
    allBanks.forEach((b) => {
      const subs = Array.isArray(b.subtests) ? b.subtests : [];
      totalSubtests += subs.length;
      subs.forEach((s) => {
        if (s.myStats && s.myStats.attempts > 0) doneSubtests += 1;
      });
      if (b.myMockStats && b.myMockStats.attempts > 0) doneMocks += 1;
    });
    if ($('yk-sum-banks')) $('yk-sum-banks').textContent = String(totalBanks);
    if ($('yk-sum-units')) $('yk-sum-units').textContent = String(state.activeTab === 'mock' ? totalBanks : totalSubtests);
    if ($('yk-sum-units-lbl')) $('yk-sum-units-lbl').textContent = state.activeTab === 'mock' ? 'Mock imtihonlar' : 'Jami subtestlar';
    if ($('yk-sum-done')) {
      $('yk-sum-done').textContent = state.activeTab === 'mock'
        ? (doneMocks + '/' + totalBanks)
        : (doneSubtests + '/' + totalSubtests);
    }
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtDur(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return String(m).padStart(2, '0') + ':' + String(rem).padStart(2, '0');
  }

  function showAlert(msg, ok) {
    const el = $('yk-alert');
    if (!el) return;
    el.textContent = msg;
    el.className = 'msg ' + (ok ? 'ok' : 'err');
    el.classList.remove('yk-hidden');
    clearTimeout(showAlert._t);
    showAlert._t = setTimeout(() => el.classList.add('yk-hidden'), 5500);
  }

  function syncCsrf(tok) {
    if (!tok || typeof tok !== 'string') return '';
    state.csrfToken = tok;
    window.__CSRF_TOKEN = tok;
    const inp = $('csrf-token');
    if (inp) inp.value = tok;
    return tok;
  }

  function getCsrf() {
    return state.csrfToken || $('csrf-token')?.value || window.__CSRF_TOKEN || '';
  }

  async function refreshCsrf() {
    try {
      const r = await fetch('/api/csrf-token', { credentials: 'same-origin', cache: 'no-store' });
      const d = await r.json().catch(() => ({}));
      if (d && d.csrfToken) return syncCsrf(d.csrfToken);
    } catch (_) {}
    return getCsrf();
  }

  async function postJson(url, payload) {
    let tok = getCsrf();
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
    if (r.status === 401) {
      showAlert('Sessiya tugagan — qayta kiring.', false);
      setTimeout(() => { window.location.href = '/#auth'; }, 900);
    }
    return { r, d };
  }

  function switchView(name) {
    ['catalog', 'runner', 'result'].forEach((v) => {
      $('yk-view-' + v)?.classList.toggle('yk-hidden', v !== name);
    });
    document.body.classList.toggle('shell-hide-bottom-nav', name === 'runner');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function setModalTab(tab) {
    state.modalTab = tab === 'history' ? 'history' : 'top10';
    document.querySelectorAll('[data-yk-mtab]').forEach((b) => {
      const act = b.getAttribute('data-yk-mtab') === state.modalTab;
      b.classList.toggle('is-active', act);
      b.setAttribute('aria-pressed', act ? 'true' : 'false');
    });
    $('yk-modal-top10')?.classList.toggle('yk-hidden', state.modalTab !== 'top10');
    $('yk-modal-history')?.classList.toggle('yk-hidden', state.modalTab !== 'history');
  }

  function setResultTab(tab) {
    state.resultTab = ['review', 'top10', 'history'].includes(tab) ? tab : 'review';
    document.querySelectorAll('[data-yk-rtab]').forEach((b) => {
      const act = b.getAttribute('data-yk-rtab') === state.resultTab;
      b.classList.toggle('is-active', act);
      b.setAttribute('aria-pressed', act ? 'true' : 'false');
    });
    ['review', 'top10', 'history'].forEach((k) => {
      $('yk-rtab-' + k)?.classList.toggle('yk-hidden', k !== state.resultTab);
    });
  }

  function renderTop10Table(el, top10) {
    if (!el) return;
    if (!top10 || !top10.length) {
      el.innerHTML = '<div class="yk-group-meta">Hali hech kim 1-urinish natijasini qoldirmagan.</div>';
      return;
    }
    el.innerHTML = (
      '<table class="yk-table"><thead><tr><th>#</th><th>Username</th><th>Ball</th><th>Vaqt</th></tr></thead><tbody>' +
      top10.map((r) => (
        '<tr class="' + (r.isMe ? 'is-me' : '') + '">' +
          '<td>' + r.rank + '</td>' +
          '<td>@' + esc(r.username) + '</td>' +
          '<td>' + r.correct + '/' + r.total + ' (' + r.pct + '%)</td>' +
          '<td>' + fmtDur(r.durationSec) + '</td>' +
        '</tr>'
      )).join('') +
      '</tbody></table>'
    );
  }

  function renderHistoryTable(el, history) {
    if (!el) return;
    if (!history || !history.length) {
      el.innerHTML = '<div class="yk-group-meta">Sizda hali urinishlar yo\'q.</div>';
      return;
    }
    el.innerHTML = (
      '<table class="yk-table"><thead><tr><th>Urinish</th><th>Natija</th><th>Vaqt</th></tr></thead><tbody>' +
      history.map((h, i) => {
        const tag = h.isFirstPublic ? '1-ommaviy' : (h.isRetryMistakes ? 'Xatolar' : 'Qayta');
        return (
          '<tr>' +
            '<td>' + (history.length - i) + '-chi · ' + tag + '</td>' +
            '<td>' + h.correct + '/' + h.total + ' (' + h.pct + '%)</td>' +
            '<td>' + fmtDur(h.durationSec) + '</td>' +
          '</tr>'
        );
      }).join('') +
      '</tbody></table>'
    );
  }

  function renderFilters() {
    const wrap = $('yk-subject-filters');
    if (!wrap) return;
    if (state.catalog.length <= 1) {
      wrap.classList.add('yk-hidden');
      wrap.innerHTML = '';
      return;
    }
    wrap.classList.remove('yk-hidden');
    const chips = [{ id: 'all', name: 'Barcha fanlar' }].concat(state.catalog.map((b) => ({ id: b.id, name: b.name })));
    wrap.innerHTML = chips.map((c) => (
      '<button type="button" class="yk-chip' + (state.selectedBankId === c.id ? ' is-active' : '') + '" data-yk-bank="' + esc(c.id) + '">' + esc(c.name) + '</button>'
    )).join('');
  }

  function renderCatalog() {
    syncModeChrome();
    updateSummaryStats();
    renderFilters();
    const wrap = $('yk-catalog-list');
    if (!wrap) return;

    const banks = state.selectedBankId === 'all'
      ? state.catalog
      : state.catalog.filter((b) => b.id === state.selectedBankId);
    const q = (state.searchQuery || '').trim().toLowerCase();
    const statusFilter = state.statusFilter || 'all';

    if (!banks.length) {
      wrap.innerHTML = '<div class="yk-group"><div class="yk-group-meta">Hali admin tomonidan savollar bazasi kiritilmagan.</div></div>';
      return;
    }

    if (state.activeTab === 'subtest') {
      const blocks = banks.map((b) => {
        const allSubs = b.subtests || [];
        const bDone = allSubs.filter((s) => s.myStats && s.myStats.attempts > 0).length;
        const bPct = allSubs.length ? Math.round((bDone / allSubs.length) * 100) : 0;
        const filteredSubs = allSubs.filter((s) => {
          const isDone = !!(s.myStats && s.myStats.attempts > 0);
          if (statusFilter === 'done' && !isDone) return false;
          if (statusFilter === 'todo' && isDone) return false;
          if (q) {
            const hay = ((b.name || '') + ' ' + (s.code || '')).toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        if (!filteredSubs.length) return '';
        const cards = filteredSubs.map((s) => {
          const st = s.myStats || {};
          const hasDone = st.attempts > 0;
          const metaTxt = hasDone
            ? ('1-natija: ' + st.firstPct + '% · ' + st.attempts + ' urinish')
            : (s.count + ' ta savol');
          return (
            '<button type="button" class="yk-item' + (hasDone ? ' is-done' : '') + '" data-yk-open="subtest" data-bank-id="' + esc(b.id) + '" data-sub-idx="' + s.index + '">' +
              '<span class="yk-item-top">' +
                '<span class="yk-item-code">' + esc(s.code) + '</span>' +
                '<span class="yk-badge' + (hasDone ? ' yk-badge--ok' : '') + '">' + s.rangeStart + '–' + s.rangeEnd + '</span>' +
              '</span>' +
              '<span class="yk-item-bottom">' +
                '<span class="yk-item-meta">' + metaTxt + '</span>' +
                '<span class="yk-item-cta">' + (hasDone ? 'Ochish' : 'Boshlash') + ' →</span>' +
              '</span>' +
            '</button>'
          );
        }).join('');
        return (
          '<div class="yk-group">' +
            '<div class="yk-group-head">' +
              '<div>' +
                '<h2 class="yk-group-title">' + esc(b.name) + '</h2>' +
                '<span class="yk-group-meta">' + b.count + ' ta savol · ' + b.subtestCount + ' ta subtest · ' + bDone + '/' + b.subtestCount + ' bajarilgan</span>' +
              '</div>' +
              '<span class="yk-badge">' + bPct + '%</span>' +
            '</div>' +
            '<div class="yk-progress-bar yk-progress-bar--slim"><div class="yk-progress-fill" data-yk-fill="' + bPct + '"></div></div>' +
            '<div class="yk-grid">' + cards + '</div>' +
          '</div>'
        );
      }).filter(Boolean);

      wrap.innerHTML = blocks.length
        ? blocks.join('')
        : '<div class="yk-group"><div class="yk-group-meta">Qidiruv yoki filtr bo‘yicha subtest topilmadi.</div></div>';
      wrap.querySelectorAll('[data-yk-fill]').forEach((el) => {
        el.style.width = (el.getAttribute('data-yk-fill') || '0') + '%';
      });
    } else {
      const filteredBanks = banks.filter((b) => {
        const isDone = !!(b.myMockStats && b.myMockStats.attempts > 0);
        if (statusFilter === 'done' && !isDone) return false;
        if (statusFilter === 'todo' && isDone) return false;
        if (q && !(b.name || '').toLowerCase().includes(q)) return false;
        return true;
      });
      const doneMocksCount = banks.filter((b) => b.myMockStats && b.myMockStats.attempts > 0).length;
      if (!filteredBanks.length) {
        wrap.innerHTML = '<div class="yk-group"><div class="yk-group-meta">Qidiruv yoki filtr bo‘yicha Mock imtihon topilmadi.</div></div>';
        return;
      }
      wrap.innerHTML =
        '<div class="yk-group">' +
          '<div class="yk-group-head">' +
            '<div>' +
              '<h2 class="yk-group-title">Mock yakuniy imtihonlar</h2>' +
              '<span class="yk-group-meta">Har bir urinishda bazadan tasodifiy savollar olinadi</span>' +
            '</div>' +
            '<span class="yk-badge">' + doneMocksCount + '/' + banks.length + ' topshirilgan</span>' +
          '</div>' +
          '<div class="yk-grid">' + filteredBanks.map((b) => {
            const st = b.myMockStats || {};
            const hasDone = st.attempts > 0;
            const metaTxt = hasDone
              ? ('1-natija: ' + st.firstPct + '% · ' + st.attempts + ' urinish')
              : (b.count + ' savoldan ' + b.mockCount + ' tasi');
            return (
              '<button type="button" class="yk-item' + (hasDone ? ' is-done' : '') + '" data-yk-open="mock" data-bank-id="' + esc(b.id) + '">' +
                '<span class="yk-item-top">' +
                  '<span class="yk-item-code">' + esc(b.name) + '</span>' +
                  '<span class="yk-badge' + (hasDone ? ' yk-badge--ok' : '') + '">Mock · ' + b.mockCount + ' ta</span>' +
                '</span>' +
                '<span class="yk-item-bottom">' +
                  '<span class="yk-item-meta">' + metaTxt + '</span>' +
                  '<span class="yk-item-cta">' + (hasDone ? 'Qayta' : 'Boshlash') + ' →</span>' +
                '</span>' +
              '</button>'
            );
          }).join('') + '</div>' +
        '</div>';
    }
  }

  async function refreshCatalog() {
    try {
      const r = await fetch('/user/api/yakuniy/catalog', { credentials: 'same-origin', cache: 'no-store' });
      const d = await r.json();
      if (r.ok && d.ok) {
        if (d.csrfToken) syncCsrf(d.csrfToken);
        state.catalog = d.banks || [];
        renderCatalog();
      }
    } catch (_) {}
  }

  async function openDetailModal(type, bankId, subIndex) {
    const bank = state.catalog.find((b) => b.id === bankId);
    if (!bank) return;

    let title = bank.name + ' · Mock yakuniy';
    let subText = bank.count + ' ta savol ichidan random ' + bank.mockCount + ' ta';
    let pills = [
      bank.mockCount + ' ta random savol',
      'Variantlar aralash',
      'Oxirida tahlil',
    ];
    let q = 'type=mock&bankId=' + encodeURIComponent(bankId);

    if (type === 'subtest') {
      const s = (bank.subtests || []).find((x) => x.index === subIndex);
      if (!s) return;
      title = s.code;
      subText = bank.name + ' · ' + s.rangeStart + '–' + s.rangeEnd + ' savollar';
      pills = [
        s.count + ' ta savol',
        'Tartib saqlanadi',
        'Darhol yashil/qizil',
      ];
      q = 'type=subtest&bankId=' + encodeURIComponent(bankId) + '&subIndex=' + s.index;
    }

    state.modalTarget = { type, bankId, subIndex };
    $('yk-modal-title').textContent = title;
    $('yk-modal-sub').textContent = subText;
    $('yk-modal-pills').innerHTML = pills.map((p) => '<span class="yk-badge">' + esc(p) + '</span>').join('');
    $('yk-modal-top10').innerHTML = '<div class="yk-group-meta">Yuklanmoqda...</div>';
    $('yk-modal-history').innerHTML = '<div class="yk-group-meta">Yuklanmoqda...</div>';
    setModalTab('top10');
    $('yk-detail-modal').classList.remove('yk-hidden');

    try {
      const r = await fetch('/user/api/yakuniy/results?' + q, { credentials: 'same-origin', cache: 'no-store' });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || 'Yuklanmadi');
      if (d.csrfToken) syncCsrf(d.csrfToken);
      renderTop10Table($('yk-modal-top10'), d.top10);
      renderHistoryTable($('yk-modal-history'), d.myHistory);
    } catch (e) {
      $('yk-modal-top10').innerHTML = '<div class="yk-group-meta">' + esc(e.message) + '</div>';
    }
  }

  function closeModal() {
    $('yk-detail-modal')?.classList.add('yk-hidden');
  }

  function stopRunTimer() {
    if (state.run && state.run.timerId) {
      clearInterval(state.run.timerId);
      state.run.timerId = null;
    }
  }

  function hideConfirmBar() {
    $('yk-finish-confirm')?.classList.add('yk-hidden');
  }

  async function startQuiz({ type, bankId, subIndex = 0, onlyQuestionIds = null }) {
    if (state.starting) return;
    state.starting = true;
    const startBtn = $('yk-modal-start');
    if (startBtn) startBtn.disabled = true;
    stopRunTimer();
    hideConfirmBar();

    try {
      const url = type === 'subtest' ? '/user/api/yakuniy/subtest/start' : '/user/api/yakuniy/mock/start';
      const body = type === 'subtest'
        ? { bankId, subIndex, onlyQuestionIds }
        : { bankId, onlyQuestionIds };

      const { r, d } = await postJson(url, body);
      if (!r.ok || !d.ok) throw new Error(d.error || "Boshlab bo'lmadi");

      closeModal();
      state.run = {
        mode: type,
        bankId,
        subIndex,
        attemptId: d.attemptId || null,
        title: type === 'subtest' ? d.subtest.code : (d.bank.name + ' · Mock'),
        questions: d.questions || [],
        answers: {},
        curIdx: 0,
        startedAt: Date.now(),
        isRetryMistakes: !!d.isRetryMistakes,
        timerId: null,
      };

      state.run.timerId = setInterval(() => {
        if (!state.run) return;
        $('yk-run-timer').textContent = fmtDur((Date.now() - state.run.startedAt) / 1000);
      }, 1000);
      $('yk-run-timer').textContent = '00:00';

      switchView('runner');
      renderRunner();
    } catch (e) {
      closeModal();
      showAlert('Xato: ' + e.message, false);
    } finally {
      state.starting = false;
      if (startBtn) startBtn.disabled = false;
    }
  }

  function renderRunner() {
    const run = state.run;
    if (!run || !run.questions.length) return;
    const qs = run.questions;
    const q = qs[run.curIdx];
    const chosen = run.answers[q.qId];
    const answeredCount = Object.keys(run.answers).length;
    const isLast = run.curIdx >= qs.length - 1;
    const allDone = answeredCount >= qs.length;

    $('yk-run-title').textContent = run.title + (run.isRetryMistakes ? ' (Xatolar)' : '');
    $('yk-run-sub').textContent = 'Savol ' + (run.curIdx + 1) + ' / ' + qs.length;

    if (run.mode === 'subtest') {
      let ok = 0; let bad = 0;
      qs.forEach((item) => {
        const ch = run.answers[item.qId];
        if (typeof ch === 'number') { if (ch === item.correct) ok++; else bad++; }
      });
      $('yk-run-live-score').textContent = '✓ ' + ok + '  ·  ✕ ' + bad;
    } else {
      $('yk-run-live-score').textContent = answeredCount + ' / ' + qs.length;
    }

    $('yk-run-prog').style.width = Math.round(((run.curIdx + 1) / qs.length) * 100) + '%';
    const mapCnt = $('yk-map-count');
    if (mapCnt) mapCnt.textContent = answeredCount + ' / ' + qs.length + ' belgilandi';

    $('yk-run-pills').innerHTML = qs.map((item, idx) => {
      const ch = run.answers[item.qId];
      let cls = 'yk-pill';
      if (idx === run.curIdx) cls += ' is-cur';
      if (typeof ch === 'number') {
        if (run.mode === 'subtest') cls += (ch === item.correct ? ' is-ok' : ' is-bad');
        else cls += ' is-ans';
      }
      return '<button type="button" class="' + cls + '" data-yk-jump="' + idx + '">' + (idx + 1) + '</button>';
    }).join('');

    $('yk-q-text').textContent = (run.curIdx + 1) + '. ' + q.text;

    const locked = run.mode === 'subtest' && typeof chosen === 'number';
    $('yk-q-opts').innerHTML = q.options.map((optTxt, oi) => {
      let cls = 'yk-opt';
      let keyLabel = LETTERS[oi];
      if (run.mode === 'subtest' && locked) {
        if (oi === q.correct) { cls += ' is-correct'; keyLabel = '✓'; }
        else if (oi === chosen) { cls += ' is-wrong'; keyLabel = '✕'; }
      } else if (chosen === oi) {
        cls += ' is-selected';
      }
      return (
        '<button type="button" class="' + cls + '" data-yk-opt="' + oi + '"' + (locked ? ' disabled' : '') + '>' +
          '<span class="yk-opt-key">' + keyLabel + '</span>' +
          '<span class="yk-opt-txt">' + esc(optTxt) + '</span>' +
        '</button>'
      );
    }).join('');

    const fbEl = $('yk-q-feedback');
    if (fbEl) {
      if (run.mode === 'subtest' && locked) {
        const right = chosen === q.correct;
        fbEl.className = 'yk-feedback ' + (right ? 'yk-feedback--ok' : 'yk-feedback--bad');
        fbEl.textContent = right
          ? "To'g'ri javob!"
          : ("Noto'g'ri — to'g'ri javob: " + LETTERS[q.correct]);
        fbEl.classList.remove('yk-hidden');
      } else {
        fbEl.classList.add('yk-hidden');
      }
    }

    const expEl = $('yk-q-exp');
    if (expEl) {
      if (run.mode === 'subtest' && locked && q.explanation) {
        expEl.textContent = 'Izoh: ' + q.explanation;
        expEl.classList.remove('yk-hidden');
      } else {
        expEl.classList.add('yk-hidden');
      }
    }

    $('yk-q-prev').disabled = run.curIdx === 0;
    const nextBtn = $('yk-q-next');
    const finBtn = $('yk-run-finish');
    if (nextBtn) {
      nextBtn.disabled = isLast;
      nextBtn.classList.toggle('yk-btn-primary', !isLast && !allDone);
    }
    if (finBtn) {
      finBtn.classList.toggle('yk-btn-primary', isLast || allDone);
    }
  }

  async function submitRun() {
    const run = state.run;
    if (!run || state.finishing) return;
    state.finishing = true;
    const finBtn = $('yk-run-finish');
    if (finBtn) finBtn.disabled = true;
    hideConfirmBar();
    stopRunTimer();

    const durationSec = Math.max(1, Math.round((Date.now() - run.startedAt) / 1000));
    const url = run.mode === 'subtest' ? '/user/api/yakuniy/subtest/submit' : '/user/api/yakuniy/mock/submit';
    const body = run.mode === 'subtest'
      ? {
          bankId: run.bankId,
          subIndex: run.subIndex,
          answers: run.answers,
          questionIds: run.questions.map((q) => q.qId),
          durationSec,
          isRetryMistakes: run.isRetryMistakes,
        }
      : {
          attemptId: run.attemptId,
          answers: run.answers,
          durationSec,
        };

    try {
      const { r, d } = await postJson(url, body);
      if (!r.ok || !d.ok) throw new Error(d.error || 'Natija saqlanmadi');

      state.lastResult = d;
      state.run = null;
      state.showAllReview = false;
      const toggleBtn = $('yk-toggle-all-review');
      if (toggleBtn) toggleBtn.textContent = 'Barcha savollar';
      renderResult();
      setResultTab('review');
      switchView('result');
      refreshCatalog();
    } catch (e) {
      showAlert('Xato: ' + e.message, false);
    } finally {
      state.finishing = false;
      if (finBtn) finBtn.disabled = false;
    }
  }

  function handleFinishClick() {
    const run = state.run;
    if (!run) return;
    const unanswered = run.questions.length - Object.keys(run.answers).length;
    if (unanswered > 0) {
      const msgEl = $('yk-finish-msg');
      if (msgEl) msgEl.textContent = unanswered + ' ta savol javobsiz qoldi. Baribir yakunlaysizmi?';
      $('yk-finish-confirm')?.classList.remove('yk-hidden');
      return;
    }
    submitRun();
  }

  function renderResult() {
    const res = state.lastResult;
    if (!res) return;
    const sc = res.score || {};
    const wrongCount = Math.max(0, Number(sc.total || 0) - Number(sc.correct || 0));

    $('yk-res-title').textContent = (res.mode === 'subtest' ? res.subtest.code : res.bank.name + ' · Mock yakuniy');
    $('yk-res-pct').textContent = (sc.pct || 0) + '%';
    $('yk-res-ok').textContent = "To'g'ri: " + (sc.correct || 0) + ' / ' + (sc.total || 0);
    $('yk-res-bad').textContent = 'Xato: ' + wrongCount;
    $('yk-res-time').textContent = 'Vaqt: ' + fmtDur(sc.durationSec);
    $('yk-res-note').textContent = res.isFirstPublic
      ? '1-natijangiz ommaviy Top-10 jadvaliga qo\'shildi.'
      : (res.isRetryMistakes ? 'Xatolar mashqi shaxsiy tarixga saqlandi.' : 'Qayta urinish shaxsiy tarixga saqlandi.');

    const retryBtn = $('yk-retry-mistakes');
    const missCount = (res.mistakeQuestionIds || []).length;
    if (retryBtn) {
      retryBtn.classList.toggle('yk-hidden', missCount === 0);
      retryBtn.textContent = 'Faqat xatolardan qayta test (' + missCount + ' ta)';
    }

    renderTop10Table($('yk-res-top10'), res.top10);
    renderHistoryTable($('yk-res-history'), res.myHistory);
    renderReviewList();
  }

  function renderReviewList() {
    const res = state.lastResult;
    const wrap = $('yk-res-review');
    if (!res || !wrap) return;
    const items = (res.review || []).filter((item) => state.showAllReview || !item.isCorrect);
    if (!items.length) {
      wrap.innerHTML = '<div class="yk-group-meta">Barcha savollar to\'g\'ri topildi — xato yo\'q!</div>';
      return;
    }
    wrap.innerHTML = items.map((item) => {
      const chosenTxt = item.chosen >= 0 && item.options[item.chosen]
        ? (LETTERS[item.chosen] + ') ' + item.options[item.chosen])
        : 'Javob belgilanmagan';
      const corrTxt = LETTERS[item.correct] + ') ' + (item.options[item.correct] || '');
      return (
        '<div class="yk-rev-card ' + (item.isCorrect ? 'is-ok' : 'is-bad') + '">' +
          '<div><strong>' + item.num + '. ' + esc(item.text) + '</strong></div>' +
          (!item.isCorrect ? '<div class="yk-rev-line yk-rev-line--bad">Sizning javobingiz: ' + esc(chosenTxt) + '</div>' : '') +
          '<div class="yk-rev-line yk-rev-line--ok">To\'g\'ri javob: ' + esc(corrTxt) + '</div>' +
          (item.explanation ? '<div class="yk-exp">' + esc(item.explanation) + '</div>' : '') +
        '</div>'
      );
    }).join('');
  }

  document.addEventListener('DOMContentLoaded', () => {
    syncCsrf($('csrf-token')?.value || window.__CSRF_TOKEN || '');
    window.addEventListener('pageshow', (e) => { if (e.persisted) refreshCsrf(); });

    renderCatalog();
    if (!Array.isArray(window.__YK_CATALOG__)) {
      refreshCatalog();
    }
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) refreshCatalog();
    });

    $('yk-search')?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value || '';
      renderCatalog();
    });

    document.querySelectorAll('[data-yk-status]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.statusFilter = btn.getAttribute('data-yk-status') || 'all';
        document.querySelectorAll('[data-yk-status]').forEach((b) => {
          const act = b === btn;
          b.classList.toggle('is-active', act);
          b.setAttribute('aria-pressed', act ? 'true' : 'false');
        });
        renderCatalog();
      });
    });

    document.querySelectorAll('[data-yk-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.getAttribute('data-yk-tab') === 'mock' ? 'mock' : 'subtest';
        renderCatalog();
      });
    });

    document.querySelectorAll('[data-yk-nav]').forEach((link) => {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        state.activeTab = link.getAttribute('data-yk-nav') === 'mock' ? 'mock' : 'subtest';
        stopRunTimer();
        hideConfirmBar();
        state.run = null;
        switchView('catalog');
        renderCatalog();
      });
    });

    document.querySelectorAll('[data-yk-mtab]').forEach((btn) => {
      btn.addEventListener('click', () => setModalTab(btn.getAttribute('data-yk-mtab')));
    });

    document.querySelectorAll('[data-yk-rtab]').forEach((btn) => {
      btn.addEventListener('click', () => setResultTab(btn.getAttribute('data-yk-rtab')));
    });

    $('yk-subject-filters')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-yk-bank]');
      if (!btn) return;
      state.selectedBankId = btn.getAttribute('data-yk-bank') || 'all';
      renderCatalog();
    });

    $('yk-catalog-list')?.addEventListener('click', (e) => {
      const card = e.target.closest('[data-yk-open]');
      if (!card) return;
      openDetailModal(
        card.getAttribute('data-yk-open'),
        card.getAttribute('data-bank-id'),
        parseInt(card.getAttribute('data-sub-idx') || '0', 10)
      );
    });

    $('yk-modal-close')?.addEventListener('click', closeModal);
    $('yk-detail-modal')?.addEventListener('click', (e) => {
      if (e.target === $('yk-detail-modal')) closeModal();
    });
    $('yk-modal-start')?.addEventListener('click', () => {
      if (state.modalTarget) startQuiz(state.modalTarget);
    });

    $('yk-run-pills')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-yk-jump]');
      if (!b || !state.run) return;
      hideConfirmBar();
      state.run.curIdx = parseInt(b.getAttribute('data-yk-jump'), 10) || 0;
      renderRunner();
    });

    $('yk-q-opts')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-yk-opt]');
      if (!b || !state.run) return;
      const q = state.run.questions[state.run.curIdx];
      if (!q) return;
      if (state.run.mode === 'subtest' && typeof state.run.answers[q.qId] === 'number') return;
      hideConfirmBar();
      state.run.answers[q.qId] = parseInt(b.getAttribute('data-yk-opt'), 10);
      renderRunner();
    });

    $('yk-q-prev')?.addEventListener('click', () => {
      if (state.run && state.run.curIdx > 0) {
        hideConfirmBar();
        state.run.curIdx -= 1;
        renderRunner();
      }
    });
    $('yk-q-next')?.addEventListener('click', () => {
      if (state.run && state.run.curIdx < state.run.questions.length - 1) {
        hideConfirmBar();
        state.run.curIdx += 1;
        renderRunner();
      }
    });
    $('yk-run-exit')?.addEventListener('click', () => {
      stopRunTimer();
      hideConfirmBar();
      state.run = null;
      switchView('catalog');
    });
    $('yk-run-finish')?.addEventListener('click', handleFinishClick);
    $('yk-finish-cancel')?.addEventListener('click', hideConfirmBar);
    $('yk-finish-go')?.addEventListener('click', submitRun);

    $('yk-res-back')?.addEventListener('click', () => switchView('catalog'));
    $('yk-retry-mistakes')?.addEventListener('click', () => {
      const res = state.lastResult;
      if (!res || !res.mistakeQuestionIds?.length) return;
      startQuiz({
        type: res.mode,
        bankId: res.bank.id,
        subIndex: res.subtest ? res.subtest.index : 0,
        onlyQuestionIds: res.mistakeQuestionIds,
      });
    });

    $('yk-toggle-all-review')?.addEventListener('click', () => {
      state.showAllReview = !state.showAllReview;
      const btn = $('yk-toggle-all-review');
      if (btn) btn.textContent = state.showAllReview ? 'Faqat xatolar' : 'Barcha savollar';
      renderReviewList();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('yk-detail-modal')?.classList.contains('yk-hidden')) {
        closeModal();
        return;
      }
      if (!state.run || $('yk-view-runner')?.classList.contains('yk-hidden')) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      const qs = state.run.questions || [];
      const q = qs[state.run.curIdx];
      if (!q) return;

      if (e.key === 'ArrowRight' && state.run.curIdx < qs.length - 1) {
        hideConfirmBar();
        state.run.curIdx += 1;
        renderRunner();
        return;
      }
      if (e.key === 'ArrowLeft' && state.run.curIdx > 0) {
        hideConfirmBar();
        state.run.curIdx -= 1;
        renderRunner();
        return;
      }

      const low = e.key.toLowerCase();
      let idx = -1;
      if (/^[1-6]$/.test(low)) idx = parseInt(low, 10) - 1;
      else idx = LETTERS.map((l) => l.toLowerCase()).indexOf(low);

      if (idx >= 0 && idx < q.options.length) {
        if (state.run.mode === 'subtest' && typeof state.run.answers[q.qId] === 'number') return;
        hideConfirmBar();
        state.run.answers[q.qId] = idx;
        renderRunner();
      }
    });
  });
})();
