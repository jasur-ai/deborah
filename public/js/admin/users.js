/**
 * Deborah — Admin user management (AUTH C-08 + D-10)
 * -------------------------------------------------------------------
 * Ro'yxat + qidiruv (username/email) + filter (rol/status) + pagination.
 * Har user: [Bloklash] (sabab majburiy) / [Aktivlash] / [Rol] / [Sessiyalar].
 * CSRF: x-csrf-token header (global CSRF middleware).
 * A11y: native <button>, 44px min-height, role=alert live region.
 *
 * D-10: optimistic UI + rollback — action bosilganda row darhol busy holatga
 * o'tadi (server javobini kutmay), xatoda avvalgi holat qaytariladi.
 * i18n: window.__ADMIN_COPY__ (admin bloki, 4 til) — yo'q bo'lsa uz fallback.
 * `window.__adminUsers` API (EJS inline onclick) SAQLANADI.
 */
(function () {
  'use strict';

  var copy = {};
  try { copy = JSON.parse(window.__ADMIN_COPY__ || '{}'); } catch (_) {}
  function t(key, fallback) {
    var v = copy;
    var parts = String(key).split('.');
    for (var i = 0; i < parts.length && v; i++) v = v[parts[i]];
    return (typeof v === 'string' && v) ? v : (fallback || key);
  }
  function fmt(tpl, map) {
    return String(tpl).replace(/\{(\w+)\}/g, function (_, k) { return map[k] != null ? map[k] : '{' + k + '}'; });
  }

  const csrf = () => document.getElementById('csrf-token')?.value || '';

  function showAlert(msg, ok) {
    const el = document.getElementById('admin-alert');
    if (!el) return;
    el.textContent = msg;
    el.className = 'msg ' + (ok ? 'ok' : 'err');
    el.style.display = 'block';
    setTimeout(() => { el.style.display = 'none'; }, 5000);
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtDate(ts) {
    if (!ts) return '—';
    try { return new Date(ts).toLocaleString('uz-UZ'); } catch (_) { return '—'; }
  }

  const ROLE_LABELS = {
    student: 'Talaba',
    teacher: "O'qituvchi",
    teacher_pending: "O'qituvchi (kutilmoqda)",
    teacher_rejected: "O'qituvchi (rad)",
  };

  function roleLabelText(role) {
    return ROLE_LABELS[role] || (role ? String(role) + ' (muzlatilgan)' : 'Talaba');
  }

  function roleBadge(role) {
    const map = {
      student: 'role-pill--student',
      teacher: 'role-pill--teacher',
      teacher_pending: 'role-pill--pending',
      teacher_rejected: 'role-pill--rejected',
    };
    const cls = map[role] || 'role-pill--frozen';
    return '<span class="role-pill ' + cls + '">' + esc(roleLabelText(role)) + '</span>';
  }

  function statusBadge(status) {
    if (status === 'blocked') return '<span class="status-pill status-pill--blocked">' + esc(t('users.blocked', 'Bloklangan')) + '</span>';
    return '<span class="status-pill status-pill--active">' + esc(t('users.active', 'Faol')) + '</span>';
  }

  function escAttr(v) {
    return esc(v).replace(/\\/g, '\\\\');
  }

  function renderRows(users) {
    const tb = document.getElementById('users-tbody');
    if (!users.length) {
      tb.innerHTML = '<tr><td colspan="8"><div class="admin-empty">' + esc(t('users.empty', 'Foydalanuvchilar topilmadi')) + '</div></td></tr>';
      return;
    }
    tb.innerHTML = users.map((u, i) => {
      const uname = u.username || u.key;
      const curRole = u.role || 'student';
      const activeRoles = ['student', 'teacher'];
      const frozenOpt = activeRoles.includes(curRole)
        ? ''
        : '<option value="' + escAttr(curRole) + '" selected disabled>' + esc(roleLabelText(curRole)) + '</option>';
      const roleOptions = frozenOpt + activeRoles
        .map((r) => '<option value="' + r + '"' + (curRole === r ? ' selected' : '') + '>' + esc(roleLabelText(r)) + '</option>')
        .join('');
      const roleLabel = esc(t('users.roleLabel', 'Rol'));
      const btnBlock = esc(t('users.btnBlock', 'Bloklash'));
      const btnUnblock = esc(t('users.btnUnblock', 'Aktivlash'));
      const btnSessions = esc(t('users.btnSessions', 'Sessiyalar'));
      const btnDelete = esc(t('users.btnDelete', "O'chirish"));
      const testsCount = Number(u.tests || 0);
      return (
        '<tr class="dt-row">' +
        '<td data-label="#">' + ((currentPage - 1) * pageSize + i + 1) + '</td>' +
        '<td class="dt-cell-main"><span class="font-bold">' + esc(uname) + '</span>' +
        (u.name && u.name !== uname ? '<div class="text-muted" style="font-size:.72rem">' + esc(u.name) + '</div>' : '') +
        '</td>' +
        '<td class="text-muted" data-label="Email" style="font-size:.78rem">' + esc(u.email || '—') + '</td>' +
        '<td data-label="Rol">' +
        '<select data-role-key="' + escAttr(u.key) + '" data-prev-role="' + escAttr(curRole) + '" class="inp" aria-label="' + roleLabel + '" style="min-width:130px;padding:4px 8px;font-size:.75rem" ' +
        'onchange="window.__adminUsers && window.__adminUsers.changeRole(this)">' + roleOptions + '</select>' +
        '</td>' +
        '<td data-label="Status">' + statusBadge(u.status) + '</td>' +
        '<td class="dt-num" data-label="Testlar"><span class="badge badge-accent">' + testsCount + ' ta</span></td>' +
        '<td class="text-muted dt-ts" data-label="Sana" style="font-size:.76rem">' + fmtDate(u.created_at) + '</td>' +
        '<td class="dt-actions dt-cell-actions" data-label="Amallar">' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
        (u.status === 'blocked'
          ? '<button type="button" class="admin-edit-btn" onclick="window.__adminUsers.unblock(\'' + escAttr(u.key) + '\',\'' + escAttr(uname) + '\')" style="min-height:44px">' + btnUnblock + '</button>'
          : '<button type="button" class="admin-del-btn" onclick="window.__adminUsers.openBlock(\'' + escAttr(u.key) + '\',\'' + escAttr(uname) + '\')" style="min-height:44px">' + btnBlock + '</button>') +
        '<button type="button" class="admin-edit-btn" onclick="window.__adminUsers.revokeSessions(\'' + escAttr(u.key) + '\',\'' + escAttr(uname) + '\')" style="min-height:44px">' + btnSessions + '</button>' +
        '<button type="button" class="admin-del-btn" onclick="window.__adminUsers.deleteUser(\'' + escAttr(u.key) + '\',\'' + escAttr(uname) + '\')" style="min-height:44px" title="Foydalanuvchini o\u2018chirish">' + btnDelete + '</button>' +
        '</div>' +
        '</td>' +
        '</tr>'
      );
    }).join('');
  }

  let currentPage = 1;
  let pageSize = 25;
  let lastTotal = 0;
  let loadSeq = 0;

  function totalPagesOf(total) {
    return Math.max(1, Math.ceil((Number(total) || 0) / pageSize));
  }

  function updatePagination(total) {
    lastTotal = Number(total) || 0;
    const totalPages = totalPagesOf(lastTotal);
    const start = lastTotal === 0 ? 0 : (currentPage - 1) * pageSize + 1;
    const end = lastTotal === 0 ? 0 : Math.min(currentPage * pageSize, lastTotal);
    const rangeTxt = lastTotal > 0 ? (start + '–' + end + ' / ') : '';
    document.getElementById('users-total').textContent = rangeTxt + fmt(t('users.total', 'Jami: {n} ta foydalanuvchi'), { n: lastTotal });
    document.getElementById('users-page').textContent = currentPage + ' / ' + totalPages;
    document.getElementById('users-prev').disabled = currentPage <= 1;
    document.getElementById('users-next').disabled = currentPage >= totalPages;
  }

  async function loadUsers(page) {
    const reqSeq = ++loadSeq;
    currentPage = Math.max(1, parseInt(page, 10) || 1);
    const q = document.getElementById('users-q')?.value || '';
    const role = document.getElementById('users-role')?.value || '';
    const status = document.getElementById('users-status')?.value || '';
    const params = new URLSearchParams({ page: currentPage, pageSize });
    if (q) params.set('q', q);
    if (role) params.set('role', role);
    if (status) params.set('status', status);
    try {
      const r = await fetch('/admin/api/users?' + params.toString(), { credentials: 'same-origin' });
      const data = await r.json();
      if (reqSeq !== loadSeq) return;
      if (!r.ok) throw new Error(data.error || 'xato');
      const list = Array.isArray(data.users) ? data.users : [];
      const total = Number(data.total || 0);
      if (list.length === 0 && currentPage > 1 && total > 0) {
        return loadUsers(totalPagesOf(total));
      }
      renderRows(list);
      updatePagination(total);
    } catch (e) {
      if (reqSeq !== loadSeq) return;
      showAlert(fmt(t('users.loadFail', "Ro'yxat yuklab bo'lmadi: {err}"), { err: e.message }), false);
    }
  }

  function resetFilters() {
    const qEl = document.getElementById('users-q');
    const rEl = document.getElementById('users-role');
    const sEl = document.getElementById('users-status');
    if (qEl) qEl.value = '';
    if (rEl) rEl.value = '';
    if (sEl) sEl.value = '';
    loadUsers(1);
  }

  // ── Optimistic UI: row busy + rollback ──
  function findRow(key) {
    const sel = document.querySelector('[data-role-key="' + key + '"]');
    return sel ? sel.closest('tr') : null;
  }
  function setRowBusy(key, busy) {
    const row = findRow(key);
    if (!row) return;
    row.style.opacity = busy ? '0.55' : '';
    row.style.pointerEvents = busy ? 'none' : '';
    const btns = row.querySelectorAll('button, select');
    for (let i = 0; i < btns.length; i++) btns[i].disabled = busy;
  }
  function optimisticStatus(key, status) {
    const row = findRow(key);
    if (!row) return;
    const badge = row.querySelector('.status-pill');
    if (!badge) return;
    badge.className = status === 'blocked' ? 'status-pill status-pill--blocked' : 'status-pill status-pill--active';
    badge.textContent = status === 'blocked' ? t('users.blocked', 'Bloklangan') : t('users.active', 'Faol');
  }

  // ── Bloklash (sabab majburiy) ──
  let pendingBlockKey = null;
  let pendingBlockName = null;
  let blockOpener = null; // fokusni qaytarish uchun (D-10 §11 focus management)

  function trapTab(ev) {
    const modal = document.getElementById('block-modal');
    if (modal.hidden) return;
    const focusables = modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  }

  function openBlock(key, name) {
    pendingBlockKey = key;
    pendingBlockName = name;
    blockOpener = document.activeElement;
    document.getElementById('block-user-label').textContent = name;
    document.getElementById('block-reason').value = '';
    document.getElementById('block-reason-err').style.display = 'none';
    document.getElementById('block-modal').hidden = false;
    document.getElementById('block-reason').focus();
  }

  function closeBlockModal() {
    document.getElementById('block-modal').hidden = true;
    pendingBlockKey = null;
    if (blockOpener && typeof blockOpener.focus === 'function') blockOpener.focus();
    blockOpener = null;
  }

  async function confirmBlock() {
    const reason = document.getElementById('block-reason').value.trim();
    if (!reason) {
      document.getElementById('block-reason-err').style.display = 'block';
      return;
    }
    const key = pendingBlockKey;
    const name = pendingBlockName;
    // Optimistic: row darhol busy + bloklangan ko'rinish
    setRowBusy(key, true);
    optimisticStatus(key, 'blocked');
    try {
      const r = await fetch('/admin/api/users/block', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
        body: JSON.stringify({ key, reason }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'xato');
      showAlert(fmt(t('users.blockedOk', '{name} bloklandi'), { name }), true);
      closeBlockModal();
      loadUsers(currentPage);
    } catch (e) {
      // Rollback
      setRowBusy(key, false);
      optimisticStatus(key, 'active');
      closeBlockModal();
      showAlert(fmt(t('users.blockErr', 'Bloklash xato: {err}'), { err: e.message }), false);
    }
  }

  async function unblock(key, name) {
    if (!confirm(fmt(t('users.confirmUnblock', '{name} ni aktivlashtirasizmi?'), { name }))) return;
    // Optimistic
    setRowBusy(key, true);
    optimisticStatus(key, 'active');
    try {
      const r = await fetch('/admin/api/users/unblock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
        body: JSON.stringify({ key }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'xato');
      showAlert(fmt(t('users.unblockedOk', '{name} aktivlashtirildi'), { name }), true);
      loadUsers(currentPage);
    } catch (e) {
      // Rollback
      setRowBusy(key, false);
      optimisticStatus(key, 'blocked');
      showAlert(fmt(t('users.unblockErr', 'Aktivlash xato: {err}'), { err: e.message }), false);
    }
  }

  async function changeRole(sel) {
    const key = sel.getAttribute('data-role-key');
    const role = sel.value;
    const name = sel.closest('tr')?.querySelector('.font-bold')?.textContent || key;
    if (!confirm(fmt(t('users.confirmRole', '{name} rolini "{role}" ga o\'zgartirasizmi? (barcha sessiyalari bekor qilinadi)'), { name, role }))) {
      loadUsers(currentPage); // revert
      return;
    }
    // Optimistic: select allaqachon yangi qiymatda — row busy
    setRowBusy(key, true);
    try {
      const r = await fetch('/admin/api/users/role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
        body: JSON.stringify({ key, role }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'xato');
      showAlert(fmt(t('users.roleOk', "{name} roli o'zgartirildi → {role}"), { name, role }), true);
      loadUsers(currentPage);
    } catch (e) {
      // Rollback: select'ni avvalgi qiymatga qaytarish
      setRowBusy(key, false);
      const prev = sel.getAttribute('data-prev-role') || 'student';
      sel.value = prev;
      loadUsers(currentPage);
      showAlert(fmt(t('users.roleErr', "Rol o'zgartirish xato: {err}"), { err: e.message }), false);
    }
  }

  async function revokeSessions(key, name) {
    if (!confirm(fmt(t('users.confirmRevoke', '{name} ning barcha sessiyalarini yakunlaysizmi?'), { name }))) return;
    // Optimistic
    setRowBusy(key, true);
    try {
      const r = await fetch('/admin/api/users/revoke-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
        body: JSON.stringify({ key }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'xato');
      showAlert(fmt(t('users.revokeOk', '{name}: {n} ta sessiya yakunlandi'), { name, n: data.count || 0 }), true);
      setRowBusy(key, false);
    } catch (e) {
      // Rollback
      setRowBusy(key, false);
      showAlert(fmt(t('users.revokeErr', 'Sessiya yakunlash xato: {err}'), { err: e.message }), false);
    }
  }

  /* ── S34f: VIP grant/revoke + Delete (real endpointlar) ── */
  async function vipGrant(username) {
    if (!confirm(fmt(t('users.confirmVip', '{name} ga VIP berilsinmi? (vaqtinchalik parol yaratiladi)'), { name }))) return;
    try {
      const r = await fetch('/admin/api/vip/grant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
        body: JSON.stringify({ username }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'xato');
      const pass = data.vipPlainPassword || data.vipPass || '';
      if (pass) {
        prompt('VIP berildi! Vaqtinchalik parol (nusxalab qo\'ying):', pass);
      } else {
        showAlert(fmt(t('users.vipOk', '{name} — VIP berildi'), { name }), true);
      }
      loadUsers(currentPage);
    } catch (e) {
      showAlert('VIP berish xato: ' + e.message, false);
    }
  }
  async function vipRevoke(username) {
    if (!confirm(fmt(t('users.confirmVipRevoke', '{name} dan VIP olinadi. Davom etasizmi?'), { name }))) return;
    try {
      const r = await fetch('/admin/api/vip/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
        body: JSON.stringify({ username }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'xato');
      showAlert(fmt(t('users.vipRevokeOk', '{name} — VIP olib tashlandi'), { name }), true);
      loadUsers(currentPage);
    } catch (e) {
      showAlert('VIP olish xato: ' + e.message, false);
    }
  }
  async function deleteUser(key, name) {
    const typed = prompt('"' + name + '" foydalanuvchisini o\u2018chirish uchun username\u2018ni kiriting:', '');
    if (typed === null) return;
    if (typed !== name) { showAlert("Username mos kelmadi — bekor qilindi.", false); return; }
    setRowBusy(key, true);
    try {
      const r = await fetch('/admin/api/users/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
        body: JSON.stringify({ key }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || data.message || 'xato');
      showAlert(fmt(t('users.deleteOk', '{name} o\u2018chirildi'), { name }), true);
      loadUsers(currentPage);
    } catch (e) {
      setRowBusy(key, false);
      showAlert("O'chirish xato: " + e.message, false);
    }
  }

  // Global — inline onclick va tashqi chaqiruvlar uchun
  window.loadUsers = loadUsers;
  window.resetFilters = resetFilters;
  window.__adminUsers = {
    openBlock,
    closeBlockModal,
    confirmBlock,
    unblock,
    changeRole,
    revokeSessions,
    vipGrant,
    vipRevoke,
    deleteUser,
    loadUsers,
    resetFilters,
    prevPage: () => { if (currentPage > 1) loadUsers(currentPage - 1); },
    nextPage: () => { if (currentPage < totalPagesOf(lastTotal)) loadUsers(currentPage + 1); },
    getCurrentPage: () => currentPage,
  };

  // Enter qidiruv + debounce + pagination + filtrlar
  document.addEventListener('DOMContentLoaded', function () {
    loadUsers(1);
    const prevBtn = document.getElementById('users-prev');
    const nextBtn = document.getElementById('users-next');
    if (prevBtn) prevBtn.addEventListener('click', function () { if (currentPage > 1) loadUsers(currentPage - 1); });
    if (nextBtn) nextBtn.addEventListener('click', function () { if (currentPage < totalPagesOf(lastTotal)) loadUsers(currentPage + 1); });

    const filterBtn = document.getElementById('users-filter-btn');
    const resetBtn = document.getElementById('users-reset-btn');
    if (filterBtn) filterBtn.addEventListener('click', function () { loadUsers(1); });
    if (resetBtn) resetBtn.addEventListener('click', function () { resetFilters(); });

    document.querySelectorAll('[data-quick-role]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const r = btn.getAttribute('data-quick-role') || '';
        const roleSel = document.getElementById('users-role');
        if (roleSel) roleSel.value = (r === 'student' || r === 'teacher') ? r : '';
        loadUsers(1);
      });
    });

    const roleSel = document.getElementById('users-role');
    const statusSel = document.getElementById('users-status');
    if (roleSel) roleSel.addEventListener('change', function () { loadUsers(1); });
    if (statusSel) statusSel.addEventListener('change', function () { loadUsers(1); });

    const q = document.getElementById('users-q');
    if (q) {
      let debounceTimer = null;
      q.addEventListener('input', function () {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(function () { loadUsers(1); }, 300);
      });
      q.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); clearTimeout(debounceTimer); loadUsers(1); }
      });
    }
    // Modal ESC yopish + Tab trap (D-10 §11 focus management)
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !document.getElementById('block-modal').hidden) closeBlockModal();
      if (e.key === 'Tab' && !document.getElementById('block-modal').hidden) trapTab(e);
    });
  });
})();
