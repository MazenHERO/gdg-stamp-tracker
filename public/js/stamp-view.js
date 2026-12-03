import {
  escapeHtml,
  formatAwardSummary,
  formatCairoDate,
  formatCairoTime,
  pluralStamps,
  workspaceStore,
} from './state.js';
import { newRequestId, submitWrite } from './recovery.js';

export function createStampView({ container, api, pending, policy, workspace, showToast, openUndoModal, onForbidden, onPendingChange }) {
  const isForbidden = err => Boolean(err && (err.status === 403 || err.hint === 'forbidden'));
  let sessions = [];
  let searchResults = [];
  let activeCard = null;
  let searchTimer = null;
  let disposed = false;

  container.innerHTML = `
    <div class="stamp-shell">
      <section class="panel" aria-labelledby="session-pick-heading">
        <div class="panel-head" style="margin-bottom:8px">
          <h2 id="session-pick-heading">Session &amp; Student Lookup</h2>
          <button type="button" id="refresh-sessions" class="quiet small-btn">Refresh</button>
        </div>
        <div class="grid-2">
          <label class="field">Active session
            <select id="session-select" aria-label="Active session"></select>
          </label>
          <label class="field">Find student by name or ID
            <input id="student-search" type="search" autocomplete="off" placeholder="e.g. Mariam or 00412" value="${escapeHtml(workspace.query)}">
          </label>
        </div>
        <p id="session-hint" class="small muted" style="margin:8px 0 0"></p>
        <div id="search-results" class="search-results" role="region" aria-label="Matching students"></div>
      </section>

      <section id="student-card-panel" class="panel" hidden aria-live="polite"></section>
    </div>
  `;

  const sessionSelect = container.querySelector('#session-select');
  const searchInput = container.querySelector('#student-search');
  const sessionHint = container.querySelector('#session-hint');
  const resultsEl = container.querySelector('#search-results');
  const cardPanel = container.querySelector('#student-card-panel');

  container.querySelector('#refresh-sessions').addEventListener('click', () => loadSessions({ refreshCard: true }));

  sessionSelect.addEventListener('change', () => {
    workspace.sessionId = sessionSelect.value;
    workspaceStore.save({ sessionId: workspace.sessionId, studentId: workspace.studentId });
    renderSessionHint();
    if (workspace.query.trim()) runSearch(workspace.query);
    if (workspace.studentId) loadStudentCard(workspace.studentId);
  });

  searchInput.addEventListener('input', () => {
    workspace.query = searchInput.value;
    workspaceStore.save({ query: workspace.query });
    clearTimeout(searchTimer);
    if (!workspace.query.trim()) {
      searchResults = [];
      renderResults();
      return;
    }
    searchTimer = setTimeout(() => runSearch(workspace.query), 180);
  });

  function currentSession() {
    return sessions.find(s => s.id === workspace.sessionId) || null;
  }

  function renderSessionHint() {
    const s = currentSession();
    if (!s) {
      sessionHint.textContent = sessions.length
        ? 'Choose an assigned session to search students.'
        : 'No open sessions are assigned to you yet. Ask operations to assign you to a session.';
      return;
    }
    const demoLabel = s.is_demo ? ' · DEMO session (practice only)' : '';
    sessionHint.textContent = `${s.title} · ${formatCairoDate(s.session_date)}${demoLabel}`;
  }

  function renderSessionOptions() {
    if (!sessions.length) {
      sessionSelect.innerHTML = `<option value="">No assigned open sessions</option>`;
      sessionSelect.disabled = true;
    } else {
      sessionSelect.disabled = false;
      sessionSelect.innerHTML = sessions.map(s => `
        <option value="${escapeHtml(s.id)}" ${s.id === workspace.sessionId ? 'selected' : ''}>
          ${s.is_demo ? '[DEMO] ' : ''}${escapeHtml(s.title)} (${escapeHtml(formatCairoDate(s.session_date))})
        </option>
      `).join('');
    }
    renderSessionHint();
  }

  function renderResults(message = '') {
    if (message) {
      resultsEl.innerHTML = `<p class="small muted">${escapeHtml(message)}</p>`;
      return;
    }
    if (!workspace.query.trim()) {
      resultsEl.innerHTML = '';
      return;
    }
    if (!searchResults.length) {
      resultsEl.innerHTML = `<p class="small muted">No students match "${escapeHtml(workspace.query.trim())}".</p>`;
      return;
    }
    resultsEl.innerHTML = searchResults.map(s => `
      <button type="button" class="student-row-btn" data-student-id="${escapeHtml(s.id)}">
        <span class="student-row-main">
          <span class="student-row-name">${escapeHtml(s.full_name)}</span>
          <span class="student-row-meta">
            <span class="student-id">${escapeHtml(s.student_code)}</span>
            ${s.is_demo ? '<span class="badge demo">DEMO</span>' : ''}
            ${!s.active ? '<span class="badge problem">Inactive</span>' : ''}
          </span>
        </span>
        <span class="student-row-count">
          <strong>${Number(s.total)} ${pluralStamps(s.total)}</strong>
          <span class="small muted">${s.session_earned == null ? '' : `+${Number(s.session_earned)} this session`}</span>
        </span>
      </button>
    `).join('');

    resultsEl.querySelectorAll('[data-student-id]').forEach(btn => {
      btn.addEventListener('click', () => {
        workspace.studentId = btn.dataset.studentId;
        workspaceStore.save({ studentId: workspace.studentId });
        loadStudentCard(workspace.studentId);
      });
    });
  }

  async function runSearch(query) {
    if (!workspace.sessionId || !String(query || '').trim()) return;
    try {
      const list = await api.rpc('search_students', {
        p_session_id: workspace.sessionId,
        p_query: query,
      });
      if (disposed) return;
      searchResults = list || [];
      renderResults();
    } catch (error) {
      if (disposed) return;
      if (error.network) {
        showToast('Connection offline — keeping last search results.', { error: true });
      } else if (isForbidden(error) && onForbidden) {
        await onForbidden(error);
      } else {
        renderResults(error.message);
      }
    }
  }

  async function loadStudentCard(studentId) {
    if (!workspace.sessionId || !studentId) {
      cardPanel.hidden = true;
      return;
    }
    try {
      const card = await api.rpc('student_card', {
        p_session_id: workspace.sessionId,
        p_student_id: studentId,
      });
      if (disposed) return;
      activeCard = card;
      renderCard();
    } catch (error) {
      if (disposed) return;
      if (error.network) {
        // Keep the currently visible card intact if the connection dropped.
        if (activeCard) renderCard();
        showToast('Offline — showing last loaded student card.', { error: true });
      } else if (isForbidden(error) && onForbidden) {
        await onForbidden(error);
      } else {
        cardPanel.hidden = false;
        cardPanel.innerHTML = `<p class="muted">${escapeHtml(error.message)}</p>`;
      }
    }
  }

  function renderStampSlots(total, cardSize) {
    if (!cardSize || cardSize < 1 || cardSize > 30) return '';
    const filled = Math.max(0, Math.min(total, cardSize));
    const slots = [];
    for (let i = 1; i <= cardSize; i++) {
      slots.push(`<span class="stamp-slot ${i <= filled ? 'filled' : ''}" aria-hidden="true">${i <= filled ? '★' : i}</span>`);
    }
    return `<div class="stamp-slots" aria-label="${filled} of ${cardSize} stamps on card">${slots.join('')}</div>`;
  }

  function renderCard() {
    if (!activeCard) {
      cardPanel.hidden = true;
      return;
    }
    cardPanel.hidden = false;
    const { student, session, total, session_earned, card_size, awards, entries } = activeCard;
    const totalLabel = card_size ? `${Number(total)} / ${Number(card_size)}` : `${Number(total)}`;
    const sessionSigned = Number(session_earned) >= 0 ? `+${Number(session_earned)}` : String(session_earned);

    cardPanel.innerHTML = `
      <div class="stack">
        <div class="panel-head" style="margin-bottom:0">
          <div>
            <div class="row-wrap">
              <h2 style="font-size:1.45rem">${escapeHtml(student.full_name)}</h2>
              <span class="student-id">${escapeHtml(student.student_code)}</span>
              ${student.is_demo ? '<span class="badge demo">DEMO</span>' : ''}
            </div>
            <p class="small muted" style="margin:4px 0 0">${escapeHtml(session.title)} · ${escapeHtml(formatCairoDate(session.session_date))}</p>
          </div>
          <div class="row-wrap">
            <button type="button" id="card-refresh" class="secondary small-btn">Refresh</button>
            <button type="button" id="card-switch" class="quiet small-btn">Switch student</button>
          </div>
        </div>

        <div>
          <div class="stats-row">
            <div class="stat-box">
              <span class="stat-label">Total stamps</span>
              <span class="stat-value" id="card-total-value">${totalLabel}</span>
            </div>
            <div class="stat-box">
              <span class="stat-label">This session</span>
              <span class="stat-value" id="card-session-value">${sessionSigned}</span>
            </div>
          </div>
          ${renderStampSlots(total, card_size)}
        </div>

        <div>
          <h3>Award stamps</h3>
          <div class="award-list">
            ${(awards || []).map(a => `
              <div class="award-item">
                <button type="button" class="award-btn" data-award-id="${escapeHtml(a.id)}" ${a.blocked_reason ? 'disabled' : ''}>
                  <span class="award-btn-copy">
                    <span class="award-btn-title">${escapeHtml(a.label)}</span>
                    ${a.description ? `<span class="award-btn-desc">${escapeHtml(a.description)}</span>` : ''}
                  </span>
                  <span class="award-value-pill">+${Number(a.stamps)} ${pluralStamps(a.stamps)}</span>
                </button>
                ${a.blocked_reason ? `<p class="blocked-note">${escapeHtml(a.blocked_reason)}</p>` : ''}
              </div>
            `).join('') || '<p class="muted">No awards available in current rules.</p>'}
          </div>
        </div>

        <div>
          <h3>This session's activity</h3>
          <div class="entry-list">
            ${(entries || []).map(e => `
              <div class="entry-row ${e.corrected ? 'corrected' : ''}">
                <div class="entry-copy">
                  <div class="row-wrap">
                    <span class="entry-delta ${e.stamps >= 0 ? 'pos' : 'neg'}">${e.stamps >= 0 ? '+' : ''}${Number(e.stamps)}</span>
                    <strong>${escapeHtml(e.label)}</strong>
                    <span class="small muted">(${Number(e.before)} → ${Number(e.after)})</span>
                  </div>
                  <span class="small muted">
                    ${escapeHtml(e.created_by_name)} at ${escapeHtml(formatCairoTime(e.created_at))}
                    ${e.reason ? ` · Reason: ${escapeHtml(e.reason)}` : ''}
                    ${e.corrected ? ' · Undone' : ''}
                  </span>
                </div>
                ${e.can_undo ? `<button type="button" class="secondary small-btn undo-btn" data-entry-id="${escapeHtml(e.entry_id)}">Undo</button>` : ''}
              </div>
            `).join('') || '<p class="small muted">No stamps recorded in this session yet.</p>'}
          </div>
        </div>
      </div>
    `;

    cardPanel.querySelector('#card-refresh').addEventListener('click', () => loadStudentCard(student.id));
    cardPanel.querySelector('#card-switch').addEventListener('click', () => {
      workspace.studentId = '';
      activeCard = null;
      workspaceStore.save({ studentId: '' });
      cardPanel.hidden = true;
      searchInput.focus();
    });

    cardPanel.querySelectorAll('.award-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const award = (awards || []).find(a => a.id === btn.dataset.awardId);
        if (!award) return;
        btn.disabled = true;
        const op = {
          requestId: newRequestId(),
          fn: 'award_stamp',
          args: {
            p_request_id: null,
            p_session_id: session.id,
            p_student_id: student.id,
            p_award_type_id: award.id,
          },
          summary: `${student.full_name} · ${award.label} (+${award.stamps} ${pluralStamps(award.stamps)})`,
          meta: { sessionId: session.id, studentId: student.id },
          createdAt: Date.now(),
        };
        op.args.p_request_id = op.requestId;

        const outcome = await submitWrite(api, pending, op);
        if (disposed) return;
        await onPendingChange();

        if (outcome.status === 'saved') {
          const entry = outcome.result;
          const summary = formatAwardSummary(entry);
          const msg = outcome.recovered ? `${summary} Saved before connection dropped — no duplicate added.` : summary;
          showToast(msg, {
            actionLabel: 'Undo',
            onAction: () => openUndoModal(entry, () => refreshAfterWrite()),
          });
          await refreshAfterWrite();
        } else if (outcome.status === 'rejected') {
          if (isForbidden(outcome.error) && onForbidden) {
            await onForbidden(outcome.error);
            return;
          }
          showToast(outcome.error.message, { error: true });
          await refreshAfterWrite();
        } else {
          showToast('Connection lost — tap Check status above when back online. Your selection is saved.', { error: true });
        }
      });
    });

    cardPanel.querySelectorAll('.undo-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const entry = (entries || []).find(e => e.entry_id === btn.dataset.entryId);
        if (entry) openUndoModal(entry, () => refreshAfterWrite());
      });
    });
  }

  async function refreshAfterWrite() {
    if (workspace.studentId) await loadStudentCard(workspace.studentId);
    if (workspace.query.trim()) await runSearch(workspace.query);
  }

  async function loadSessions({ refreshCard = false } = {}) {
    try {
      const list = await api.rpc('my_sessions');
      if (disposed) return;
      sessions = list || [];
      if (sessions.length && !sessions.some(s => s.id === workspace.sessionId)) {
        workspace.sessionId = sessions[0].id;
        workspace.studentId = '';
        activeCard = null;
        workspaceStore.save({ sessionId: workspace.sessionId, studentId: '' });
      } else if (!sessions.length) {
        workspace.sessionId = '';
        workspace.studentId = '';
        activeCard = null;
        searchResults = [];
        workspaceStore.save({ sessionId: '', studentId: '' });
        cardPanel.hidden = true;
        renderResults();
      }
      renderSessionOptions();
      if (workspace.query.trim()) await runSearch(workspace.query);
      if (refreshCard && workspace.studentId) await loadStudentCard(workspace.studentId);
    } catch (error) {
      if (disposed) return;
      if (error.network) {
        showToast('Connection offline — keeping current session and student.', { error: true });
        renderSessionOptions();
      } else if (isForbidden(error) && onForbidden) {
        await onForbidden(error);
      } else {
        sessionHint.textContent = error.message;
      }
    }
  }

  loadSessions({ refreshCard: Boolean(workspace.studentId) });

  return {
    refresh: () => refreshAfterWrite(),
    destroy() {
      disposed = true;
      clearTimeout(searchTimer);
    },
  };
}
