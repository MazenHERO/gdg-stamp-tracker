import { buildHubSignInUrl, createClient } from './api.js';
import { checkPending, createPendingStore, newRequestId, submitWrite } from './recovery.js';
import { escapeHtml, formatAwardSummary, pluralStamps, workspaceStore } from './state.js';
import { renderPolicyView } from './policy-view.js';
import { createStampView } from './stamp-view.js';
import { createOpsView } from './ops-view.js';
import { createActivitiesView } from './activities-view.js';

const config = window.STAMP_TRACKER_CONFIG || {};
const mainEl = document.getElementById('main');
const navEl = document.getElementById('app-nav');
const bannersEl = document.getElementById('status-banners');
const headerUserEl = document.getElementById('header-user');
const modalEl = document.getElementById('modal');
const toastRegion = document.getElementById('toast-region');
const themeToggle = document.getElementById('theme-toggle');
const backToHubEl = document.getElementById('back-to-hub');

if (config.hubUrl && backToHubEl) {
  backToHubEl.href = config.hubUrl;
}

// ───────────────────────── Theme ─────────────────────────

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = theme === 'dark' ? '#101827' : '#f6f8fc';
  if (themeToggle) {
    themeToggle.dataset.mode = theme;
    const label = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    themeToggle.setAttribute('aria-label', label);
    themeToggle.setAttribute('title', label);
  }
}

applyTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
themeToggle?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem('gdg-app-theme', next); } catch { /* ignore */ }
});

// ───────────────────────── Toast & Modal ─────────────────────────

