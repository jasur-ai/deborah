/**
 * Deborah — Student Subtestlar & Mock Yakuniy UI (/user/yakuniy)
 * -------------------------------------------------------------------
 * - Subtestlar: exact authored order & options; immediate green/red feedback
 * - Mock yakuniy: 25 random questions + shuffled options; feedback only at end
 * - Public Top-10: 1st attempt per username; Personal history: private retries
 * - Mistake-only retry: available at end screen for both Subtest and Mock
 */
(function () {
  'use strict';

  const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
  const $ = (id) => document.getElementById(id);
  const csrf = () => $('csrf-token')?.value || '';

  const state = {
    catalog: Array.isArray(window.__YK_CATALOG__) ? window.__YK_CATALOG__ : [],
    activeTab: 'subtest', // 'subtest' | 'mock'
    selectedBankId: 'all',
    modalTarget: null,    // { type: 'subtest'|'mock', bankId, subIndex?, title, subText }
    run: null,            // { mode, bankId, subIndex?, attemptId?, questions, answers, curIdx, startedAt, timerId, isRetryMistakes }
    lastResult: null,
    showAllReview: false,
  };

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
    showAlert._t = setTimeout(() => el.classList.add('yk-hidden'), 5000);
  }

  function switchView(name) {
    ['catalog', 'runner', 'result'].forEach((v) => {
      $('yk-view-' + v)?.classList.toggle('yk-hidden', v !== name);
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
        const tag = h.isFirstPublic ? '1-ommaviy' : (h.isRetryMistakes ? 'Xatolar mashqi' : 'Qayta urinish');
        return (
          '<tr>' +
            '<td>' + (history.length - i) + '-chi (' + tag + ')</td>' +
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
    renderFilters();
    const wrap = $('yk-catalog-list');
    if (!wrap) return;

    const banks = state.selectedBankId === 'all'
      ? state.catalog
      : state.catalog.filter((b) => b.id === state.selectedBankId);

    if (!banks.length) {
      wrap.innerHTML = '<div class="yk-group"><div class="yk-group-meta">Hali admin tomonidan savollar bazasi kiritilmagan.</div></div>';
      return;
    }

    if (state.activeTab === 'subtest') {
      wrap.innerHTML = banks.map((b) => {
        const cards = (b.subtests || []).map((s) => {
          const st = s.myStats || {};
          return (
            '<button type="button" class="yk-item" data-yk-open="subtest" data-bank-id="' + esc(b.id) + '" data-sub-idx="' + s.index + '">' +
              '<span class="yk-item-top">' +
                '<span class="yk-item-code">' + esc(s.code) + '</span>' +
                '<span class="yk-badge">' + s.rangeStart + '–' + s.rangeEnd + '</span>' +
              '</span>' +
              '<span class="yk-item-meta">' + (st.attempts ? ('1-natija: ' + st.firstPct + '% · ' + st.attempts + ' urinish') : (s.count + ' ta savol')) + '</span>' +
            '</button>'
          );
        }).join('');
        return (
          '<div class="yk-group">' +
            '<div class="yk-group-head">' +
              '<h2 class="yk-group-title">' + esc(b.name) + '</h2>' +
              '<span class="yk-group-meta">' + b.count + ' ta savol · ' + b.subtestCount + ' ta subtest</span>' +
            '</div>' +
            '<div class="yk-grid">' + cards + '</div>' +
          '</div>'
        );
      }).join('');
    } else {
      wrap.innerHTML = '<div class="yk-grid">' + banks.map((b) => {
        const st = b.myMockStats || {};
        return (
          '<button type="button" class="yk-item" data-yk-open="mock" data-bank-id="' + esc(b.id) + '">' +
            '<span class="yk-item-top">' +
              '<span class="yk-item-code">' + esc(b.name) + '</span>' +
              '<span class="yk-badge">Mock · ' + b.mockCount + ' ta</span>' +
            '</span>' +
            '<span class="yk-item-meta">' + (st.attempts ? ('1-natija: ' + st.firstPct + '% · ' + st.attempts + ' urinish') : ('Bazadan random ' + b.mockCount + ' ta savol')) + '</span>' +
          '</button>'
        );
      }).join('') + '</div>';
    }
  }

  async function refreshCatalog() {
    try {
      const r = await fetch('/user/api/yakuniy/catalog', { credentials: 'same-origin' });
      const d = await r.json();
      if (r.ok && d.ok) {
        state.catalog = d.banks || [];
        renderCatalog();
      }
    } catch (_) {}
  }

  async function openDetailModal(type, bankId, subIndex) {
    const bank = state.catalog.find((b) => b.id === bankId);
    if (!bank) return;

    let title = bank.name + ' — Mock Yakuniy';
    let subText = bank.count + ' ta savol ichidan random ' + bank.mockCount + ' ta (oxirida tahlil)';
    let q = 'type=mock&bankId=' + encodeURIComponent(bankId);

    if (type === 'subtest') {
      const s = (bank.subtests || []).find((x) => x.index === subIndex);
      if (!s) return;
      title = s.code;
      subText = bank.name + ' · ' + s.rangeStart + '–' + s.rangeEnd + ' savollar (darhol yashil/qizil)';
      q = 'type=subtest&bankId=' + encodeURIComponent(bankId) + '&subIndex=' + s.index;
    }

    state.modalTarget = { type, bankId, subIndex, title, subText };
    $('yk-modal-title').textContent = title;
    $('yk-modal-sub').textContent = subText;
    $('yk-modal-top10').innerHTML = '<div class="yk-group-meta">Yuklanmoqda...</div>';
    $('yk-modal-history').innerHTML = '<div class="yk-group-meta">Yuklanmoqda...</div>';
    $('yk-detail-modal').classList.remove('yk-hidden');

    try {
      const r = await fetch('/user/api/yakuniy/results?' + q, { credentials: 'same-origin' });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || 'Yuklanmadi');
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

  async function startQuiz({ type, bankId, subIndex = 0, onlyQuestionIds = null }) {
    closeModal();
    stopRunTimer();
    try {
      const url = type === 'subtest' ? '/user/api/yakuniy/subtest/start' : '/user/api/yakuniy/mock/start';
      const body = type === 'subtest'
        ? { bankId, subIndex, onlyQuestionIds }
        : { bankId, onlyQuestionIds };

      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
        credentials: 'same-origin',
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || 'Boshlab bo\'lmadi');

      state.run = {
        mode: type,
        bankId,
        subIndex,
        attemptId: d.attemptId || null,
        title: type === 'subtest' ? d.subtest.code : (d.bank.name + ' · Mock Yakuniy'),
        subText: type === 'subtest'
          ? (d.isRetryMistakes ? 'Faqat xato savollar qayta mashqi' : ('Subtest ' + d.subtest.rangeStart + '–' + d.subtest.rangeEnd))
          : (d.isRetryMistakes ? 'Mock xatolardan qayta mashq' : 'Random 25 savol · Variantlar aralashtirilgan'),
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
      showAlert('Xato: ' + e.message, false);
    }
  }

  function renderRunner() {
    const run = state.run;
    if (!run || !run.questions.length) return;
    const qs = run.questions;
    const q = qs[run.curIdx];
    const chosen = run.answers[q.qId];
    const answeredCount = Object.keys(run.answers).length;

    $('yk-run-title').textContent = run.title;
    $('yk-run-sub').textContent = run.subText + ' · Savol ' + (run.curIdx + 1) + ' / ' + qs.length;

    if (run.mode === 'subtest') {
      let ok = 0; let bad = 0;
      qs.forEach((item) => {
        const ch = run.answers[item.qId];
        if (typeof ch === 'number') { if (ch === item.correct) ok++; else bad++; }
      });
      $('yk-run-live-score').textContent = 'To\'g\'ri: ' + ok + ' · Xato: ' + bad;
    } else {
      $('yk-run-live-score').textContent = 'Belgilandi: ' + answeredCount + ' / ' + qs.length;
    }

    $('yk-run-prog').style.width = Math.round(((run.curIdx + 1) / qs.length) * 100) + '%';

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
      if (run.mode === 'subtest' && locked) {
        if (oi === q.correct) cls += ' is-correct';
        else if (oi === chosen) cls += ' is-wrong';
      } else if (chosen === oi) {
        cls += ' is-selected';
      }
      return (
        '<button type="button" class="' + cls + '" data-yk-opt="' + oi + '"' + (locked ? ' disabled' : '') + '>' +
          '<span class="yk-opt-key">' + LETTERS[oi] + '</span>' +
          '<span>' + esc(optTxt) + '</span>' +
        '</button>'
      );
    }).join('');

    const expEl = $('yk-q-exp');
    if (run.mode === 'subtest' && locked && q.explanation) {
      expEl.textContent = 'Izoh: ' + q.explanation;
      expEl.classList.remove('yk-hidden');
    } else {
      expEl.classList.add('yk-hidden');
    }

    $('yk-q-prev').disabled = run.curIdx === 0;
    $('yk-q-next').disabled = run.curIdx >= qs.length - 1;
  }

  async function finishRun() {
    const run = state.run;
    if (!run) return;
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
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
        credentials: 'same-origin',
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || 'Natija saqlanmadi');

      state.lastResult = d;
      state.run = null;
      state.showAllReview = false;
      renderResult();
      switchView('result');
      refreshCatalog();
    } catch (e) {
      showAlert('Xato: ' + e.message, false);
    }
  }

  function renderResult() {
    const res = state.lastResult;
    if (!res) return;
    const sc = res.score || {};
    $('yk-res-title').textContent = (res.mode === 'subtest' ? res.subtest.code : res.bank.name + ' · Mock Yakuniy') + ' — Natija';
    $('yk-res-badge').textContent = sc.correct + ' / ' + sc.total + ' (' + sc.pct + '%) · ' + fmtDur(sc.durationSec);
    $('yk-res-note').textContent = res.isFirstPublic
      ? 'Sizning 1-natijangiz ommaviy Top-10 jadvaliga yozildi.'
      : (res.isRetryMistakes ? 'Faqat xato savollar mashqi — faqat shaxsiy tarixingizga saqlandi.' : 'Qayta urinish faqat shaxsiy natijalaringizda saqlandi (omdaviy Top-10da 1-natija qoladi).');

    const retryBtn = $('yk-retry-mistakes');
    const missCount = (res.mistakeQuestionIds || []).length;
    if (retryBtn) {
      retryBtn.classList.toggle('yk-hidden', missCount === 0);
      retryBtn.textContent = 'Faqat xatolardan qayta test qilish (' + missCount + ' ta)';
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
      wrap.innerHTML = '<div class="yk-group-meta">Barcha savollar to\'g\'ri topildi! Xato yo\'q.</div>';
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
    renderCatalog();

    document.querySelectorAll('[data-yk-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.getAttribute('data-yk-tab');
        document.querySelectorAll('[data-yk-tab]').forEach((b) => {
          const act = b === btn;
          b.classList.toggle('is-active', act);
          b.setAttribute('aria-pressed', act ? 'true' : 'false');
        });
        renderCatalog();
      });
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
      state.run.curIdx = parseInt(b.getAttribute('data-yk-jump'), 10) || 0;
      renderRunner();
    });

    $('yk-q-opts')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-yk-opt]');
      if (!b || !state.run) return;
      const q = state.run.questions[state.run.curIdx];
      if (!q) return;
      if (state.run.mode === 'subtest' && typeof state.run.answers[q.qId] === 'number') return;
      state.run.answers[q.qId] = parseInt(b.getAttribute('data-yk-opt'), 10);
      renderRunner();
    });

    $('yk-q-prev')?.addEventListener('click', () => {
      if (state.run && state.run.curIdx > 0) {
        state.run.curIdx -= 1;
        renderRunner();
      }
    });
    $('yk-q-next')?.addEventListener('click', () => {
      if (state.run && state.run.curIdx < state.run.questions.length - 1) {
        state.run.curIdx += 1;
        renderRunner();
      }
    });
    $('yk-run-exit')?.addEventListener('click', () => {
      stopRunTimer();
      state.run = null;
      switchView('catalog');
    });
    $('yk-run-finish')?.addEventListener('click', finishRun);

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
      if (btn) btn.textContent = state.showAllReview ? 'Faqat xato savollarni ko\'rsatish' : 'Barcha savollarni ko\'rsatish';
      renderReviewList();
    });
  });
})();
