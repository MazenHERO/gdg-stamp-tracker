import {
  escapeHtml,
  formatAwardSummary,
  formatCairoDate,
  formatCairoDateTime,
  formatCairoTime,
  pluralStamps,
  todayCairo,
  workspaceStore,
} from './state.js';
import { newRequestId, submitWrite } from './recovery.js';
import { renderLoyaltyCardHtml } from './card-visual.js';

const CATEGORY_META = {
  special_event: { label: 'Special event', cls: 'cat-special-event' },
  weekly_assignment: { label: 'Weekly assignment', cls: 'cat-weekly-assignment' },
  datacamp_challenge: { label: 'DataCamp', cls: 'cat-datacamp-challenge' },
};

const isSessionCapReason = reason =>
  /^Already earned this session:|^Session limit reached/i.test(String(reason || '').trim());

function formatActivityInfoLine(activity) {
  const parts = [];
  if (activity.week_number != null) parts.push(`Week ${Number(activity.week_number)}`);
  if (activity.challenge_slot != null) parts.push(`Challenge ${Number(activity.challenge_slot)}`);
  if (activity.due_date) parts.push(`Due ${formatCairoDate(activity.due_date)}`);
  if (activity.window_starts_on || activity.window_ends_on) {
    const start = activity.window_starts_on ? formatCairoDate(activity.window_starts_on) : '…';
    const end = activity.window_ends_on ? formatCairoDate(activity.window_ends_on) : '…';
    parts.push(`Window ${start} – ${end}`);
  }
  return parts.join(' · ');
}

