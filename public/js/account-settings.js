/**
 * Deborah — Account settings client (AUTH A-29)
 * ---------------------------------------------------------------
 * - Password change: POST /api/password/change (reauth + NIST + revoke)
 * - Email change (double opt-in): request → kod yangi email'ga → verify
 * - Security events feed: GET /api/account/security-events (PII-minimal)
 * CSRF: head.ejs global fetch interceptor X-CSRF-Token avtomatik qo'shadi.
 */
(function () {
  'use strict';

  document.addEventListener('DOMContentLoaded', function () {
    var copy = window.__ACCOUNT_COPY__ || {};
    var EMPTY = '\u2014';

    function showMsg(el, ok, text) {
      el.style.display = '';
      el.className = 'verdict ' + (ok ? 'ok' : 'fail');
      el.textContent = text || '';
    }
    function showToast(title, body, ok) {
      var stack = document.getElementById('pw-toast-stack');
      if (!stack) return;
      var el = document.createElement('div');
      el.className = 'pw-toast ' + (ok ? 'pw-toast--ok' : 'pw-toast--err');
      var ico = document.createElement('span');
      ico.className = 'pw-toast-ico';
      ico.textContent = ok ? '✓' : '!';
      var box = document.createElement('div');
      box.className = 'pw-toast-content';
      var t = document.createElement('div');
      t.className = 'pw-toast-title';
      t.textContent = title || '';
      box.appendChild(t);
      if (body) {
        var b = document.createElement('div');
        b.className = 'pw-toast-body';
        b.textContent = body;
        box.appendChild(b);
      }
      var close = document.createElement('button');
      close.type = 'button';
      close.className = 'pw-toast-close';
      close.setAttribute('aria-label', 'Yopish');
      close.textContent = '×';
      close.addEventListener('click', function () { el.remove(); });
      el.appendChild(ico);
      el.appendChild(box);
      el.appendChild(close);
      stack.appendChild(el);
      setTimeout(function () { if (el.parentNode) el.remove(); }, 6000);
    }
    function fmtTime(ts) {
      if (!ts) return EMPTY;
      var d = new Date(ts);
      var p = function (n) { return String(n).padStart(2, '0'); };
      return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    // ── Password change ──
    var pwBtn = document.getElementById('pw-change-btn');
    var pwInput = document.getElementById('pw-new');
    if (pwBtn && pwInput) {
      pwInput.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          pwBtn.click();
        }
      });
      var defaultPwErrs = {
        required: 'Yangi parolni kiriting',
        passwordMin: 'Parol kamida 8 belgidan iborat bo‘lishi kerak',
        passwordMax: 'Parol juda uzun (maksimum 128 belgi)',
        passwordWeak: 'Parolda kamida bitta harf va bitta raqam bo‘lishi kerak',
        passwordReuse: 'Yangi parol eski parol bilan bir xil',
        passwordStrength: 'Parol juda oddiy — kuchliroq parol tanlang',
        passwordBreached: "Bu parol ochiq ro'yxatlarda topilgan — boshqasini tanlang",
        'not-found': 'Foydalanuvchi topilmadi'
      };
      var pwBtnHtml = pwBtn.innerHTML;
      function sendPwChange(newPassword, retried) {
        return fetch('/api/password/change', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ newPassword: newPassword }),
        }).then(function (r) {
          return r.json().catch(function () { return {}; }).then(function (j) {
            return { status: r.status, body: j };
          });
        }).then(function (res) {
          if (res.status === 403 && res.body && /csrf/i.test(String(res.body.error || '')) && !retried) {
            return fetch('/api/csrf-token', { credentials: 'same-origin', cache: 'no-store' })
              .then(function (cr) { return cr.json(); })
              .then(function (cd) {
                if (cd && cd.csrfToken) window.__CSRF_TOKEN = cd.csrfToken;
                return sendPwChange(newPassword, true);
              });
          }
          return res;
        });
      }
      pwBtn.addEventListener('click', function () {
        var msg = document.getElementById('pw-msg');
        var newPassword = pwInput.value;
        // 12/2026: joriy parol talab qilinmaydi — yangi parolni o'rnatish yetarli
        if (!newPassword) {
          var reqText = copy.requiredNewMsg || defaultPwErrs.required;
          showMsg(msg, false, reqText);
          return;
        }
        pwBtn.disabled = true;
        pwBtn.textContent = 'Saqlanmoqda...';
        sendPwChange(newPassword, false).then(function (res) {
          pwBtn.disabled = false;
          pwBtn.innerHTML = pwBtnHtml;
          var j = res.body || {};
          if (res.status >= 200 && res.status < 300 && j.ok) {
            var okText = j.message || copy.passwordChanged || "Parolingiz muvaffaqiyatli o'zgartirildi!";
            showMsg(msg, true, okText);
            showToast("Parol o'zgartirildi", okText, true);
            pwInput.value = '';
          } else {
            var errText = (copy.passwordErrors && copy.passwordErrors[j.error]) || defaultPwErrs[j.error] || j.message || j.error || 'Xatolik';
            showMsg(msg, false, errText);
            showToast("Parol o'zgartirilmadi", errText, false);
          }
        }).catch(function () {
          pwBtn.disabled = false;
          pwBtn.innerHTML = pwBtnHtml;
          var netText = copy.networkError || 'Ulanishda muammo';
          showMsg(msg, false, netText);
          showToast("Parol o'zgartirilmadi", netText, false);
        });
      });
    }

    // ── Security events feed ──
    var eventsList = document.getElementById('events-list');
    if (eventsList) {
      var evCopy = copy.events || {};
      fetch('/api/account/security-events', { credentials: 'same-origin' })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          var items = (j && j.events) || [];
          if (!items.length) {
            eventsList.innerHTML = '<div style="font-size:.8rem;color:var(--deborah-semantic-color-text-muted)">' + esc(copy.eventsEmpty || "Hozircha hodisalar yo'q") + '</div>';
            return;
          }
          var html = items.map(function (e) {
            var label = evCopy[e.type] || evCopy.unknown || e.type;
            var meta = [e.device, e.browser].filter(Boolean).join(' / ');
            if (e.city) meta = meta ? meta + ' \u00b7 ' + e.city : e.city;
            return '<div style="display:flex;gap:10px;align-items:flex-start;padding:9px 0;border-bottom:1px solid var(--deborah-semantic-color-border-default)">' +
              '<div style="min-width:0;flex:1">' +
              '<div style="font-size:.85rem;font-weight:700;color:var(--deborah-semantic-color-text-primary)">' + esc(label) + '</div>' +
              '<div style="font-size:.74rem;color:var(--deborah-semantic-color-text-muted)">' + esc(meta || '') + '</div>' +
              '</div>' +
              '<div style="font-size:.72rem;color:var(--deborah-semantic-color-text-muted);white-space:nowrap">' + fmtTime(e.ts) + '</div>' +
              '</div>';
          }).join('');
          eventsList.innerHTML = html;
        })
        .catch(function () {
          eventsList.innerHTML = '<div style="font-size:.8rem;color:var(--deborah-semantic-color-text-muted)">' + esc(copy.eventsEmpty || '') + '</div>';
        });
    }

    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
  });
})();
