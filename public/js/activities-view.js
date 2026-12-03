import { escapeHtml, formatCairoDate, todayCairo } from './state.js';

function addDaysIso(dateStr, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) return '';
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

export function createActivitiesView({ container, api, showToast, onForbidden }) {
  const isForbidden = err => Boolean(err && (err.status === 403 || err.hint === 'forbidden'));
  async function handleForbiddenIfNeeded(error) {
    if (isForbidden(error) && onForbidden) {
      await onForbidden(error);
      return true;
    }
    return false;
  }

  let cycles = [];
  let workspaceData = { cycle: null, tracks: [], sessions: [], activities: [] };
  let staffList = [];
  let selectedCycleId = '';
  let showDemo = false;
  let selectedTrackSlug = '';
  let weeklyStartDate = todayCairo();
  let weeklyCount = 6;
  let draftWeeks = [];
  let lastCreatedEvent = null;
  let disposed = false;

  function renderLoading(message = 'Loading activities workspace...') {
    container.innerHTML = `<section class="panel"><p class="small muted">${escapeHtml(message)}</p></section>`;
  }

  function existingWeeklyForTrack(trackSlug) {
    return (workspaceData.activities || [])
      .filter(a => a.category === 'weekly_assignment' && !a.is_demo && a.track_slug === trackSlug && a.week_number != null)
      .sort((a, b) => Number(a.week_number) - Number(b.week_number));
  }

  function populateDraftWeeksFromSaved({ forceCount = false } = {}) {
    const saved = existingWeeklyForTrack(selectedTrackSlug);
    const byWeek = new Map(saved.map(a => [Number(a.week_number), a]));
    const trackName = (workspaceData.tracks || []).find(t => t.slug === selectedTrackSlug)?.name || selectedTrackSlug;
    const maxSavedWeek = saved.reduce((max, a) => Math.max(max, Number(a.week_number) || 0), 0);
    if (!forceCount) {
      weeklyCount = Math.max(maxSavedWeek || 0, 6);
      if (saved[0]?.due_date && !weeklyStartDate) weeklyStartDate = saved[0].due_date;
    }

    const total = Math.max(1, Math.min(52, Number(weeklyCount) || 1));
    const rows = [];
    for (let w = 1; w <= total; w++) {
      const existing = byWeek.get(w);
      if (existing) {
        rows.push({
          activity_id: existing.id,
          week_number: w,
          title: existing.title,
          description: existing.description || '',
          due_date: existing.due_date || (weeklyStartDate ? addDaysIso(weeklyStartDate, (w - 1) * 7) : ''),
          skipped: Boolean(existing.skipped),
          session_ids: (existing.sessions || []).map(s => s.id),
          awards_count: Number(existing.awards_count || 0),
        });
      } else {
        rows.push({
          activity_id: null,
          week_number: w,
          title: trackName ? `${trackName} · Week ${w} Assignment` : `Week ${w} Assignment`,
          description: '',
          due_date: weeklyStartDate ? addDaysIso(weeklyStartDate, (w - 1) * 7) : '',
          skipped: false,
          session_ids: [],
          awards_count: 0,
        });
      }
    }
    draftWeeks = rows;
  }

  async function loadAll({ preserveDraft = false } = {}) {
    if (!container) return;
    if (!cycles.length) renderLoading();
    try {
      const [cycleRows, staffRows] = await Promise.all([
        api.rpc('list_cycles'),
        api.rpc('list_staff'),
      ]);
      if (disposed) return;

      cycles = Array.isArray(cycleRows) ? cycleRows : [];
      staffList = (Array.isArray(staffRows) ? staffRows : []).filter(s => s.active);

      if (!selectedCycleId || !cycles.some(c => c.id === selectedCycleId)) {
        selectedCycleId = cycles.find(c => c.active)?.id || cycles[0]?.id || '';
      }

      const data = await api.rpc('list_activities', {
        p_cycle_id: selectedCycleId || null,
        p_include_demo: showDemo,
      });
      if (disposed) return;

      workspaceData = data || { cycle: null, tracks: [], sessions: [], activities: [] };
      const tracks = workspaceData.tracks || [];
      if (!selectedTrackSlug || !tracks.some(t => t.slug === selectedTrackSlug)) {
        selectedTrackSlug = tracks[0]?.slug || '';
      }

      if (!preserveDraft) {
        populateDraftWeeksFromSaved();
      }
      renderView();
    } catch (error) {
      if (await handleForbiddenIfNeeded(error)) return;
      if (!disposed) {
        container.innerHTML = `<section class="panel"><div class="banner danger">${escapeHtml(error.message)}</div></section>`;
      }
    }
  }

  function eligibleSessionsForTrack(trackSlug, selectedIds = []) {
    const selectedSet = new Set(selectedIds);
    const nonDemo = (workspaceData.sessions || []).filter(s => !s.is_demo);
    return nonDemo.filter(s => !s.track_slug || s.track_slug === trackSlug || selectedSet.has(s.id));
  }

  function renderSessionCheckboxes(sessions, selectedIds, attrsBuilder) {
    if (!sessions.length) {
      return '<span class="small muted">No non-demo sessions available yet. Create sessions in the Sessions tab to link them.</span>';
    }
    return sessions.map(s => {
      const checked = selectedIds.includes(s.id) ? 'checked' : '';
      const trackBadge = s.track_slug ? ` · ${escapeHtml(s.track_slug)}` : '';
      const statusNote = s.status && s.status !== 'open' ? ` (${escapeHtml(s.status)})` : '';
      return `
        <label class="check-field" style="padding:2px 8px; border:1px solid var(--line); border-radius:10px; background:var(--subtle); font-size:.86rem; min-height:34px">
          <input type="checkbox" value="${escapeHtml(s.id)}" ${attrsBuilder(s)} ${checked}>
          <span>${escapeHtml(s.title)} <span class="small muted">(${escapeHtml(formatCairoDate(s.session_date))}${trackBadge}${statusNote})</span></span>
        </label>
      `;
    }).join('');
  }

  function renderWeeklySection() {
    const tracks = workspaceData.tracks || [];
    const savedWeekly = (workspaceData.activities || []).filter(
      a => a.category === 'weekly_assignment' && (!selectedTrackSlug || a.track_slug === selectedTrackSlug || a.is_demo)
    );

    return `
      <section class="panel stack" aria-labelledby="act-weekly-heading">
        <div class="panel-head" style="margin-bottom:0">
          <div>
            <h2 id="act-weekly-heading">Weekly Assignments</h2>
            <p class="small muted" style="margin:2px 0 0">
              Generate or update a track's weekly assignment schedule. Running <strong>Save schedule</strong> again updates titles, dates, holiday skips, and session links in place while preserving existing activity IDs and stamp award history.
            </p>
          </div>
        </div>

        ${!tracks.length ? `
          <div class="banner warn">No active tracks found in track catalog.</div>
        ` : `
          <div class="grid-2" style="align-items:end">
            <label class="field">Track
              <select id="act-weekly-track">
                ${tracks.map(t => `<option value="${escapeHtml(t.slug)}" ${t.slug === selectedTrackSlug ? 'selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}
              </select>
            </label>
            <div class="grid-2">
              <label class="field">Start date
                <input type="date" id="act-weekly-start" value="${escapeHtml(weeklyStartDate)}">
              </label>
              <label class="field">Teaching weeks
                <input type="number" id="act-weekly-weeks" min="1" max="52" value="${Number(weeklyCount)}">
              </label>
            </div>
          </div>

          <div class="row-wrap" style="justify-content:space-between">
            <button type="button" id="act-draft-schedule" class="secondary small-btn">Draft schedule</button>
            <button type="button" id="act-save-schedule" class="primary">Save schedule</button>
          </div>

          <div id="act-draft-rows" class="stack">
            ${draftWeeks.map((row, idx) => {
              const matchingSessions = eligibleSessionsForTrack(selectedTrackSlug, row.session_ids);
              return `
                <article class="panel" style="padding:12px" data-draft-idx="${idx}">
                  <div class="row-wrap" style="justify-content:space-between; margin-bottom:8px">
                    <div class="row-wrap">
                      <strong>Week ${Number(row.week_number)}</strong>
                      ${row.activity_id
                        ? `<span class="badge approved">Saved</span><span class="student-id" title="${escapeHtml(row.activity_id)}">${escapeHtml(row.activity_id.slice(0, 8))}</span>`
                        : `<span class="badge">New week</span>`}
                      ${row.awards_count > 0 ? `<span class="badge">${Number(row.awards_count)} award(s)</span>` : ''}
                    </div>
                    <label class="check-field" style="min-height:32px">
                      <input type="checkbox" class="draft-skip" data-draft-idx="${idx}" ${row.skipped ? 'checked' : ''}>
                      Skip holiday
                    </label>
                  </div>
                  <div class="grid-2">
                    <label class="field">Title *
                      <input type="text" class="draft-title" data-draft-idx="${idx}" maxlength="120" value="${escapeHtml(row.title)}">
                    </label>
                    <label class="field">Due date
                      <input type="date" class="draft-due" data-draft-idx="${idx}" value="${escapeHtml(row.due_date || '')}">
                    </label>
                  </div>
                  <div style="margin-top:8px">
                    <span class="small muted" style="display:block; margin-bottom:4px; font-weight:600">Linked sessions (track / general):</span>
                    <div class="row-wrap">
                      ${renderSessionCheckboxes(matchingSessions, row.session_ids, () => `class="draft-session" data-draft-idx="${idx}"`)}
                    </div>
                  </div>
                </article>
              `;
            }).join('')}
          </div>

          ${savedWeekly.length ? `
            <details style="margin-top:4px">
              <summary class="small muted" style="cursor:pointer; font-weight:600">
                Quick edit existing weekly assignments (${savedWeekly.length})
              </summary>
              <div class="stack" style="margin-top:10px">
                ${savedWeekly.map(act => {
                  const actSessionIds = (act.sessions || []).map(s => s.id);
                  const eligible = (workspaceData.sessions || []).filter(s => Boolean(s.is_demo) === Boolean(act.is_demo) && (!s.track_slug || s.track_slug === act.track_slug || actSessionIds.includes(s.id)));
                  return `
                    <form class="panel quick-weekly-form stack" data-activity-id="${escapeHtml(act.id)}" style="padding:12px">
                      <div class="row-wrap" style="justify-content:space-between">
                        <div class="row-wrap">
                          <strong>${act.week_number ? `Week ${Number(act.week_number)} · ` : ''}${escapeHtml(act.track_name || act.track_slug || 'General')}</strong>
                          <span class="student-id" title="${escapeHtml(act.id)}">${escapeHtml(act.id.slice(0, 8))}</span>
                          ${act.is_demo ? '<span class="badge demo">DEMO</span>' : ''}
                          ${act.skipped ? '<span class="badge problem">Skipped</span>' : ''}
                          ${act.awards_count > 0 ? `<span class="badge">${Number(act.awards_count)} award(s)</span>` : ''}
                        </div>
                        <div class="row-wrap">
                          <label class="check-field" style="min-height:32px">
                            <input type="checkbox" name="skipped" ${act.skipped ? 'checked' : ''}>
                            Skip holiday
                          </label>
                          <label class="check-field" style="min-height:32px">
                            <input type="checkbox" name="active" ${act.active ? 'checked' : ''}>
                            Active
                          </label>
                        </div>
                      </div>
                      <div class="grid-2">
                        <label class="field">Title *
                          <input type="text" name="title" required maxlength="120" value="${escapeHtml(act.title)}">
                        </label>
                        <label class="field">Due date
                          <input type="date" name="due_date" value="${escapeHtml(act.due_date || '')}">
                        </label>
                      </div>
                      <div>
                        <span class="small muted" style="display:block; margin-bottom:4px; font-weight:600">Linked sessions:</span>
                        <div class="row-wrap">
                          ${renderSessionCheckboxes(eligible, actSessionIds, () => 'name="session_ids"')}
                        </div>
                      </div>
                      <div class="row-wrap" style="justify-content:flex-end">
                        <button type="submit" class="secondary small-btn">Save assignment</button>
                      </div>
                    </form>
                  `;
                }).join('')}
              </div>
            </details>
          ` : ''}
        `}
      </section>
    `;
  }

  function renderSpecialEventsSection() {
    const events = (workspaceData.activities || []).filter(a => a.category === 'special_event');
    return `
      <section class="panel stack" aria-labelledby="act-events-heading">
        <div class="panel-head" style="margin-bottom:0">
          <div>
            <h2 id="act-events-heading">Special Events</h2>
            <p class="small muted" style="margin:2px 0 0">
              Creates a special event activity and its linked check-in session in one step with a stable Event ID.
            </p>
          </div>
        </div>

        <form id="act-special-event-form" class="stack">
          <div class="grid-2">
            <label class="field">Event title *
              <input type="text" name="title" required maxlength="120" placeholder="e.g. DevFest Cairo Kickoff">
            </label>
            <label class="field">Event date *
              <input type="date" name="session_date" required value="${escapeHtml(todayCairo())}">
            </label>
          </div>
          <label class="field">Description (optional)
            <textarea name="description" maxlength="500" placeholder="What members do to earn this Special Event Entry stamp"></textarea>
          </label>
          <div>
            <span class="small muted" style="display:block; margin-bottom:4px; font-weight:600">Assign instructors right away:</span>
            <div class="row-wrap">
              ${staffList.map(st => `
                <label class="check-field" style="padding:2px 8px; border:1px solid var(--line); border-radius:10px; background:var(--subtle); font-size:.86rem; min-height:34px">
                  <input type="checkbox" name="instructor_ids" value="${escapeHtml(st.user_id)}">
                  <span>${escapeHtml(st.display_name)} <span class="small muted">(${escapeHtml(st.role)})</span></span>
                </label>
              `).join('') || '<span class="small muted">No active staff available.</span>'}
            </div>
          </div>
          <div class="row-wrap" style="justify-content:flex-end">
            <button type="submit" class="primary">Create special event</button>
          </div>
        </form>

        ${lastCreatedEvent ? `
          <div class="banner success">
            <div>
              <strong>Created special event: ${escapeHtml(lastCreatedEvent.activity?.title || '')}</strong>
              <div class="small" style="margin-top:4px">
                Stable Event ID: <span class="student-id">${escapeHtml(lastCreatedEvent.activity?.id || '')}</span> ·
                Linked check-in session: <strong>${escapeHtml(lastCreatedEvent.session?.title || '')}</strong>
                (${escapeHtml(formatCairoDate(lastCreatedEvent.session?.session_date || ''))})
                <span class="student-id">${escapeHtml(lastCreatedEvent.session?.id || '')}</span>
              </div>
            </div>
          </div>
        ` : ''}

        ${events.length ? `
          <div class="stack">
            <h3>Existing special events (${events.length})</h3>
            ${events.map(ev => `
              <form class="panel quick-event-form stack" data-activity-id="${escapeHtml(ev.id)}" style="padding:12px">
                <div class="row-wrap" style="justify-content:space-between">
                  <div class="row-wrap">
                    <strong>${escapeHtml(ev.title)}</strong>
                    <span class="student-id" title="Stable Event ID">${escapeHtml(ev.id)}</span>
                    ${ev.is_demo ? '<span class="badge demo">DEMO</span>' : ''}
                    ${ev.awards_count > 0 ? `<span class="badge">${Number(ev.awards_count)} award(s)</span>` : ''}
                  </div>
                  <label class="check-field" style="min-height:32px">
                    <input type="checkbox" name="active" ${ev.active ? 'checked' : ''}>
                    Active
                  </label>
                </div>
                <div class="grid-2">
                  <label class="field">Title *
                    <input type="text" name="title" required maxlength="120" value="${escapeHtml(ev.title)}">
                  </label>
                  <label class="field">Description
                    <input type="text" name="description" maxlength="500" value="${escapeHtml(ev.description || '')}">
                  </label>
                </div>
                <div class="small muted">
                  Linked check-in session(s):
                  ${(ev.sessions || []).map(s => `<strong>${escapeHtml(s.title)}</strong> (${escapeHtml(formatCairoDate(s.session_date))}) <span class="student-id">${escapeHtml(s.id.slice(0, 8))}</span>`).join(' · ') || 'None'}
                </div>
                <div class="row-wrap" style="justify-content:flex-end">
                  <button type="submit" class="secondary small-btn">Save event</button>
                </div>
              </form>
            `).join('')}
          </div>
        ` : '<p class="small muted" style="margin:0">No special events in this cycle yet.</p>'}
      </section>
    `;
  }

  function renderDataCampSection() {
    const nonDemoSessions = (workspaceData.sessions || []).filter(s => !s.is_demo);
    const challengesBySlot = new Map(
      (workspaceData.activities || [])
        .filter(a => a.category === 'datacamp_challenge' && !a.is_demo && a.challenge_slot != null)
        .map(a => [Number(a.challenge_slot), a])
    );

    const renderSlotCard = slot => {
      const existing = challengesBySlot.get(slot) || null;
      const linkedIds = (existing?.sessions || []).map(s => s.id);
      return `
        <form class="panel stack datacamp-slot-form" data-slot="${slot}" style="padding:14px">
          <div class="row-wrap" style="justify-content:space-between">
            <div class="row-wrap">
              <h3>Challenge ${slot}</h3>
              ${existing
                ? `<span class="badge approved">Saved</span><span class="student-id" title="${escapeHtml(existing.id)}">${escapeHtml(existing.id.slice(0, 8))}</span>`
                : `<span class="badge">Empty slot</span>`}
            </div>
            ${existing?.awards_count > 0 ? `<span class="badge">${Number(existing.awards_count)} award(s)</span>` : ''}
          </div>
          <label class="field">Title *
            <input type="text" name="title" required maxlength="120" value="${escapeHtml(existing?.title || `DataCamp Challenge ${slot}`)}" placeholder="e.g. DataCamp Challenge ${slot}">
          </label>
          <div class="grid-2">
            <label class="field">Completion window start
              <input type="date" name="window_starts_on" value="${escapeHtml(existing?.window_starts_on || '')}">
            </label>
            <label class="field">Completion window end
              <input type="date" name="window_ends_on" value="${escapeHtml(existing?.window_ends_on || '')}">
            </label>
          </div>
          <label class="field">Description
            <textarea name="description" maxlength="500" placeholder="Optional details for Challenge ${slot}">${escapeHtml(existing?.description || '')}</textarea>
          </label>
          <div>
            <span class="small muted" style="display:block; margin-bottom:4px; font-weight:600">Eligible non-demo sessions (all tracks):</span>
            <div class="row-wrap" style="max-height:190px; overflow-y:auto; padding:4px 0">
              ${renderSessionCheckboxes(nonDemoSessions, linkedIds, () => 'name="session_ids"')}
            </div>
          </div>
          <div class="row-wrap" style="justify-content:flex-end">
            <button type="submit" class="primary">Save Challenge ${slot}</button>
          </div>
        </form>
      `;
    };

    return `
      <section class="panel stack" aria-labelledby="act-datacamp-heading">
        <div class="panel-head" style="margin-bottom:0">
          <div>
            <h2 id="act-datacamp-heading">DataCamp Official Challenges (2 slots per cycle)</h2>
            <p class="small muted" style="margin:2px 0 0">
              Strictly 2 official DataCamp challenge slots per chapter cycle (<strong>Challenge 1</strong> and <strong>Challenge 2</strong>). Each challenge can be linked across multiple tracks, and each member can earn Challenge 1 once and Challenge 2 once per cycle regardless of track.
            </p>
          </div>
        </div>
        <div class="grid-2">
          ${renderSlotCard(1)}
          ${renderSlotCard(2)}
        </div>
      </section>
    `;
  }

  function renderView() {
    if (disposed) return;
    container.innerHTML = `
      <div class="stack">
        <section class="panel">
          <div class="panel-head" style="margin-bottom:8px">
            <div>
              <h2>Activities &amp; Challenges</h2>
              <p class="small muted" style="margin:2px 0 0">Configure weekly track assignments, special events, and the 2 official DataCamp challenge slots per chapter cycle.</p>
            </div>
            <button type="button" id="act-refresh" class="quiet small-btn">Refresh</button>
          </div>
          <div class="row-wrap" style="justify-content:space-between">
            <label class="field" style="min-width:240px; flex:1">Chapter cycle
              <select id="act-cycle-select">
                ${cycles.map(c => `<option value="${escapeHtml(c.id)}" ${c.id === selectedCycleId ? 'selected' : ''}>${escapeHtml(c.label)}${c.active ? ' (Active)' : ''}</option>`).join('') || '<option value="">No cycles</option>'}
              </select>
            </label>
            <label class="check-field" style="margin-top:20px">
              <input type="checkbox" id="act-show-demo" ${showDemo ? 'checked' : ''}>
              Show demo activities
            </label>
          </div>
        </section>

        ${renderWeeklySection()}
        ${renderSpecialEventsSection()}
        ${renderDataCampSection()}
      </div>
    `;

    bindEvents();
  }

  function syncDraftRowsFromDom() {
    container.querySelectorAll('[data-draft-idx]').forEach(el => {
      if (el.tagName !== 'ARTICLE') return;
      const idx = Number(el.dataset.draftIdx);
      const row = draftWeeks[idx];
      if (!row) return;
      const titleEl = el.querySelector('.draft-title');
      const dueEl = el.querySelector('.draft-due');
      const skipEl = el.querySelector('.draft-skip');
      if (titleEl) row.title = titleEl.value;
      if (dueEl) row.due_date = dueEl.value;
      if (skipEl) row.skipped = skipEl.checked;
      row.session_ids = [...el.querySelectorAll('.draft-session:checked')].map(cb => cb.value);
    });
  }

  function bindEvents() {
    container.querySelector('#act-refresh')?.addEventListener('click', () => loadAll());

    container.querySelector('#act-cycle-select')?.addEventListener('change', e => {
      selectedCycleId = e.target.value;
      lastCreatedEvent = null;
      loadAll();
    });

    container.querySelector('#act-show-demo')?.addEventListener('change', e => {
      showDemo = e.target.checked;
      loadAll();
    });

    container.querySelector('#act-weekly-track')?.addEventListener('change', e => {
      selectedTrackSlug = e.target.value;
      populateDraftWeeksFromSaved();
      renderView();
    });

    container.querySelector('#act-weekly-start')?.addEventListener('change', e => {
      weeklyStartDate = e.target.value;
    });

    container.querySelector('#act-weekly-weeks')?.addEventListener('change', e => {
      weeklyCount = Math.max(1, Math.min(52, Number(e.target.value) || 1));
    });

    container.querySelector('#act-draft-schedule')?.addEventListener('click', () => {
      const startEl = container.querySelector('#act-weekly-start');
      const countEl = container.querySelector('#act-weekly-weeks');
      weeklyStartDate = startEl?.value || todayCairo();
      weeklyCount = Math.max(1, Math.min(52, Number(countEl?.value) || 6));
      populateDraftWeeksFromSaved({ forceCount: true });
      renderView();
    });

    container.querySelector('#act-save-schedule')?.addEventListener('click', async btnEvent => {
      const btn = btnEvent.currentTarget;
      syncDraftRowsFromDom();
      if (!selectedTrackSlug) {
        showToast('Choose a track first.', { error: true });
        return;
      }
      btn.disabled = true;
      try {
        const weeksPayload = draftWeeks.map(row => ({
          activity_id: row.activity_id || null,
          week_number: row.week_number,
          title: String(row.title || '').trim() || `Week ${row.week_number} Assignment`,
          description: row.description || null,
          due_date: row.due_date || null,
          skipped: Boolean(row.skipped),
          session_ids: row.session_ids || [],
        }));
        const res = await api.rpc('generate_weekly_assignments', {
          p_cycle_id: selectedCycleId || null,
          p_track_slug: selectedTrackSlug,
          p_weeks: weeksPayload,
        });
        showToast(`Weekly schedule saved: ${res.created} created, ${res.updated} updated.`);
        await loadAll();
      } catch (error) {
        if (await handleForbiddenIfNeeded(error)) return;
        showToast(error.message, { error: true });
        btn.disabled = false;
      }
    });

    container.querySelectorAll('.quick-weekly-form').forEach(form => {
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const actId = form.dataset.activityId;
        const act = (workspaceData.activities || []).find(a => a.id === actId);
        if (!act) return;
        const fd = new FormData(form);
        const sessionIds = [...form.querySelectorAll('input[name="session_ids"]:checked')].map(cb => cb.value);
        const btn = form.querySelector('button[type="submit"]');
        btn.disabled = true;
        try {
          await api.rpc('save_activity', {
            p_activity_id: act.id,
            p_cycle_id: act.cycle_id || selectedCycleId,
            p_category: act.category,
            p_title: String(fd.get('title') || ''),
            p_description: act.description || null,
            p_track_slug: act.track_slug || null,
            p_week_number: act.week_number ?? null,
            p_due_date: String(fd.get('due_date') || '') || null,
            p_window_starts_on: act.window_starts_on || null,
            p_window_ends_on: act.window_ends_on || null,
            p_challenge_slot: act.challenge_slot ?? null,
            p_skipped: fd.get('skipped') === 'on',
            p_active: fd.get('active') === 'on',
            p_is_demo: Boolean(act.is_demo),
            p_session_ids: sessionIds,
          });
          showToast('Weekly assignment updated.');
          await loadAll();
        } catch (error) {
          if (await handleForbiddenIfNeeded(error)) return;
          showToast(error.message, { error: true });
          btn.disabled = false;
        }
      });
    });

    container.querySelector('#act-special-event-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const form = e.currentTarget;
      const fd = new FormData(form);
      const instructorIds = [...form.querySelectorAll('input[name="instructor_ids"]:checked')].map(cb => cb.value);
      const btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        const created = await api.rpc('create_special_event', {
          p_cycle_id: selectedCycleId || null,
          p_title: String(fd.get('title') || ''),
          p_session_date: String(fd.get('session_date') || ''),
          p_description: String(fd.get('description') || '').trim() || null,
          p_instructor_ids: instructorIds,
          p_is_demo: false,
        });
        lastCreatedEvent = created;
        showToast(`Created special event "${created.activity?.title || ''}" and check-in session.`);
        await loadAll();
      } catch (error) {
        if (await handleForbiddenIfNeeded(error)) return;
        showToast(error.message, { error: true });
        btn.disabled = false;
      }
    });

    container.querySelectorAll('.quick-event-form').forEach(form => {
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const actId = form.dataset.activityId;
        const act = (workspaceData.activities || []).find(a => a.id === actId);
        if (!act) return;
        const fd = new FormData(form);
        const btn = form.querySelector('button[type="submit"]');
        btn.disabled = true;
        try {
          await api.rpc('save_activity', {
            p_activity_id: act.id,
            p_cycle_id: act.cycle_id || selectedCycleId,
            p_category: act.category,
            p_title: String(fd.get('title') || ''),
            p_description: String(fd.get('description') || '').trim() || null,
            p_track_slug: null,
            p_week_number: null,
            p_due_date: null,
            p_window_starts_on: null,
            p_window_ends_on: null,
            p_challenge_slot: null,
            p_skipped: Boolean(act.skipped),
            p_active: fd.get('active') === 'on',
            p_is_demo: Boolean(act.is_demo),
            p_session_ids: null,
          });
          showToast('Special event updated.');
          await loadAll();
        } catch (error) {
          if (await handleForbiddenIfNeeded(error)) return;
          showToast(error.message, { error: true });
          btn.disabled = false;
        }
      });
    });

    container.querySelectorAll('.datacamp-slot-form').forEach(form => {
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const slot = Number(form.dataset.slot);
        const fd = new FormData(form);
        const sessionIds = [...form.querySelectorAll('input[name="session_ids"]:checked')].map(cb => cb.value);
        const btn = form.querySelector('button[type="submit"]');
        btn.disabled = true;
        try {
          const saved = await api.rpc('save_datacamp_challenge', {
            p_cycle_id: selectedCycleId || null,
            p_challenge_slot: slot,
            p_title: String(fd.get('title') || ''),
            p_description: String(fd.get('description') || '').trim() || null,
            p_window_starts_on: String(fd.get('window_starts_on') || '') || null,
            p_window_ends_on: String(fd.get('window_ends_on') || '') || null,
            p_session_ids: sessionIds,
          });
          showToast(`Saved DataCamp Challenge ${slot}: ${saved.title}.`);
          await loadAll();
        } catch (error) {
          if (await handleForbiddenIfNeeded(error)) return;
          showToast(error.message, { error: true });
          btn.disabled = false;
        }
      });
    });
  }

  loadAll();

  return {
    refresh: () => loadAll(),
    destroy() {
      disposed = true;
    },
  };
}