export function createStampView({
  container,
  api,
  pending,
  policy,
  workspace,
  showToast,
  openUndoModal,
  openModal,
  closeModal,
  onForbidden,
  onPendingChange,
}) {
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
        <div id="session-hint" class="session-hint-row small muted"></div>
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
    const isLateEntry = Boolean(s.session_date && s.session_date < todayCairo());
    sessionHint.innerHTML = `
      <span>${escapeHtml(s.title)} · ${escapeHtml(formatCairoDate(s.session_date))}${escapeHtml(demoLabel)}</span>
      ${isLateEntry ? '<span class="badge update late-entry-pill">Late entry mode — enforces cap on session date</span>' : ''}
    `;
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
    resultsEl.innerHTML = searchResults.map(s => {
      const cardCap = s.card_size ? ` / ${Number(s.card_size)}` : '';
      const sessionSummary = s.session_award?.label
        ? `Earned: ${s.session_award.label}`
        : (s.session_earned == null ? '' : `+${Number(s.session_earned)} this session`);
      return `
        <button type="button" class="student-row-btn" data-student-id="${escapeHtml(s.id)}">
          <span class="student-row-main">
            <span class="student-row-name">${escapeHtml(s.full_name)}</span>
            <span class="student-row-meta">
              <span class="student-id">${escapeHtml(s.student_code)}</span>
              ${s.is_demo ? '<span class="badge demo">DEMO</span>' : ''}
              ${s.reward_collected ? '<span class="badge approved">Reward collected</span>' : (s.reward_ready ? '<span class="badge approved">Reward ready</span>' : '')}
              ${!s.active ? '<span class="badge problem">Inactive</span>' : ''}
            </span>
          </span>
          <span class="student-row-count">
            <strong>${Number(s.total)}${cardCap} ${pluralStamps(s.total)}</strong>
            <span class="small muted">${escapeHtml(sessionSummary)}</span>
          </span>
        </button>
      `;
    }).join('');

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

  function openChangeActivityModal(entry) {
    if (!openModal || !activeCard) return;
    const allActivities = Array.isArray(activeCard.activities) ? activeCard.activities : [];
    const candidates = allActivities
      .filter(a => (a.activity_id || a.id) !== entry.activity_id)
      .map(a => {
        const id = a.activity_id || a.id;
        const ineligibleReason = a.blocked_reason && !isSessionCapReason(a.blocked_reason)
          ? a.blocked_reason
          : null;
        return { ...a, id, title: a.title || a.label, ineligibleReason };
      });
    const eligible = candidates.filter(c => !c.ineligibleReason);
    const defaultId = eligible[0]?.id || '';

    openModal(`
      <form id="correct-award-form" class="stack">
        <div class="panel-head" style="margin-bottom:0">
          <h2>Change session activity</h2>
          <button type="button" id="correct-cancel" class="quiet small-btn">Cancel</button>
        </div>
        <p class="muted small" style="margin:0">
          Replace <strong>${escapeHtml(entry.label)}</strong> for <strong>${escapeHtml(entry.student_name)}</strong> with another eligible activity linked to this session.
        </p>
        ${candidates.length ? `
          <div class="stack" role="radiogroup" aria-label="Replacement activity">
            ${candidates.map(c => {
              const cat = CATEGORY_META[c.category] || { label: c.category || 'Activity', cls: 'cat-default' };
              const info = formatActivityInfoLine(c);
              return `
                <label class="correct-option ${c.ineligibleReason ? 'is-disabled' : ''}">
                  <input type="radio" name="new_activity_id" value="${escapeHtml(c.id)}" ${c.id === defaultId ? 'checked' : ''} ${c.ineligibleReason ? 'disabled' : ''}>
                  <span class="correct-option-copy">
                    <span class="row-wrap">
                      <span class="cat-pill ${cat.cls}">${escapeHtml(cat.label)}</span>
                      <strong>${escapeHtml(c.title)}</strong>
                    </span>
                    ${info ? `<span class="small muted">${escapeHtml(info)}</span>` : ''}
                    ${c.ineligibleReason ? `<span class="blocked-note" style="padding:0">${escapeHtml(c.ineligibleReason)}</span>` : ''}
                  </span>
                </label>
              `;
            }).join('')}
          </div>
        ` : `
          <p class="muted small" style="margin:0">No other activities are linked to this session.</p>
        `}
        <label class="field">Reason for change *
          <input type="text" name="reason" required maxlength="160" placeholder="e.g. Selected wrong track activity">
        </label>
        <p id="correct-award-error" class="small" style="color:var(--danger-ink); margin:0" role="status"></p>
        <div class="row-wrap" style="justify-content:flex-end">
          <button type="submit" class="primary" ${eligible.length ? '' : 'disabled'}>Confirm change</button>
        </div>
      </form>
    `, modal => {
      modal.querySelector('#correct-cancel').addEventListener('click', closeModal);
      modal.querySelector('#correct-award-form').addEventListener('submit', async e => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const newActivityId = String(fd.get('new_activity_id') || '').trim();
        const reason = String(fd.get('reason') || '').trim();
        const errEl = modal.querySelector('#correct-award-error');
        const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
        if (!newActivityId) {
          errEl.textContent = 'Select a replacement activity.';
          return;
        }
        if (!reason) {
          errEl.textContent = 'Enter a reason for changing the activity.';
          return;
        }
        const selectedAct = eligible.find(c => c.id === newActivityId);
        submitBtn.disabled = true;
        const op = {
          requestId: newRequestId(),
          fn: 'correct_award',
          args: {
            p_request_id: null,
            p_entry_id: entry.entry_id,
            p_new_activity_id: newActivityId,
            p_reason: reason,
          },
          summary: `Change activity for ${entry.student_name} to ${selectedAct?.title || 'replacement activity'}`,
          createdAt: Date.now(),
        };
        op.args.p_request_id = op.requestId;

        const outcome = await submitWrite(api, pending, op);
        submitBtn.disabled = false;
        await onPendingChange();

        if (outcome.status === 'saved') {
          closeModal?.();
          const savedEntry = outcome.result;
          const summary = formatAwardSummary(savedEntry);
          const msg = outcome.recovered
            ? `Activity updated: ${summary} Saved before connection dropped — no duplicate added.`
            : `Activity updated: ${summary}`;
          showToast(msg);
          await refreshAfterWrite();
        } else if (outcome.status === 'rejected') {
          if (isForbidden(outcome.error) && onForbidden) {
            closeModal?.();
            await onForbidden(outcome.error);
          } else {
            errEl.textContent = outcome.error.message;
          }
        } else {
          closeModal?.();
          showToast('Connection lost — check status above before retrying.', { error: true });
        }
      });
    });
  }

  function renderRewardBanner({ cardSize, stampsCount, isRewardReady, isRewardCollected, collection }) {
    if (isRewardCollected) {
      return `
        <div class="status-banner reward-collected" role="status">
          <div class="status-banner-copy">
            <strong>Reward collected</strong>
            <span>
              ${collection?.reward_description ? `${escapeHtml(collection.reward_description)} · ` : ''}
              Recorded by ${escapeHtml(collection?.collected_by_name || 'Operations')}${collection?.collected_at ? ` on ${escapeHtml(formatCairoDateTime(collection.collected_at))}` : ''}.
            </span>
          </div>
          <span class="badge approved">Collected</span>
        </div>
      `;
    }
    if (isRewardReady) {
      return `
        <div class="status-banner reward-ready" role="status">
          <div class="status-banner-copy">
            <strong>Reward ready (${stampsCount} of ${cardSize} stamps)</strong>
            <span>This card is full. Only Operations can record reward collection and issue a new card.</span>
          </div>
          <span class="badge approved">Reward ready</span>
        </div>
      `;
    }
    return '';
  }

  function renderActivitiesSection({ session, student, activities, awards, session_award }) {
    const usesActivities = Array.isArray(activities);
    if (usesActivities) {
      const itemsHtml = activities.map(a => {
        const actId = a.activity_id || a.id;
        const title = a.title || a.label;
        const cat = CATEGORY_META[a.category] || { label: a.category || 'Activity', cls: 'cat-default' };
        const infoLine = formatActivityInfoLine(a);
        const stamps = Number(a.stamps || 1);
        const disabled = Boolean(a.blocked_reason || session_award);
        return `
          <div class="award-item">
            <button type="button" class="award-btn activity-award-btn" data-activity-id="${escapeHtml(actId)}" ${disabled ? 'disabled' : ''}>
              <span class="award-btn-copy">
                <span class="row-wrap">
                  <span class="cat-pill ${cat.cls}">${escapeHtml(cat.label)}</span>
                  <span class="award-btn-title">${escapeHtml(title)}</span>
                </span>
                ${a.description ? `<span class="award-btn-desc">${escapeHtml(a.description)}</span>` : ''}
                ${infoLine ? `<span class="award-btn-meta">${escapeHtml(infoLine)}</span>` : ''}
              </span>
              <span class="award-value-pill">+${stamps} ${pluralStamps(stamps)}</span>
            </button>
            ${a.blocked_reason ? `<p class="blocked-note">${escapeHtml(a.blocked_reason)}</p>` : ''}
          </div>
        `;
      }).join('');

      return `
        <div>
          <h3>Session activities</h3>
          <div class="award-list">
            ${itemsHtml || '<p class="muted small">No activities are linked to this session yet. Ask Operations to link an activity in the Activities tab.</p>'}
          </div>
        </div>
      `;
    }

    // Backward-compatibility fallback ONLY when card.activities is undefined
    return `
      <div>
        <h3>Award stamps</h3>
        <div class="award-list">
          ${(awards || []).map(a => `
            <div class="award-item">
              <button type="button" class="award-btn legacy-award-btn" data-award-id="${escapeHtml(a.id)}" ${(a.blocked_reason || session_award) ? 'disabled' : ''}>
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
    `;
  }

  function renderCard() {
    if (!activeCard) {
      cardPanel.hidden = true;
      return;
    }
    cardPanel.hidden = false;
    const {
      student,
      session,
      card: cardMeta,
      total,
      session_earned,
      session_award,
      card_size,
      activities,
      awards,
      entries,
    } = activeCard;

    const resolvedCardSize = Number(cardMeta?.card_size ?? card_size ?? 6);
    const resolvedStamps = Number(cardMeta?.stamps_count ?? total ?? 0);
    const resolvedStatus = cardMeta?.status || (cardMeta?.reward_collected ? 'reward_collected' : 'active');
    const resolvedIssuedOn = cardMeta?.issued_on ?? student.card_issued_on ?? null;
    const resolvedCollection = cardMeta?.collection ?? null;
    const isRewardCollected = Boolean(cardMeta?.reward_collected ?? resolvedStatus === 'reward_collected');
    const isRewardReady = Boolean(cardMeta?.reward_ready ?? (!isRewardCollected && resolvedStamps >= resolvedCardSize && resolvedStatus === 'active'));
    const sessionSigned = Number(session_earned) >= 0 ? `+${Number(session_earned)}` : String(session_earned);
    const isLateSession = Boolean(session?.session_date && session.session_date < todayCairo());

    cardPanel.innerHTML = `
      <div class="stack">
        <div class="panel-head" style="margin-bottom:0">
          <div>
            <div class="row-wrap">
              <h2 style="font-size:1.45rem">${escapeHtml(student.full_name)}</h2>
              <span class="student-id">${escapeHtml(student.student_code)}</span>
              ${student.is_demo ? '<span class="badge demo">DEMO</span>' : ''}
            </div>
            <p class="small muted" style="margin:4px 0 0">
              ${escapeHtml(session.title)} · ${escapeHtml(formatCairoDate(session.session_date))}
              ${isLateSession ? ' · <span class="badge update">Late entry</span>' : ''}
            </p>
          </div>
          <div class="row-wrap">
            <button type="button" id="card-refresh" class="secondary small-btn">Refresh</button>
            <button type="button" id="card-switch" class="quiet small-btn">Switch student</button>
          </div>
        </div>

        ${renderLoyaltyCardHtml({
          fullName: student.full_name,
          studentCode: student.student_code,
          issuedOn: resolvedIssuedOn,
          stampsCount: resolvedStamps,
          cardSize: resolvedCardSize,
          cardStatus: resolvedStatus,
          collection: resolvedCollection,
          isDemo: student.is_demo,
        })}

        ${renderRewardBanner({
          cardSize: resolvedCardSize,
          stampsCount: resolvedStamps,
          isRewardReady,
          isRewardCollected,
          collection: resolvedCollection,
        })}

        <div class="stats-row">
          <div class="stat-box">
            <span class="stat-label">Card progress</span>
            <span class="stat-value" id="card-total-value">${resolvedStamps} of ${resolvedCardSize}</span>
          </div>
          <div class="stat-box">
            <span class="stat-label">This session</span>
            <span class="stat-value" id="card-session-value">${sessionSigned}</span>
          </div>
        </div>

        ${session_award ? `
          <div class="status-banner session-award-banner" role="status">
            <div class="status-banner-copy">
              <strong>Already earned this session: ${escapeHtml(session_award.label)}</strong>
              <span>
                Recorded by ${escapeHtml(session_award.recorded_by)}${session_award.created_at ? ` on ${escapeHtml(formatCairoDateTime(session_award.created_at))}` : ''}.
                Other activities in this session are locked (1 stamp per session).
              </span>
            </div>
            <span class="badge update">Session stamp used</span>
          </div>
        ` : ''}

        ${renderActivitiesSection({ session, student, activities, awards, session_award })}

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
                    ${e.is_late_entry === true ? '<span class="badge update">Late entry</span>' : ''}
                  </div>
                  <span class="small muted">
                    ${escapeHtml(e.created_by_name)} at ${escapeHtml(formatCairoTime(e.created_at))}
                    ${e.reason ? ` · Reason: ${escapeHtml(e.reason)}` : ''}
                    ${e.corrected ? ' · Reversed' : ''}
                  </span>
                </div>
                ${(e.can_correct || e.can_undo) ? `
                  <div class="row-wrap entry-actions">
                    ${e.can_correct ? `<button type="button" class="secondary small-btn change-activity-btn" data-entry-id="${escapeHtml(e.entry_id)}">Change activity</button>` : ''}
                    ${e.can_undo ? `<button type="button" class="secondary small-btn undo-btn" data-entry-id="${escapeHtml(e.entry_id)}">Undo</button>` : ''}
                  </div>
                ` : ''}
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

    async function submitAwardWrite(op) {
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
    }

    cardPanel.querySelectorAll('.activity-award-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const actId = btn.dataset.activityId;
        const activity = (activities || []).find(a => (a.activity_id || a.id) === actId);
        if (!activity) return;
        const actTitle = activity.title || activity.label;
        const stamps = Number(activity.stamps || 1);
        btn.disabled = true;
        const requestId = newRequestId();
        await submitAwardWrite({
          requestId,
          fn: 'award_activity',
          args: {
            p_request_id: requestId,
            p_session_id: session.id,
            p_student_id: student.id,
            p_activity_id: actId,
          },
          summary: `${student.full_name} · ${actTitle} (+${stamps} ${pluralStamps(stamps)})`,
          meta: { sessionId: session.id, studentId: student.id },
          createdAt: Date.now(),
        });
      });
    });

    cardPanel.querySelectorAll('.legacy-award-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const award = (awards || []).find(a => a.id === btn.dataset.awardId);
        if (!award) return;
        btn.disabled = true;
        const requestId = newRequestId();
        await submitAwardWrite({
          requestId,
          fn: 'award_stamp',
          args: {
            p_request_id: requestId,
            p_session_id: session.id,
            p_student_id: student.id,
            p_award_type_id: award.id,
          },
          summary: `${student.full_name} · ${award.label} (+${award.stamps} ${pluralStamps(award.stamps)})`,
          meta: { sessionId: session.id, studentId: student.id },
          createdAt: Date.now(),
        });
      });
    });

    cardPanel.querySelectorAll('.change-activity-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const entry = (entries || []).find(e => e.entry_id === btn.dataset.entryId);
        if (entry) openChangeActivityModal(entry);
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
