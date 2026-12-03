import { escapeHtml, formatCairoDate, todayCairo } from './state.js';

const DUP_LABELS = {
  once_per_session: 'Once per session',
  once_per_period: 'Once per period',
  unlimited: 'No duplicate limit',
};

export function renderPolicyView({ container, policy, me, api, onPolicyUpdated, onForbidden, showToast }) {
  if (!policy) {
    container.innerHTML = `<section class="panel"><h2>Policy unavailable</h2><p class="muted">Could not load the chapter loyalty-card rules.</p></section>`;
    return;
  }

  const isDemo = policy.status === 'demo';
  const isOps = me?.role === 'operations';

  const limitPills = [];
  if (policy.session_cap != null) limitPills.push(`Session cap: ${policy.session_cap} ${policy.session_cap === 1 ? 'stamp' : 'stamps'}`);
  if (policy.period_cap != null) {
    const range = policy.period_starts_on && policy.period_ends_on
      ? ` (${formatCairoDate(policy.period_starts_on)} – ${formatCairoDate(policy.period_ends_on)})`
      : '';
    limitPills.push(`${policy.period_label || 'Period'} cap: ${policy.period_cap}${range}`);
  } else if (policy.period_label) {
    const range = policy.period_starts_on && policy.period_ends_on
      ? ` (${formatCairoDate(policy.period_starts_on)} – ${formatCairoDate(policy.period_ends_on)})`
      : '';
    limitPills.push(`Cycle: ${policy.period_label}${range}`);
  }
  if (policy.card_size != null) {
    limitPills.push(`Card size: ${policy.card_size} ${policy.card_size === 1 ? 'stamp' : 'stamps'}${policy.full_card_blocks ? ' (stops when full)' : ''}`);
  }

  const awardRows = (policy.award_types || []).map(a => `
    <div class="entry-row">
      <div class="entry-copy">
        <strong>${escapeHtml(a.label)}</strong>
        ${a.description ? `<span class="small muted">${escapeHtml(a.description)}</span>` : ''}
        <span class="small muted">Duplicate rule: ${escapeHtml(DUP_LABELS[a.duplicate_rule] || a.duplicate_rule)}</span>
      </div>
      <span class="badge approved">+${Number(a.stamps)} ${Number(a.stamps) === 1 ? 'stamp' : 'stamps'}</span>
    </div>
  `).join('');

  container.innerHTML = `
    <div class="stack">
      <section class="panel">
        <div class="panel-head">
          <div>
            <div class="spectrum" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
            <h2>Chapter Loyalty-Card Rules</h2>
            <p class="muted small">${escapeHtml(policy.title)}</p>
          </div>
          <span class="badge ${isDemo ? 'demo' : 'approved'}">
            ${isDemo ? 'DEMO MODE · Live awards disabled' : 'APPROVED CHAPTER RULES · Live awards active'}
          </span>
        </div>

        ${isDemo ? `
          <div class="banner warn" style="margin-bottom:14px">
            <span><strong>Practice only:</strong> Live awards are locked until the chapter's approved loyalty-card wording is published. Demo students and demo sessions remain available for rehearsal.</span>
          </div>
        ` : `
          <p class="small muted" style="margin-top:0">Approved by <strong>${escapeHtml(policy.approved_by || 'Chapter lead')}</strong> on ${escapeHtml(formatCairoDate(policy.approved_on))}.</p>
        `}

        <div class="stack">
          <div>
            <h3>Approved card wording</h3>
            <blockquote class="wording-quote">${escapeHtml(policy.card_wording)}</blockquote>
          </div>

          <div class="qa-grid">
            <article class="qa-card">
              <h3>1. What earns a stamp?</h3>
              <p>${escapeHtml(policy.earns_answer)}</p>
            </article>
            <article class="qa-card">
              <h3>2. How many can a student earn, and over what period?</h3>
              <p>${escapeHtml(policy.limit_answer)}</p>
            </article>
            <article class="qa-card">
              <h3>3. What happens when the card is full?</h3>
              <p>${escapeHtml(policy.full_card_answer)}</p>
            </article>
            <article class="qa-card">
              <h3>4. When do two awards count as duplicates?</h3>
              <p>${escapeHtml(policy.duplicate_answer)}</p>
            </article>
          </div>

          ${limitPills.length ? `<div class="row-wrap">${limitPills.map(p => `<span class="badge">${escapeHtml(p)}</span>`).join('')}</div>` : ''}

          <div>
            <h3>Configured award actions</h3>
            <div class="entry-list">${awardRows || '<p class="muted">No award actions configured.</p>'}</div>
          </div>
        </div>
      </section>

      ${isOps ? renderPublishSection(policy) : ''}
    </div>
  `;

  if (!isOps) return;

  const form = container.querySelector('#publish-policy-form');
  const awardList = container.querySelector('#policy-award-editor');
  const addAwardBtn = container.querySelector('#add-award-row');
  const statusEl = container.querySelector('#publish-policy-status');

  const addAwardRow = (initial = { label: '', description: '', stamps: 1, duplicate_rule: 'once_per_session' }) => {
    const row = document.createElement('div');
    row.className = 'panel award-editor-row';
    row.style.padding = '12px';
    row.innerHTML = `
      <div class="grid-2">
        <label class="field">What the student earned *
          <input type="text" name="award_label" required maxlength="80" placeholder="e.g. Attended the session" value="${escapeHtml(initial.label)}">
        </label>
        <div class="grid-2">
          <label class="field">Stamps *
            <input type="number" name="award_stamps" required min="1" max="50" value="${Number(initial.stamps) || 1}">
          </label>
          <label class="field">Duplicate rule *
            <select name="award_dup">
              <option value="once_per_session" ${initial.duplicate_rule === 'once_per_session' ? 'selected' : ''}>Once per session</option>
              <option value="once_per_period" ${initial.duplicate_rule === 'once_per_period' ? 'selected' : ''}>Once per period</option>
              <option value="unlimited" ${initial.duplicate_rule === 'unlimited' ? 'selected' : ''}>No duplicate limit</option>
            </select>
          </label>
        </div>
      </div>
      <div class="row-wrap" style="margin-top:8px; justify-content:space-between">
        <label class="field" style="flex:1; min-width:220px">Short description (optional)
          <input type="text" name="award_desc" maxlength="140" placeholder="Shown under the action button" value="${escapeHtml(initial.description || '')}">
        </label>
        <button type="button" class="danger-btn small-btn remove-award-row">Remove</button>
      </div>
    `;
    row.querySelector('.remove-award-row').addEventListener('click', () => {
      if (awardList.children.length <= 1) {
        showToast('Keep at least one award action.', { error: true });
        return;
      }
      row.remove();
    });
    awardList.append(row);
  };

  addAwardRow();
  addAwardBtn?.addEventListener('click', () => addAwardRow());

  form?.addEventListener('submit', async event => {
    event.preventDefault();
    statusEl.textContent = '';
    const fd = new FormData(form);
    const numOrNull = key => {
      const raw = String(fd.get(key) || '').trim();
      return raw === '' ? null : Number(raw);
    };
    const strOrNull = key => {
      const raw = String(fd.get(key) || '').trim();
      return raw === '' ? null : raw;
    };

    const awardTypes = [...awardList.querySelectorAll('.award-editor-row')].map(row => ({
      label: row.querySelector('[name="award_label"]').value.trim(),
      description: row.querySelector('[name="award_desc"]').value.trim() || null,
      stamps: Number(row.querySelector('[name="award_stamps"]').value),
      duplicate_rule: row.querySelector('[name="award_dup"]').value,
    })).filter(a => a.label);

    if (!awardTypes.length) {
      statusEl.textContent = 'Add at least one award action.';
      return;
    }

    const payload = {
      title: String(fd.get('title') || '').trim(),
      card_wording: String(fd.get('card_wording') || '').trim(),
      earns_answer: String(fd.get('earns_answer') || '').trim(),
      limit_answer: String(fd.get('limit_answer') || '').trim(),
      full_card_answer: String(fd.get('full_card_answer') || '').trim(),
      duplicate_answer: String(fd.get('duplicate_answer') || '').trim(),
      card_size: numOrNull('card_size'),
      full_card_blocks: fd.get('full_card_blocks') === 'on',
      session_cap: numOrNull('session_cap'),
      period_cap: numOrNull('period_cap'),
      period_label: strOrNull('period_label'),
      period_starts_on: strOrNull('period_starts_on'),
      period_ends_on: strOrNull('period_ends_on'),
      approved_by: String(fd.get('approved_by') || '').trim(),
      approved_on: String(fd.get('approved_on') || '').trim(),
      award_types: awardTypes,
    };

    const submitBtn = form.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    try {
      const updated = await api.rpc('publish_policy', { p_policy: payload });
      showToast('Approved chapter rules published. Live awards are now enabled.');
      await onPolicyUpdated(updated);
    } catch (error) {
      if ((error.status === 403 || error.hint === 'forbidden') && onForbidden) {
        await onForbidden(error);
        return;
      }
      statusEl.textContent = error.message;
      showToast(error.message, { error: true });
    } finally {
      submitBtn.disabled = false;
    }
  });
}