let toastTimer = null;
function showToast(message, { error = false, actionLabel = '', onAction = null, durationMs = 7000 } = {}) {
  clearTimeout(toastTimer);
  toastRegion.innerHTML = '';
  const toast = document.createElement('div');
  toast.className = `toast ${error ? 'error' : ''}`;
  toast.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <div class="toast-actions">
      ${actionLabel ? `<button type="button" class="toast-action">${escapeHtml(actionLabel)}</button>` : ''}
      <button type="button" class="toast-dismiss" aria-label="Dismiss">&times;</button>
    </div>
  `;
  toast.querySelector('.toast-dismiss').addEventListener('click', () => toast.remove());
  if (actionLabel && onAction) {
    toast.querySelector('.toast-action').addEventListener('click', () => {
      toast.remove();
      onAction();
    });
  }
  toastRegion.append(toast);
  toastTimer = setTimeout(() => toast.remove(), durationMs);
}

function openModal(html, setup) {
  modalEl.innerHTML = html;
  if (typeof setup === 'function') setup(modalEl);
  if (!modalEl.open) modalEl.showModal();
}

function closeModal() {
  if (modalEl.open) modalEl.close();
  modalEl.innerHTML = '';
}

// ───────────────────────── App State ─────────────────────────

if (!config.supabaseUrl || !config.supabaseKey) {
  mainEl.innerHTML = `
    <section class="panel auth-card stack">
      <div class="spectrum" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
      <h1>Setup required</h1>
      <p class="muted">This deployment does not have a Supabase project URL or publishable key configured yet.</p>
      <p class="small muted">Configure <code>SUPABASE_URL</code> and <code>SUPABASE_PUBLISHABLE_KEY</code> in repository variables (see <code>docs/DEPLOYMENT.md</code>), or run <code>npm run dev</code> locally.</p>
      <div><a class="btn primary" href="${escapeHtml(config.hubUrl || 'https://mazenhero.github.io/gdg-aastmt-hub/')}">Back to Hub</a></div>
    </section>
  `;
} else {
  bootApp();
}

const DEFAULT_HUB_URL = 'https://mazenhero.github.io/gdg-aastmt-hub/';
const hubBaseUrl = () => config.hubUrl || DEFAULT_HUB_URL;
const isForbiddenError = error => Boolean(error && (error.status === 403 || error.hint === 'forbidden'));
const isMissingRpcError = error => Boolean(error && (error.status === 404 || error.code === 'PGRST202'));

function bootApp() {
  const api = createClient({ url: config.supabaseUrl, key: config.supabaseKey });
  const pending = createPendingStore();
  const workspace = workspaceStore.load();

  const urlParams = new URLSearchParams(window.location.search);
  const requestedSessionId = (urlParams.get('session') || '').trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestedSessionId)) {
    workspace.sessionId = requestedSessionId;
    workspace.tab = 'stamp';
    workspaceStore.save({ sessionId: requestedSessionId, tab: 'stamp' });
  }

  let me = null;
  let policy = null;
  let activeView = null;
  let opsViewInstance = null;
  let hasActiveAuthScreen = false;
  let signingInLocally = false;
  let checkingAccess = null;
  let online = navigator.onLine !== false;
  let pendingNotes = new Map(); // requestId -> 'not_saved' | 'unknown'
  let authLinkNotice = '';
  let mustSetPassword = false;

  // Safety net for legacy Supabase redirects with hash tokens.
  if (window.location.hash) {
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    if (hashParams.has('access_token') || hashParams.has('error_description')) {
      const consumed = api.consumeUrlSession(window.location.hash);
      try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch { /* ignore */ }
      if (consumed?.error) {
        authLinkNotice = consumed.error;
      } else if (consumed?.type === 'invite') {
        if (config.environment !== 'Local dev') {
          const acceptUrl = new URL(hubBaseUrl());
          acceptUrl.hash = '';
          acceptUrl.searchParams.set('acceptInvite', '1');
          try { window.location.replace(acceptUrl.toString()); } catch { /* ignore */ }
          return;
        }
        mustSetPassword = true;
      } else if (consumed?.type === 'recovery') {
        mustSetPassword = true;
      }
    }
  }

  api.onChange(nextSession => {
    if (!nextSession) {
      if (me || hasActiveAuthScreen) handleSignedOut();
      return;
    }
    if (!signingInLocally && !me && !hasActiveAuthScreen) {
      loadAuthenticatedApp();
    }
  });

  window.addEventListener('online', () => {
    online = true;
    renderBanners();
    if (me) resolvePendingOnReconnect();
  });
  window.addEventListener('offline', () => {
    online = false;
    renderBanners();
  });

  function renderBanners() {
    const blocks = [];
    if (!online) {
      blocks.push(`<div class="banner danger"><span><strong>No connection:</strong> Your selected session, student, and search remain open. Writes will wait until you are back online.</span></div>`);
    }
    if (me && policy?.status === 'demo') {
      blocks.push(`<div class="banner warn"><span><strong>DEMO MODE · practice only:</strong> Live awards are disabled until approved chapter rules are published.</span></div>`);
    }
    for (const op of pending.list()) {
      const state = pendingNotes.get(op.requestId) || 'unknown';
      const msg = state === 'not_saved'
        ? `Not yet saved: ${op.summary}. Safe to retry.`
        : `Checking connection for: ${op.summary}. Check status before retrying.`;
      blocks.push(`
        <div class="banner danger">
          <span>${escapeHtml(msg)}</span>
          <div class="banner-actions">
            <button type="button" class="secondary small-btn pending-check" data-rid="${escapeHtml(op.requestId)}">Check status</button>
            ${state === 'not_saved' ? `<button type="button" class="primary small-btn pending-retry" data-rid="${escapeHtml(op.requestId)}">Retry safely</button>` : ''}
            <button type="button" class="quiet small-btn pending-discard" data-rid="${escapeHtml(op.requestId)}">Discard</button>
          </div>
        </div>
      `);
    }
    bannersEl.innerHTML = blocks.join('');

    bannersEl.querySelectorAll('.pending-check').forEach(btn => {
      btn.addEventListener('click', () => handlePendingCheck(btn.dataset.rid));
    });
    bannersEl.querySelectorAll('.pending-retry').forEach(btn => {
      btn.addEventListener('click', () => handlePendingRetry(btn.dataset.rid));
    });
    bannersEl.querySelectorAll('.pending-discard').forEach(btn => {
      btn.addEventListener('click', () => {
        pending.remove(btn.dataset.rid);
        pendingNotes.delete(btn.dataset.rid);
        renderBanners();
      });
    });
  }

  async function handlePendingCheck(requestId) {
    const op = pending.get(requestId);
    if (!op) return;
    const res = await checkPending(api, pending, op);
    if (res.status === 'saved') {
      pendingNotes.delete(requestId);
      const summary = res.result.kind === 'award' ? `${formatAwardSummary(res.result)} Saved earlier — no duplicate added.` : 'Saved earlier.';
      showToast(summary);
      renderBanners();
      activeView?.refresh?.();
    } else if (res.status === 'rejected') {
      pendingNotes.delete(requestId);
      renderBanners();
      if (isForbiddenError(res.error)) {
        await handleForbidden(res.error);
      } else {
        showToast(res.error.message, { error: true });
      }
    } else {
      pendingNotes.set(requestId, res.status);
      renderBanners();
    }
  }

  async function handlePendingRetry(requestId) {
    const op = pending.get(requestId);
    if (!op) return;
    const res = await submitWrite(api, pending, op);
    if (res.status === 'saved') {
      pendingNotes.delete(requestId);
      const summary = res.result.kind === 'award' ? formatAwardSummary(res.result) : 'Saved.';
      showToast(summary);
      renderBanners();
      activeView?.refresh?.();
    } else if (res.status === 'rejected') {
      pendingNotes.delete(requestId);
      renderBanners();
      if (isForbiddenError(res.error)) {
        await handleForbidden(res.error);
      } else {
        showToast(res.error.message, { error: true });
      }
    } else {
      pendingNotes.set(requestId, res.status);
      renderBanners();
    }
  }

  async function resolvePendingOnReconnect() {
    for (const op of pending.list()) {
      await handlePendingCheck(op.requestId);
    }
  }

  function openUndoModal(entry, onDone) {
    const isOpening = entry.kind === 'opening_balance';
    openModal(`
      <form id="undo-modal-form" class="stack">
        <div class="panel-head" style="margin-bottom:0">
          <h2>${isOpening ? 'Correct opening balance' : 'Undo stamp award'}</h2>
          <button type="button" id="undo-cancel" class="quiet small-btn">Cancel</button>
        </div>
        <p class="muted small" style="margin:0">
          This records a correction entry in history (${Number(entry.stamps) >= 0 ? '-' : '+'}${Math.abs(Number(entry.stamps))} ${pluralStamps(entry.stamps)}) for <strong>${escapeHtml(entry.student_name)}</strong>.
        </p>
        <label class="field">Reason for correction *
          <input type="text" name="reason" required maxlength="160" value="${isOpening ? '' : 'Accidental tap'}" placeholder="Explain why this change is being reversed">
        </label>
        <p id="undo-modal-error" class="small" style="color:var(--danger-ink); margin:0" role="status"></p>
        <div class="row-wrap" style="justify-content:flex-end">
          <button type="submit" class="danger-btn">Confirm ${isOpening ? 'correction' : 'undo'}</button>
        </div>
      </form>
    `, modal => {
      modal.querySelector('#undo-cancel').addEventListener('click', closeModal);
      modal.querySelector('#undo-modal-form').addEventListener('submit', async e => {
        e.preventDefault();
        const reason = String(new FormData(e.currentTarget).get('reason') || '').trim();
        const errEl = modal.querySelector('#undo-modal-error');
        const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
        if (!reason) {
          errEl.textContent = 'Enter a reason for the correction.';
          return;
        }
        submitBtn.disabled = true;
        const op = {
          requestId: newRequestId(),
          fn: 'undo_entry',
          args: { p_request_id: null, p_entry_id: entry.entry_id, p_reason: reason },
          summary: `Undo ${entry.label} for ${entry.student_name}`,
          createdAt: Date.now(),
        };
        op.args.p_request_id = op.requestId;
        const outcome = await submitWrite(api, pending, op);
        submitBtn.disabled = false;
        renderBanners();
        if (outcome.status === 'saved') {
          closeModal();
          showToast(`Correction saved: ${formatAwardSummary(outcome.result)}`);
          if (onDone) await onDone();
        } else if (outcome.status === 'rejected') {
          if (isForbiddenError(outcome.error)) {
            closeModal();
            await handleForbidden(outcome.error);
          } else {
            errEl.textContent = outcome.error.message;
          }
        } else {
          closeModal();
          showToast('Connection lost — check status above before retrying.', { error: true });
        }
      });
    });
  }

  function renderHeaderUser() {
    if (!me) {
      headerUserEl.hidden = true;
      headerUserEl.innerHTML = '';
      return;
    }
    headerUserEl.hidden = false;
    headerUserEl.innerHTML = `
      <span class="role-pill">${escapeHtml(me.display_name)} · ${escapeHtml(me.role)}</span>
      <button type="button" id="sign-out-btn" class="quiet small-btn">Sign out</button>
    `;
    headerUserEl.querySelector('#sign-out-btn').addEventListener('click', async () => {
      await api.signOut();
      handleSignedOut();
    });
  }

  function availableTabs() {
    if (me?.role === 'operations') {
      return [
        { id: 'stamp', label: 'Stamp' },
        { id: 'activities', label: 'Activities' },
        { id: 'roster', label: 'Roster' },
        { id: 'sessions', label: 'Sessions' },
        { id: 'staff', label: 'Staff' },
        { id: 'rules', label: 'Rules' },
      ];
    }
    return [
      { id: 'stamp', label: 'Stamp' },
      { id: 'rules', label: 'Rules' },
    ];
  }

  function renderNav() {
    if (!me) {
      navEl.hidden = true;
      navEl.innerHTML = '';
      return;
    }
    const tabs = availableTabs();
    if (!tabs.some(t => t.id === workspace.tab)) {
      workspace.tab = 'stamp';
      workspaceStore.save({ tab: 'stamp' });
    }
    navEl.hidden = false;
    navEl.innerHTML = tabs.map(t => `
      <button type="button" class="nav-tab" data-tab="${t.id}" ${workspace.tab === t.id ? 'aria-current="page"' : ''}>
        ${escapeHtml(t.label)}
      </button>
    `).join('');

    navEl.querySelectorAll('.nav-tab').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
  }

  async function switchTab(tab) {
    workspace.tab = tab;
    workspaceStore.save({ tab });
    renderNav();
    if (activeView && activeView !== opsViewInstance) {
      activeView.destroy?.();
    }
    activeView = null;

    if (tab === 'stamp') {
      activeView = createStampView({
        container: mainEl,
        api,
        pending,
        policy,
        me,
        workspace,
        showToast,
        openUndoModal,
        openModal,
        closeModal,
        onForbidden: handleForbidden,
        onPendingChange: async () => renderBanners(),
      });
    } else if (tab === 'activities') {
      activeView = createActivitiesView({
        container: mainEl,
        api,
        showToast,
        onForbidden: handleForbidden,
      });
    } else if (tab === 'rules') {
      renderPolicyView({
        container: mainEl,
        policy,
        me,
        api,
        showToast,
        onForbidden: handleForbidden,
        onPolicyUpdated: async updated => {
          policy = updated;
          renderBanners();
          await switchTab('rules');
        },
      });
    } else {
      opsViewInstance ??= createOpsView({
        container: mainEl,
        api,
        pending,
        me,
        policy,
        hubUrl: hubBaseUrl(),
        showToast,
        openUndoModal,
        openModal,
        closeModal,
        onForbidden: handleForbidden,
        onPendingChange: async () => renderBanners(),
      });
      activeView = opsViewInstance;
      await opsViewInstance.render(tab);
    }
  }

  function renderSetPassword() {
    navEl.hidden = true;
    renderHeaderUser();
    renderBanners();
    mainEl.innerHTML = `
      <section class="panel auth-card stack">
        <div class="spectrum" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        <h1>Set your password</h1>
        <p class="muted small">Choose a password (at least 8 characters) to finish activating your GDG Stamp Tracker account.</p>
        <form id="set-password-form" class="stack">
          <label class="field">New password
            <input type="password" name="password" required minlength="8" autocomplete="new-password">
          </label>
          <p id="set-pw-error" class="small" style="color:var(--danger-ink); margin:0" role="status"></p>
          <button type="submit" class="primary">Save password &amp; continue</button>
        </form>
      </section>
    `;
    mainEl.querySelector('#set-password-form').addEventListener('submit', async e => {
      e.preventDefault();
      const pw = String(new FormData(e.currentTarget).get('password') || '');
      const errEl = mainEl.querySelector('#set-pw-error');
      try {
        await api.setPassword(pw);
        mustSetPassword = false;
        await loadAuthenticatedApp();
      } catch (error) {
        errEl.textContent = error.message;
      }
    });
  }

  function renderSignIn(errorBanner = '') {
    navEl.hidden = true;
    renderHeaderUser();
    renderBanners();
    const isDev = config.environment === 'Local dev';
    mainEl.innerHTML = `
      <section class="panel auth-card stack">
        <div class="spectrum" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        <h1>Staff sign-in</h1>
        <p class="muted small">Sign in with your GDG AASTMT staff account to record or manage loyalty-card stamps.</p>
        ${authLinkNotice ? `<div class="banner warn">${escapeHtml(authLinkNotice)}</div>` : ''}
        ${errorBanner ? `<div class="banner danger">${escapeHtml(errorBanner)}</div>` : ''}
        <form id="sign-in-form" class="stack">
          <label class="field">Email
            <input type="email" name="email" required autocomplete="email" placeholder="name@example.com">
          </label>
          <label class="field">Password
            <input type="password" name="password" required autocomplete="current-password">
          </label>
          <p id="sign-in-error" class="small" style="color:var(--danger-ink); margin:0" role="status"></p>
          <button type="submit" class="primary">Sign in</button>
        </form>
        <div class="row-wrap" style="justify-content:space-between">
          <button type="button" id="forgot-pw-btn" class="quiet small-btn">Reset password</button>
          ${isDev ? `<span class="badge demo">Local dev</span>` : ''}
        </div>
        ${isDev ? `
          <details>
            <summary class="small muted" style="cursor:pointer">Local dev test accounts</summary>
            <div class="row-wrap" style="margin-top:8px">
              <button type="button" class="secondary small-btn dev-fill" data-email="ops@gdg.test">Operations (ops@gdg.test)</button>
              <button type="button" class="secondary small-btn dev-fill" data-email="instructor@gdg.test">Instructor (instructor@gdg.test)</button>
              <button type="button" class="secondary small-btn dev-fill" data-email="instructor2@gdg.test">Instructor 2 (instructor2@gdg.test)</button>
            </div>
          </details>
        ` : ''}
      </section>
    `;

    const form = mainEl.querySelector('#sign-in-form');
    const errEl = mainEl.querySelector('#sign-in-error');
    form.addEventListener('submit', async e => {
      e.preventDefault();
      errEl.textContent = '';
      const fd = new FormData(form);
      const btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        signingInLocally = true;
        await api.signIn(String(fd.get('email') || ''), String(fd.get('password') || ''));
        authLinkNotice = '';
        await loadAuthenticatedApp();
      } catch (error) {
        errEl.textContent = error.message;
        btn.disabled = false;
      } finally {
        signingInLocally = false;
      }
    });

    mainEl.querySelector('#forgot-pw-btn').addEventListener('click', async () => {
      const email = form.querySelector('[name="email"]').value.trim();
      if (!email) {
        errEl.textContent = 'Enter your email above first, then tap Reset password.';
        return;
      }
      try {
        await api.requestPasswordReset(email, window.location.origin + window.location.pathname);
        showToast(`If an account exists for ${email}, a password reset email has been sent.`);
      } catch (error) {
        errEl.textContent = error.message;
      }
    });

    mainEl.querySelectorAll('.dev-fill').forEach(btn => {
      btn.addEventListener('click', () => {
        form.querySelector('[name="email"]').value = btn.dataset.email;
        form.querySelector('[name="password"]').value = 'stamp-demo';
      });
    });
  }

  function clearActiveState() {
    me = null;
    policy = null;
    hasActiveAuthScreen = false;
    activeView?.destroy?.();
    activeView = null;
    opsViewInstance = null;
    closeModal();
    renderHeaderUser();
    renderNav();
    renderBanners();
  }

  function handleSignedOut(errorBanner = '') {
    clearActiveState();
    if (config.environment !== 'Local dev') {
      redirectToHubSignIn();
    } else {
      renderSignIn(errorBanner);
    }
  }

  function redirectToHubSignIn() {
    navEl.hidden = true;
    renderHeaderUser();
    renderBanners();
    const signInUrl = buildHubSignInUrl(hubBaseUrl(), window.location.href);
    mainEl.innerHTML = `
      <section class="panel auth-card stack">
        <div class="spectrum" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        <h1>Redirecting to GDG Hub sign-in...</h1>
        <p class="muted small">Sign in once through the shared GDG AASTMT Hub to continue to Stamp Tracker.</p>
        <div class="row-wrap">
          <a class="btn primary" href="${escapeHtml(signInUrl)}">Continue to GDG Hub sign-in</a>
        </div>
      </section>
    `;
    if (!config.noRedirect) {
      try { window.location.replace(signInUrl); } catch { /* ignore */ }
    }
  }

  function renderNoStaffAccess(access = null, reasonBanner = '') {
    clearActiveState();
    hasActiveAuthScreen = true;
    const displayName = access?.display_name || api.session?.user?.email || 'Signed-in user';
    const email = access?.email || api.session?.user?.email || '';
    const hubUrl = hubBaseUrl();
    mainEl.innerHTML = `
      <section class="panel auth-card stack">
        <div class="spectrum" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        <h1>No staff access assigned</h1>
        <p class="muted small">
          Signed in as <strong>${escapeHtml(displayName)}</strong>${email && email !== displayName ? ` (${escapeHtml(email)})` : ''}.
        </p>
        ${reasonBanner ? `<div class="banner warn">${escapeHtml(reasonBanner)}</div>` : ''}
        <p class="muted">
          Your account does not currently have Stamp Tracker access or any assigned open sessions. Ask Operations to invite or assign you from the Hub.
        </p>
        <div class="row-wrap">
          <a class="btn primary" href="${escapeHtml(hubUrl)}">Back to Hub</a>
          <button type="button" id="no-access-sign-out" class="secondary">Sign out</button>
        </div>
      </section>
    `;
    mainEl.querySelector('#no-access-sign-out').addEventListener('click', async () => {
      await api.signOut();
      handleSignedOut();
    });
  }

  async function fetchHubAccess() {
    try {
      return await api.rpc('my_hub_access');
    } catch (error) {
      if (isMissingRpcError(error)) return null;
      throw error;
    }
  }

  async function handleForbidden(error) {
    showToast(error?.message || 'Your access changed.', { error: true });
    if (checkingAccess) return checkingAccess;
    checkingAccess = (async () => {
      try {
        const access = await fetchHubAccess();
        if (access && !access.has_stamp_access) {
          renderNoStaffAccess(access, error?.message || '');
          return;
        }
        [me, policy] = await Promise.all([api.rpc('whoami'), api.rpc('get_policy')]);
        hasActiveAuthScreen = true;
        if (access && !access.is_operations) {
          const allowed = new Set((access.assigned_sessions || []).map(s => s.id));
          if (workspace.sessionId && !allowed.has(workspace.sessionId)) {
            workspace.sessionId = access.assigned_sessions?.[0]?.id || '';
            workspace.studentId = '';
            workspaceStore.save({ sessionId: workspace.sessionId, studentId: '' });
          }
        }
        renderHeaderUser();
        renderBanners();
        renderNav();
        await switchTab(workspace.tab);
      } catch (recheckErr) {
        if (recheckErr.auth) {
          await api.signOut();
          handleSignedOut();
        } else if (isForbiddenError(recheckErr)) {
          renderNoStaffAccess(null, recheckErr.message || error?.message || '');
        }
      } finally {
        checkingAccess = null;
      }
    })();
    return checkingAccess;
  }

  async function loadAuthenticatedApp() {
    if (!api.session) {
      handleSignedOut();
      return;
    }
    if (mustSetPassword) {
      renderSetPassword();
      return;
    }
    try {
      const access = await fetchHubAccess();
      if (access && !access.has_stamp_access) {
        renderNoStaffAccess(access);
        return;
      }
      [me, policy] = await Promise.all([api.rpc('whoami'), api.rpc('get_policy')]);
      hasActiveAuthScreen = true;
      renderHeaderUser();
      await resolvePendingOnReconnect();
      renderBanners();
      renderNav();
      await switchTab(workspace.tab);
    } catch (error) {
      if (error.auth) {
        await api.signOut();
        handleSignedOut();
      } else if (isForbiddenError(error)) {
        renderNoStaffAccess(null, error.message);
      } else if (error.network) {
        mainEl.innerHTML = `
          <section class="panel auth-card stack">
            <h2>Cannot reach server</h2>
            <p class="muted">${escapeHtml(error.message)}</p>
            <button type="button" id="retry-boot" class="primary">Retry</button>
          </section>
        `;
        mainEl.querySelector('#retry-boot').addEventListener('click', loadAuthenticatedApp);
      } else if (config.environment !== 'Local dev') {
        renderNoStaffAccess(null, error.message);
      } else {
        renderSignIn(error.message);
      }
    }
  }

  loadAuthenticatedApp();
}
