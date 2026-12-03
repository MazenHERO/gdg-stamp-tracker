import {
  downloadCsv,
  escapeHtml,
  formatCairoDate,
  formatCairoDateTime,
  pluralStamps,
  todayCairo,
} from './state.js';
import { buildRoster, toCsv } from './csv.js';
import { newRequestId, submitWrite } from './recovery.js';

export function createOpsView({ container, api, pending, hubUrl, showToast, openUndoModal, openModal, closeModal, onForbidden, onPendingChange }) {
  const isForbidden = error => Boolean(error && (error.status === 403 || error.hint === 'forbidden'));
  async function handleForbiddenIfNeeded(error) {
    if (isForbidden(error) && onForbidden) {
      await onForbidden(error);
      return true;
    }
    return false;
  }
  let currentSection = 'roster';
  let rosterQuery = '';
  let includeInactive = false;
  let includeClosed = false;
  let selectedStudentId = '';
  let studentHistory = null;
  let showCsvImport = false;
  let parsedCsv = null;
  let previewRows = null;
  let csvFileName = 'pasted-roster.csv';
  let disposed = false;

  async function render(section = currentSection) {
    currentSection = section;
    if (section === 'roster') await renderRosterSection();
    else if (section === 'sessions') await renderSessionsSection();
    else if (section === 'staff') await renderStaffSection();
  }

  // ───────────────────────── ROSTER & HISTORY ─────────────────────────

  async function renderRosterSection() {
    container.innerHTML = `
      <div class="stack">
        <section class="panel">
          <div class="panel-head">
            <div>
              <h2>Student Roster &amp; Balances</h2>
              <p class="muted small">Search students, import CSV rosters safely, record verified physical-card balances, and export totals.</p>
            </div>
            <div class="row-wrap">
              <button type="button" id="ops-add-student" class="secondary small-btn">+ Add student</button>
              <button type="button" id="ops-toggle-import" class="secondary small-btn">${showCsvImport ? 'Hide CSV import' : 'Import CSV'}</button>
              <button type="button" id="ops-export-totals" class="primary small-btn">Export totals CSV</button>
            </div>
          </div>

          <div class="row-wrap" style="justify-content:space-between; margin-bottom:10px">
            <input id="ops-roster-search" type="search" style="flex:1; min-width:220px" placeholder="Search roster by name or ID..." value="${escapeHtml(rosterQuery)}">
            <label class="check-field">
              <input type="checkbox" id="ops-show-inactive" ${includeInactive ? 'checked' : ''}>
              Show inactive
            </label>
          </div>

          <div id="ops-roster-list" class="search-results"><p class="small muted">Loading roster...</p></div>
        </section>

        <section id="ops-import-panel" class="panel" ${showCsvImport ? '' : 'hidden'}></section>
        <section id="ops-student-detail" class="panel" ${selectedStudentId ? '' : 'hidden'}></section>
      </div>
    `;

    const searchEl = container.querySelector('#ops-roster-search');
    const inactiveEl = container.querySelector('#ops-show-inactive');
    let timer = null;

    searchEl.addEventListener('input', () => {
      rosterQuery = searchEl.value;
      clearTimeout(timer);
      timer = setTimeout(loadRosterList, 180);
    });
    inactiveEl.addEventListener('change', () => {
      includeInactive = inactiveEl.checked;
      loadRosterList();
    });
    container.querySelector('#ops-add-student').addEventListener('click', () => openStudentModal(null));
    container.querySelector('#ops-toggle-import').addEventListener('click', () => {
      showCsvImport = !showCsvImport;
      const panel = container.querySelector('#ops-import-panel');
      panel.hidden = !showCsvImport;
      container.querySelector('#ops-toggle-import').textContent = showCsvImport ? 'Hide CSV import' : 'Import CSV';
      if (showCsvImport) renderImportPanel();
    });
    container.querySelector('#ops-export-totals').addEventListener('click', exportTotalsCsv);

    if (showCsvImport) renderImportPanel();
    await loadRosterList();
    if (selectedStudentId) await loadStudentDetail(selectedStudentId);
  }

  async function loadRosterList() {
    const listEl = container.querySelector('#ops-roster-list');
    if (!listEl) return;
    try {
      const students = await api.rpc('list_students', {
        p_query: rosterQuery,
        p_include_inactive: includeInactive,
      });
      if (disposed) return;
      if (!students.length) {
        listEl.innerHTML = `<p class="small muted">No students found.</p>`;
        return;
      }
      listEl.innerHTML = students.map(s => `
        <button type="button" class="student-row-btn" data-ops-student="${escapeHtml(s.id)}">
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
            <span class="small muted">View history</span>
          </span>
        </button>
      `).join('');

      listEl.querySelectorAll('[data-ops-student]').forEach(btn => {
        btn.addEventListener('click', () => {
          selectedStudentId = btn.dataset.opsStudent;
          loadStudentDetail(selectedStudentId);
        });
      });
    } catch (error) {
      if (await handleForbiddenIfNeeded(error)) return;
      if (!disposed) listEl.innerHTML = `<p class="small" style="color:var(--danger-ink)">${escapeHtml(error.message)}</p>`;
    }
  }

  async function loadStudentDetail(studentId) {
    const panel = container.querySelector('#ops-student-detail');
    if (!panel || !studentId) return;
    panel.hidden = false;
    try {
      studentHistory = await api.rpc('student_history', { p_student_id: studentId });
      if (disposed) return;
      renderStudentDetail(panel);
    } catch (error) {
      if (await handleForbiddenIfNeeded(error)) return;
      if (!disposed) panel.innerHTML = `<p class="small" style="color:var(--danger-ink)">${escapeHtml(error.message)}</p>`;
    }
  }

  function renderStudentDetail(panel) {
    const { student, total, breakdown, entries } = studentHistory;
    const activeOpening = (entries || []).find(e => e.kind === 'opening_balance' && !e.corrected);

    panel.innerHTML = `
      <div class="stack">
        <div class="panel-head" style="margin-bottom:0">
          <div class="row-wrap">
            <h2>${escapeHtml(student.full_name)}</h2>
            <span class="student-id">${escapeHtml(student.student_code)}</span>
            ${student.is_demo ? '<span class="badge demo">DEMO</span>' : ''}
            ${!student.active ? '<span class="badge problem">Inactive</span>' : ''}
          </div>
          <div class="row-wrap">
            ${student.is_demo ? '' : `<button type="button" id="ops-edit-student" class="secondary small-btn">Edit student</button>`}
            <button type="button" id="ops-close-detail" class="quiet small-btn">Close</button>
          </div>
        </div>

        <div class="grid-2">
          <div class="stat-box">
            <span class="stat-label">Current total</span>
            <span class="stat-value">${Number(total)}</span>
          </div>
          <div class="stat-box">
            <span class="stat-label">How total was reached</span>
            <span class="small" style="display:block; margin-top:6px; font-weight:600">
              Opening: ${Number(breakdown.opening_balance)} · Awards: +${Number(breakdown.awards)} · Corrections: ${Number(breakdown.corrections)}
            </span>
          </div>
        </div>

        <div class="panel" style="padding:14px">
          <h3>Physical card opening balance</h3>
          ${activeOpening ? `
            <p style="margin:6px 0 0">
              Verified opening balance: <strong>${Number(activeOpening.stamps)} ${pluralStamps(activeOpening.stamps)}</strong>
              on <strong>${escapeHtml(formatCairoDate(activeOpening.verified_on))}</strong>
              by <strong>${escapeHtml(activeOpening.created_by_name)}</strong>.
            </p>
            <p class="small muted" style="margin:4px 0 0">Note: ${escapeHtml(activeOpening.note)} · Re-importing the CSV roster preserves this balance.</p>
          ` : `
            <p class="small muted" style="margin:4px 0 10px">Record a verified opening balance once for a student who already holds a physical stamp card.</p>
            <form id="opening-balance-form" class="stack">
              <div class="grid-2">
                <label class="field">Stamps on physical card *
                  <input type="number" name="stamps" required min="0" max="500" placeholder="e.g. 4">
                </label>
                <label class="field">Date verified *
                  <input type="date" name="verified_on" required value="${escapeHtml(todayCairo())}">
                </label>
              </div>
              <label class="field">Verification note *
                <input type="text" name="note" required maxlength="200" placeholder="e.g. Checked physical card #12 at desk">
              </label>
              <div>
                <button type="submit" class="primary small-btn">Save opening balance</button>
              </div>
            </form>
          `}
        </div>

        <div>
          <h3>Transaction history</h3>
          <div class="entry-list">
            ${(entries || []).map(e => `
              <div class="entry-row ${e.corrected ? 'corrected' : ''}">
                <div class="entry-copy">
                  <div class="row-wrap">
                    <span class="entry-delta ${e.stamps >= 0 ? 'pos' : 'neg'}">${e.stamps >= 0 ? '+' : ''}${Number(e.stamps)}</span>
                    <strong>${escapeHtml(e.label)}</strong>
                    <span class="small muted">(${Number(e.before)} → ${Number(e.after)})</span>
                    <span class="badge">${escapeHtml(e.kind.replace('_', ' '))}</span>
                  </div>
                  <span class="small muted">
                    ${escapeHtml(e.created_by_name)} · ${escapeHtml(formatCairoDateTime(e.created_at))}
                    ${e.session_title ? ` · ${escapeHtml(e.session_title)}` : ''}
                    ${e.note ? ` · Note: ${escapeHtml(e.note)}` : ''}
                    ${e.reason ? ` · Reason: ${escapeHtml(e.reason)}` : ''}
                    ${e.corrected ? ' · Corrected' : ''}
                  </span>
                </div>
                ${(e.kind !== 'correction' && !e.corrected)
                  ? `<button type="button" class="secondary small-btn ops-undo-entry" data-entry-id="${escapeHtml(e.entry_id)}">${e.kind === 'opening_balance' ? 'Correct' : 'Undo'}</button>`
                  : ''}
              </div>
            `).join('') || '<p class="small muted">No stamp transactions recorded for this student yet.</p>'}
          </div>
        </div>
      </div>
    `;

    panel.querySelector('#ops-close-detail').addEventListener('click', () => {
      selectedStudentId = '';
      panel.hidden = true;
    });
    panel.querySelector('#ops-edit-student')?.addEventListener('click', () => openStudentModal(student));
    panel.querySelectorAll('.ops-undo-entry').forEach(btn => {
      btn.addEventListener('click', () => {
        const entry = (entries || []).find(e => e.entry_id === btn.dataset.entryId);
        if (entry) openUndoModal(entry, () => Promise.all([loadStudentDetail(student.id), loadRosterList()]));
      });
    });

    panel.querySelector('#opening-balance-form')?.addEventListener('submit', async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fd = new FormData(form);
      const stamps = Number(fd.get('stamps'));
      const verifiedOn = String(fd.get('verified_on') || '');
      const note = String(fd.get('note') || '').trim();
      const submitBtn = form.querySelector('button[type="submit"]');
      submitBtn.disabled = true;

      const op = {
        requestId: newRequestId(),
        fn: 'record_opening_balance',
        args: {
          p_request_id: null,
          p_student_id: student.id,
          p_stamps: stamps,
          p_verified_on: verifiedOn,
          p_note: note,
        },
        summary: `Opening balance ${stamps} for ${student.full_name}`,
        createdAt: Date.now(),
      };
      op.args.p_request_id = op.requestId;

      const outcome = await submitWrite(api, pending, op);
      submitBtn.disabled = false;
      await onPendingChange();

      if (outcome.status === 'saved') {
        showToast(`Opening balance saved: ${student.full_name} → ${outcome.result.after} ${pluralStamps(outcome.result.after)}.`);
        await Promise.all([loadStudentDetail(student.id), loadRosterList()]);
      } else if (outcome.status === 'rejected') {
        if (await handleForbiddenIfNeeded(outcome.error)) return;
        showToast(outcome.error.message, { error: true });
      } else {
        showToast('Connection lost — use Check status at the top when back online.', { error: true });
      }
    });
  }

  function openStudentModal(student) {
    const isEdit = Boolean(student);
    openModal(`
      <form id="student-modal-form" class="stack">
        <div class="panel-head" style="margin-bottom:0">
          <h2>${isEdit ? 'Edit student' : 'Add student'}</h2>
          <button type="button" id="modal-cancel" class="quiet small-btn">Cancel</button>
        </div>
        <label class="field">Student ID * (leading zeros are preserved)
          <input type="text" name="student_code" required maxlength="40" placeholder="e.g. 00412" value="${escapeHtml(student?.student_code || '')}">
        </label>
        <label class="field">Full name *
          <input type="text" name="full_name" required maxlength="120" placeholder="e.g. Mariam Adel" value="${escapeHtml(student?.full_name || '')}">
        </label>
        ${isEdit ? `
          <label class="check-field">
            <input type="checkbox" name="active" ${student.active ? 'checked' : ''}>
            Active on roster
          </label>
        ` : ''}
        <p id="student-modal-error" class="small" style="color:var(--danger-ink); margin:0" role="status"></p>
        <div class="row-wrap" style="justify-content:flex-end">
          <button type="submit" class="primary">${isEdit ? 'Save changes' : 'Add student'}</button>
        </div>
      </form>
    `, modal => {
      modal.querySelector('#modal-cancel').addEventListener('click', closeModal);
      modal.querySelector('#student-modal-form').addEventListener('submit', async e => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const errEl = modal.querySelector('#student-modal-error');
        errEl.textContent = '';
        try {
          const saved = await api.rpc('save_student', {
            p_student_id: student?.id ?? null,
            p_student_code: String(fd.get('student_code') || ''),
            p_full_name: String(fd.get('full_name') || ''),
            p_active: isEdit ? fd.get('active') === 'on' : true,
          });
          closeModal();
          showToast(`Saved ${saved.full_name} (${saved.student_code}).`);
          await loadRosterList();
          if (selectedStudentId === saved.id) await loadStudentDetail(saved.id);
        } catch (error) {
          if (await handleForbiddenIfNeeded(error)) return;
          errEl.textContent = error.message;
        }
      });
    });
  }

  function renderImportPanel() {
    const panel = container.querySelector('#ops-import-panel');
    if (!panel) return;
    panel.innerHTML = `
      <div class="stack">
        <div class="panel-head" style="margin-bottom:0">
          <div>
            <h3>Import CSV Roster</h3>
            <p class="small muted" style="margin:2px 0 0">Columns: <code>Student ID</code> and <code>Name</code>. Leading zeros stay intact; duplicates are flagged before saving.</p>
          </div>
        </div>
        <div class="grid-2">
          <label class="field">Choose CSV file
            <input type="file" id="csv-file-input" accept=".csv,text/csv">
          </label>
          <label class="field">Or paste CSV rows
            <textarea id="csv-paste-input" placeholder="Student ID,Name&#10;00412,Mariam Adel&#10;00413,Omar Khaled"></textarea>
          </label>
        </div>
        <div class="row-wrap">
          <button type="button" id="csv-preview-btn" class="secondary">Preview import</button>
          <button type="button" id="csv-confirm-btn" class="primary" disabled>Confirm import</button>
        </div>
        <div id="csv-preview-area"></div>
      </div>
    `;

    const fileInput = panel.querySelector('#csv-file-input');
    const pasteInput = panel.querySelector('#csv-paste-input');
    const previewBtn = panel.querySelector('#csv-preview-btn');
    const confirmBtn = panel.querySelector('#csv-confirm-btn');
    const previewArea = panel.querySelector('#csv-preview-area');

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      csvFileName = file.name;
      pasteInput.value = await file.text();
      await runPreview();
    });

    previewBtn.addEventListener('click', () => {
      if (!fileInput.files?.[0]) csvFileName = 'pasted-roster.csv';
      runPreview();
    });

    confirmBtn.addEventListener('click', async () => {
      if (!parsedCsv || !previewRows) return;
      confirmBtn.disabled = true;
      try {
        const cleanRows = parsedCsv.rows.map(r => ({ student_code: r.student_code, full_name: r.full_name }));
        const summary = await api.rpc('import_roster', { p_rows: cleanRows, p_file_name: csvFileName });
        showToast(`Imported roster: ${summary.new} new, ${summary.updated} updated, ${summary.unchanged} unchanged.`);
        previewArea.innerHTML = `<div class="banner success">Import complete: ${summary.new} new · ${summary.updated} updated · ${summary.unchanged} unchanged. Existing opening balances preserved.</div>`;
        parsedCsv = null;
        previewRows = null;
        await loadRosterList();
        if (selectedStudentId) await loadStudentDetail(selectedStudentId);
      } catch (error) {
        if (await handleForbiddenIfNeeded(error)) return;
        showToast(error.message, { error: true });
        confirmBtn.disabled = false;
      }
    });

    async function runPreview() {
      previewArea.innerHTML = `<p class="small muted">Checking rows...</p>`;
      confirmBtn.disabled = true;
      parsedCsv = buildRoster(pasteInput.value);
      if (!parsedCsv.rows.length) {
        previewArea.innerHTML = `<div class="banner danger">${parsedCsv.warnings.map(escapeHtml).join(' ')}</div>`;
        return;
      }
      try {
        const cleanRows = parsedCsv.rows.map(r => ({ student_code: r.student_code, full_name: r.full_name }));
        previewRows = await api.rpc('preview_roster', { p_rows: cleanRows });
        const clientByRow = new Map(parsedCsv.rows.map(r => [r.row, r]));
        const hasProblems = previewRows.some(r => {
          const clientProblems = clientByRow.get(r.row_no)?.problems || [];
          return r.status === 'duplicate' || r.status === 'invalid' || clientProblems.length > 0;
        });

        confirmBtn.disabled = hasProblems;
        const warnBanner = parsedCsv.warnings.length
          ? `<div class="banner warn" style="margin-bottom:8px">${parsedCsv.warnings.map(escapeHtml).join(' ')}</div>`
          : '';
        const errBanner = hasProblems
          ? `<div class="banner danger" style="margin-bottom:8px">Fix duplicate or invalid IDs before saving. Confirm import is blocked until all issues are resolved.</div>`
          : `<div class="banner success" style="margin-bottom:8px">All ${previewRows.length} row(s) look valid. Existing opening balances will be preserved.</div>`;

        previewArea.innerHTML = `
          ${warnBanner}${errBanner}
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Row</th><th>Student ID</th><th>Name</th><th>Status</th><th>Existing balance</th><th>Notes</th></tr>
              </thead>
              <tbody>
                ${previewRows.map(r => {
                  const clientProblems = clientByRow.get(r.row_no)?.problems || [];
                  const note = clientProblems[0] || r.problem || (r.current_name && r.status === 'update' ? `Was: ${r.current_name}` : '');
                  const badgeClass = (r.status === 'duplicate' || r.status === 'invalid' || clientProblems.length) ? 'problem' : r.status === 'new' ? 'new' : r.status === 'update' ? 'update' : '';
                  const statusLabel = clientProblems.length && r.status !== 'duplicate' && r.status !== 'invalid' ? 'invalid' : r.status;
                  return `
                    <tr>
                      <td>${Number(r.row_no)}</td>
                      <td><span class="student-id">${escapeHtml(r.student_code || '—')}</span></td>
                      <td>${escapeHtml(r.full_name || '—')}</td>
                      <td><span class="badge ${badgeClass}">${escapeHtml(statusLabel)}</span></td>
                      <td>${r.existing_total == null ? '—' : `${Number(r.existing_total)}${r.has_opening_balance ? ' (opening balance kept)' : ''}`}</td>
                      <td class="small">${escapeHtml(note)}</td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        `;
      } catch (error) {
        if (await handleForbiddenIfNeeded(error)) return;
        previewArea.innerHTML = `<div class="banner danger">${escapeHtml(error.message)}</div>`;
      }
    }
  }

  async function exportTotalsCsv() {
    try {
      const rows = await api.rpc('export_totals');
      const csv = toCsv(rows || [], [
        { label: 'Student ID', key: 'student_code' },
        { label: 'Full Name', key: 'full_name' },
        { label: 'Demo', value: r => (r.demo ? 'yes' : 'no') },
        { label: 'Active', value: r => (r.active ? 'yes' : 'no') },
        { label: 'Opening Balance', key: 'opening_balance' },
        { label: 'Awards', key: 'awards' },
        { label: 'Corrections', key: 'corrections' },
        { label: 'Total Stamps', key: 'total' },
        { label: 'Last Change', key: 'last_change' },
      ]);
      downloadCsv(`gdg-stamp-totals-${todayCairo()}.csv`, csv);
      showToast(`Exported ${(rows || []).length} student total(s).`);
    } catch (error) {
      if (await handleForbiddenIfNeeded(error)) return;
      showToast(error.message, { error: true });
    }
  }

  // ───────────────────────── SESSIONS & ASSIGNMENTS ─────────────────────────

  async function renderSessionsSection() {
    container.innerHTML = `
      <div class="stack">
        <section class="panel">
          <div class="panel-head">
            <div>
              <h2>Sessions &amp; Instructor Assignments</h2>
              <p class="muted small">Create sessions, assign instructors, export activity, or load demo practice data.</p>
            </div>
            <div class="row-wrap">
              <button type="button" id="ops-load-demo" class="secondary small-btn">Load demo roster &amp; session</button>
              <button type="button" id="ops-export-all-activity" class="primary small-btn">Export all activity CSV</button>
            </div>
          </div>

          <form id="create-session-form" class="stack">
            <div class="grid-2">
              <label class="field">Session title *
                <input type="text" name="title" required maxlength="120" placeholder="e.g. Intro to Kotlin">
              </label>
              <label class="field">Session date *
                <input type="date" name="session_date" required value="${escapeHtml(todayCairo())}">
              </label>
            </div>
            <div class="row-wrap" style="justify-content:space-between">
              <label class="check-field">
                <input type="checkbox" name="is_demo">
                Demo session (for practice before approved rules are published)
              </label>
              <button type="submit" class="primary">Create session</button>
            </div>
          </form>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h3>Sessions</h3>
            <label class="check-field">
              <input type="checkbox" id="ops-show-closed" ${includeClosed ? 'checked' : ''}>
              Show closed
            </label>
          </div>
          <div id="ops-sessions-list" class="stack"><p class="small muted">Loading sessions...</p></div>
        </section>
      </div>
    `;

    container.querySelector('#ops-show-closed').addEventListener('change', e => {
      includeClosed = e.target.checked;
      loadSessionsList();
    });
    container.querySelector('#ops-load-demo').addEventListener('click', async () => {
      try {
        await api.rpc('load_demo_data');
        showToast('Demo roster and demo session are ready.');
        await loadSessionsList();
      } catch (error) {
        if (await handleForbiddenIfNeeded(error)) return;
        showToast(error.message, { error: true });
      }
    });
    container.querySelector('#ops-export-all-activity').addEventListener('click', () => exportSessionCsv(null, 'all-sessions'));
    container.querySelector('#create-session-form').addEventListener('submit', async e => {
      e.preventDefault();
      const form = e.currentTarget;
      const fd = new FormData(form);
      try {
        const created = await api.rpc('create_session', {
          p_title: String(fd.get('title') || ''),
          p_session_date: String(fd.get('session_date') || ''),
          p_is_demo: fd.get('is_demo') === 'on',
        });
        showToast(`Created session "${created.title}".`);
        form.reset();
        form.querySelector('[name="session_date"]').value = todayCairo();
        await loadSessionsList();
      } catch (error) {
        if (await handleForbiddenIfNeeded(error)) return;
        showToast(error.message, { error: true });
      }
    });

    await loadSessionsList();
  }

  async function loadSessionsList() {
    const listEl = container.querySelector('#ops-sessions-list');
    if (!listEl) return;
    try {
      const [sessions, staff] = await Promise.all([
        api.rpc('list_sessions', { p_include_closed: includeClosed }),
        api.rpc('list_staff'),
      ]);
      if (disposed) return;
      const activeStaff = (staff || []).filter(s => s.active);
      if (!sessions.length) {
        listEl.innerHTML = `<p class="small muted">No sessions match this filter.</p>`;
        return;
      }
      listEl.innerHTML = sessions.map(s => {
        const assignedIds = new Set((s.instructors || []).map(i => i.user_id));
        return `
          <article class="panel" style="padding:14px">
            <div class="panel-head" style="margin-bottom:8px">
              <div>
                <div class="row-wrap">
                  <strong>${escapeHtml(s.title)}</strong>
                  ${s.is_demo ? '<span class="badge demo">DEMO</span>' : ''}
                  <span class="badge ${s.status === 'open' ? 'approved' : ''}">${escapeHtml(s.status)}</span>
                </div>
                <p class="small muted" style="margin:3px 0 0">
                  ${escapeHtml(formatCairoDate(s.session_date))} · ${Number(s.awards)} awards · ${Number(s.stamps)} net stamps
                </p>
              </div>
              <div class="row-wrap">
                <button type="button" class="secondary small-btn export-session-btn" data-session-id="${escapeHtml(s.id)}" data-session-title="${escapeHtml(s.title)}">Export CSV</button>
                <button type="button" class="secondary small-btn toggle-session-btn" data-session-id="${escapeHtml(s.id)}" data-next-status="${s.status === 'open' ? 'closed' : 'open'}">
                  ${s.status === 'open' ? 'Close' : 'Reopen'}
                </button>
              </div>
            </div>

            <div>
              <span class="small muted" style="display:block; margin-bottom:4px; font-weight:600">Assigned instructors:</span>
              <div class="row-wrap">
                ${activeStaff.map(st => `
                  <label class="check-field" style="padding:2px 8px; border:1px solid var(--line); border-radius:10px; background:var(--subtle)">
                    <input type="checkbox" class="assign-toggle" data-session-id="${escapeHtml(s.id)}" data-staff-id="${escapeHtml(st.user_id)}" ${assignedIds.has(st.user_id) ? 'checked' : ''}>
                    <span>${escapeHtml(st.display_name)} <span class="small muted">(${escapeHtml(st.role)})</span></span>
                  </label>
                `).join('') || '<span class="small muted">No active staff.</span>'}
              </div>
            </div>
          </article>
        `;
      }).join('');

      listEl.querySelectorAll('.toggle-session-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          try {
            await api.rpc('set_session_status', {
              p_session_id: btn.dataset.sessionId,
              p_status: btn.dataset.nextStatus,
            });
            await loadSessionsList();
          } catch (error) {
            if (await handleForbiddenIfNeeded(error)) return;
            showToast(error.message, { error: true });
          }
        });
      });

      listEl.querySelectorAll('.export-session-btn').forEach(btn => {
        btn.addEventListener('click', () => exportSessionCsv(btn.dataset.sessionId, btn.dataset.sessionTitle));
      });

      listEl.querySelectorAll('.assign-toggle').forEach(cb => {
        cb.addEventListener('change', async () => {
          try {
            await api.rpc('set_assignment', {
              p_session_id: cb.dataset.sessionId,
              p_staff_id: cb.dataset.staffId,
              p_assigned: cb.checked,
            });
          } catch (error) {
            cb.checked = !cb.checked;
            if (await handleForbiddenIfNeeded(error)) return;
            showToast(error.message, { error: true });
          }
        });
      });
    } catch (error) {
      if (await handleForbiddenIfNeeded(error)) return;
      if (!disposed) listEl.innerHTML = `<p class="small" style="color:var(--danger-ink)">${escapeHtml(error.message)}</p>`;
    }
  }

  async function exportSessionCsv(sessionId, label) {
    try {
      const rows = await api.rpc('export_session_activity', { p_session_id: sessionId });
      const csv = toCsv(rows || [], [
        { label: 'Recorded At', key: 'recorded_at' },
        { label: 'Session', key: 'session' },
        { label: 'Session Date', key: 'session_date' },
        { label: 'Student ID', key: 'student_code' },
        { label: 'Full Name', key: 'full_name' },
        { label: 'Kind', key: 'kind' },
        { label: 'Label', key: 'label' },
        { label: 'Stamps', key: 'stamps' },
        { label: 'Balance After', key: 'balance_after' },
        { label: 'Staff', key: 'staff' },
        { label: 'Reason', key: 'reason' },
        { label: 'Entry ID', key: 'entry_id' },
        { label: 'Corrects ID', key: 'corrects_id' },
      ]);
      const slug = String(label || 'session').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      downloadCsv(`gdg-activity-${slug || 'session'}-${todayCairo()}.csv`, csv);
      showToast(`Exported ${(rows || []).length} activity row(s).`);
    } catch (error) {
      if (await handleForbiddenIfNeeded(error)) return;
      showToast(error.message, { error: true });
    }
  }

  // ───────────────────────── STAFF ACCESS ─────────────────────────

  async function renderStaffSection() {
    const rawHub = hubUrl || globalThis.STAMP_TRACKER_CONFIG?.hubUrl || 'https://mazenhero.github.io/gdg-aastmt-hub/';
    let manageInstructorsUrl;
    try {
      const parsed = new URL(rawHub);
      parsed.hash = '#manage-instructors';
      manageInstructorsUrl = parsed.toString();
    } catch {
      manageInstructorsUrl = `${String(rawHub).replace(/#.*$/, '')}#manage-instructors`;
    }

    container.innerHTML = `
      <div class="stack">
        <div class="banner">
          <span>
            <strong>Manage instructors in GDG Hub:</strong>
            Invite new staff, assign tracks or sessions, and revoke access from the shared Hub.
          </span>
          <a class="btn primary small-btn" href="${escapeHtml(manageInstructorsUrl)}">Manage instructors</a>
        </div>

        <section class="panel">
          <h2>Staff Access &amp; Roles</h2>
          <p class="muted small" style="margin:4px 0 12px">
            Roles are enforced by the database. Invite new staff from the shared Hub first, or update existing staff roles here.
          </p>
          <form id="staff-form" class="stack">
            <div class="grid-2">
              <label class="field">Email *
                <input type="email" name="email" required placeholder="staff@example.com">
              </label>
              <label class="field">Display name *
                <input type="text" name="display_name" required maxlength="80" placeholder="e.g. Karim">
              </label>
            </div>
            <div class="row-wrap" style="justify-content:space-between">
              <div class="row-wrap">
                <label class="field" style="min-width:180px">Role
                  <select name="role">
                    <option value="instructor">Instructor</option>
                    <option value="operations">Operations</option>
                  </select>
                </label>
                <label class="check-field" style="margin-top:22px">
                  <input type="checkbox" name="active" checked>
                  Active
                </label>
              </div>
              <button type="submit" class="primary">Save staff member</button>
            </div>
          </form>
        </section>

        <section class="panel">
          <h3>Current staff</h3>
          <div id="ops-staff-list" class="entry-list"><p class="small muted">Loading staff...</p></div>
        </section>
      </div>
    `;

    const form = container.querySelector('#staff-form');
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const fd = new FormData(form);
      try {
        const saved = await api.rpc('save_staff', {
          p_email: String(fd.get('email') || ''),
          p_display_name: String(fd.get('display_name') || ''),
          p_role: String(fd.get('role') || 'instructor'),
          p_active: fd.get('active') === 'on',
        });
        showToast(`Saved ${saved.display_name} (${saved.role}).`);
        form.reset();
        form.querySelector('[name="active"]').checked = true;
        await loadStaffList();
      } catch (error) {
        if (await handleForbiddenIfNeeded(error)) return;
        showToast(error.message, { error: true });
      }
    });

    await loadStaffList();

    async function loadStaffList() {
      const listEl = container.querySelector('#ops-staff-list');
      if (!listEl) return;
      try {
        const list = await api.rpc('list_staff');
        if (disposed) return;
        listEl.innerHTML = (list || []).map(st => `
          <div class="entry-row">
            <div class="entry-copy">
              <div class="row-wrap">
                <strong>${escapeHtml(st.display_name)}</strong>
                <span class="badge">${escapeHtml(st.role)}</span>
                ${!st.active ? '<span class="badge problem">Inactive</span>' : ''}
              </div>
              <span class="small muted">${escapeHtml(st.email)}</span>
            </div>
            <button type="button" class="secondary small-btn edit-staff-btn" data-email="${escapeHtml(st.email)}">Edit</button>
          </div>
        `).join('') || '<p class="small muted">No staff members found.</p>';

        listEl.querySelectorAll('.edit-staff-btn').forEach(btn => {
          btn.addEventListener('click', () => {
            const st = (list || []).find(item => item.email === btn.dataset.email);
            if (!st) return;
            form.querySelector('[name="email"]').value = st.email;
            form.querySelector('[name="display_name"]').value = st.display_name;
            form.querySelector('[name="role"]').value = st.role;
            form.querySelector('[name="active"]').checked = Boolean(st.active);
            form.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
        });
      } catch (error) {
        if (await handleForbiddenIfNeeded(error)) return;
        if (!disposed) listEl.innerHTML = `<p class="small" style="color:var(--danger-ink)">${escapeHtml(error.message)}</p>`;
      }
    }
  }

  return {
    render,
    refresh: () => render(currentSection),
    destroy() {
      disposed = true;
    },
  };
}