function renderPublishSection(policy) {
  const today = todayCairo();
  return `
    <section class="panel">
      <details>
        <summary style="cursor:pointer; font-weight:700; font-size:1.05rem">
          Publish Approved Chapter Rules (Operations only)
        </summary>
        <p class="muted small" style="margin-top:8px">
          Publishing approved rules replaces the ${policy.status === 'demo' ? 'demo rules' : 'current rules'} and enables live awards for non-demo sessions.
          Only include limits, card sizes, or duplicate rules explicitly stated in the chapter's approved loyalty-card wording.
        </p>
        <form id="publish-policy-form" class="stack" style="margin-top:12px">
          <div class="grid-2">
            <label class="field">Policy title *
              <input type="text" name="title" required maxlength="120" placeholder="e.g. GDG AASTMT Cairo · Spring 2027 Loyalty Card">
            </label>
            <div class="grid-2">
              <label class="field">Approved by *
                <input type="text" name="approved_by" required maxlength="80" placeholder="Lead or board name">
              </label>
              <label class="field">Approved on *
                <input type="date" name="approved_on" required value="${escapeHtml(today)}">
              </label>
            </div>
          </div>

          <label class="field">Verbatim approved loyalty-card wording *
            <textarea name="card_wording" required placeholder="Paste the chapter's exact approved wording..."></textarea>
          </label>

          <div class="grid-2">
            <label class="field">1. What earns a stamp? *
              <textarea name="earns_answer" required placeholder="Plain answer from the approved wording"></textarea>
            </label>
            <label class="field">2. How many can a student earn, and over what period? *
              <textarea name="limit_answer" required placeholder="Session or term limit, or state none"></textarea>
            </label>
            <label class="field">3. What happens when the card is full? *
              <textarea name="full_card_answer" required placeholder="Card capacity and what happens when reached"></textarea>
            </label>
            <label class="field">4. When do two awards count as duplicates? *
              <textarea name="duplicate_answer" required placeholder="e.g. Same award in the same session"></textarea>
            </label>
          </div>

          <div class="grid-2">
            <label class="field">Card size (stamps, optional)
              <input type="number" name="card_size" min="1" max="500" placeholder="e.g. 6">
            </label>
            <label class="field">Max stamps per session (optional)
              <input type="number" name="session_cap" min="1" max="500" placeholder="e.g. 1 (leave blank if unlimited)">
            </label>
          </div>

          <label class="check-field">
            <input type="checkbox" name="full_card_blocks">
            Stop adding stamps once the card reaches card size
          </label>

          <div class="grid-2">
            <label class="field">Period label (if period limit applies)
              <input type="text" name="period_label" maxlength="60" placeholder="e.g. Spring 2027">
            </label>
            <label class="field">Max stamps in period (optional)
              <input type="number" name="period_cap" min="1" max="5000" placeholder="Leave blank if none">
            </label>
            <label class="field">Period starts on
              <input type="date" name="period_starts_on">
            </label>
            <label class="field">Period ends on
              <input type="date" name="period_ends_on">
            </label>
          </div>

          <div class="stack">
            <div class="panel-head" style="margin-bottom:0">
              <h3>Award actions *</h3>
              <button type="button" id="add-award-row" class="secondary small-btn">+ Add award action</button>
            </div>
            <div id="policy-award-editor" class="stack"></div>
          </div>

          <label class="check-field">
            <input type="checkbox" required>
            I confirm this matches the chapter's approved loyalty-card wording and should enable live awards.
          </label>

          <p id="publish-policy-status" class="small" style="color:var(--danger-ink); margin:0" role="status"></p>
          <div>
            <button type="submit" class="primary">Publish approved rules</button>
          </div>
        </form>
      </details>
    </section>
  `;
}
