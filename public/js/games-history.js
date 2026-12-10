/**
 * Deborah — "O'yinlar" sahifasi (shoxsupa va har bir savol/vaqt natijalari)
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v === undefined || v === null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const modal = $('gh-detail-modal');
  const closeBtn = $('gh-modal-close');
  const doneBtn = $('gh-modal-done');

  function closeModal() {
    if (modal) modal.hidden = true;
  }

  if (closeBtn) closeBtn.addEventListener('click', closeModal);
  if (doneBtn) doneBtn.addEventListener('click', closeModal);
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal && !modal.hidden) closeModal();
  });

  function fmtSec(ms) {
    if (ms === null || ms === undefined) return '—';
    return (Number(ms) / 1000).toFixed(1) + 's';
  }

  function renderGameDetail(game) {
    if (!game) return;
    const lc = game.lifecycle || {};
    const statusLabel = lc.isArchived
      ? `Arxiv (1 yil saqlanadi · ${lc.daysLeftInStage || 0} kun qoldi)`
      : `Faol (1 oy saqlanadi · ${lc.daysLeftInStage || 0} kun qoldi)`;

    $('gh-modal-lifecycle').textContent = statusLabel;
    $('gh-modal-title').textContent = game.title || "Cast o'yini";
    const dt = game.endedAt ? new Date(game.endedAt).toLocaleString('uz-UZ') : '';
    $('gh-modal-meta').textContent =
      `${dt} · ${game.playerCount || 0} o'yinchi · ${game.questionCount || 0} savol`;

    const repLink = $('gh-modal-report-link');
    if (repLink) repLink.href = `/cast/${encodeURIComponent(game.sessionId)}/results`;

    const players = Array.isArray(game.players) ? game.players : [];
    const questions = Array.isArray(game.questions) ? game.questions : [];

    // Podium pedestals
    const podWrap = $('gh-podium');
    if (podWrap) {
      if (!players.length) {
        podWrap.innerHTML = '<div class="gh-no-players">Bu o‘yinda javoblar qayd etilmagan.</div>';
      } else {
        const top3 = players.slice(0, 3);
        const order = top3.length >= 3 ? [top3[1], top3[0], top3[2]] : top3;
        podWrap.innerHTML = order.map((p) => {
          const r = Number(p.rank) || 1;
          return `<div class="gh-ped r${Math.min(3, r)}">` +
            `<div class="gh-ped-badge">${esc(r)}</div>` +
            `<div class="gh-ped-name">${esc(p.displayAlias || '—')}</div>` +
            `<div class="gh-ped-score">${esc(p.score)} ball</div>` +
            `<div class="gh-ped-meta">${p.correctCount}/${game.questionCount || 0} · ${fmtSec(p.avgTimeMs)}</div>` +
            `<div class="gh-ped-block">${esc(r)}-o‘rin</div>` +
            `</div>`;
        }).join('');
      }
    }

    // Leaderboard table
    const pBody = $('gh-players-body');
    if (pBody) {
      if (!players.length) {
        pBody.innerHTML = '<tr><td colspan="7">Ishtirokchi topilmadi</td></tr>';
      } else {
        pBody.innerHTML = players.map((p) => `<tr>
          <td><b>${esc(p.rank)}</b></td>
          <td>${esc(p.displayAlias || '—')}</td>
          <td><b>${esc(p.score)}</b></td>
          <td>${p.correctCount}/${game.questionCount || 0}</td>
          <td>${p.accuracyPercent || 0}%</td>
          <td>${fmtSec(p.totalTimeMs)}</td>
          <td>${fmtSec(p.avgTimeMs)}</td>
        </tr>`).join('');
      }
    }

    // Question matrix
    const mHead = $('gh-matrix-head');
    const mBody = $('gh-matrix-body');
    const qLeg = $('gh-qlegend');
    if (mHead && mBody) {
      if (!players.length || !questions.length) {
        mHead.innerHTML = '';
        mBody.innerHTML = '<tr><td>Savol va javob ma’lumotlari mavjud emas.</td></tr>';
        if (qLeg) qLeg.innerHTML = '';
      } else {
        const qCols = questions.map((q, i) => `<th title="${esc(q.text || '')}">S${i + 1}</th>`).join('');
        mHead.innerHTML = `<tr><th>O‘yinchi</th><th>Ball</th>${qCols}</tr>`;
        mBody.innerHTML = players.map((p) => {
          const cells = questions.map((q) => {
            const ans = Array.isArray(p.answers) ? p.answers.find((a) => a.questionId === q.id) : null;
            if (!ans || !ans.answered) return '<td class="gh-mx-miss">—</td>';
            const cls = ans.isCorrect ? 'gh-mx-ok' : 'gh-mx-bad';
            const mark = ans.isCorrect ? '✓' : '✕';
            const opt = (ans.selectedLetters || []).join(', ') || '—';
            return `<td class="${cls}">${mark} ${esc(opt)}<span class="gh-mx-sub">${fmtSec(ans.timeMs)} · +${ans.points || 0}</span></td>`;
          }).join('');
          return `<tr><td><b>${esc(p.rank)}.</b> ${esc(p.displayAlias || '—')}</td><td><b>${esc(p.score)}</b></td>${cells}</tr>`;
        }).join('');
        if (qLeg) {
          qLeg.innerHTML = questions.map((q, i) =>
            `<li><b>S${i + 1}:</b> ${esc(q.text || '')} (To‘g‘ri: ${esc((q.correctLetters || []).join(', ') || '—')})</li>`
          ).join('');
        }
      }
    }
  }

  async function openGame(sessionId) {
    if (!sessionId || !modal) return;
    modal.hidden = false;
    $('gh-modal-title').textContent = 'Yuklanmoqda…';
    try {
      const r = await fetch(`/user/api/games/${encodeURIComponent(sessionId)}`, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      });
      const data = await r.json();
      if (!r.ok || !data.ok || !data.game) {
        $('gh-modal-title').textContent = data.error || "O'yin topilmadi";
        return;
      }
      renderGameDetail(data.game);
    } catch (_) {
      $('gh-modal-title').textContent = 'Yuklashda xatolik';
    }
  }

  document.querySelectorAll('[data-open-game]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openGame(btn.dataset.openGame);
    });
  });

  try {
    const bootEl = $('gh-boot');
    const boot = bootEl ? JSON.parse(bootEl.textContent || '{}') : {};
    const urlId = new URLSearchParams(window.location.search).get('game') || '';
    const initialId = boot.initialGameId || urlId;
    if (initialId) openGame(initialId);
  } catch (_) {}
})();
