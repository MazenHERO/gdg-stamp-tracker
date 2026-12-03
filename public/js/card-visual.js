import { escapeHtml, formatCairoDate } from './state.js';

function formatCardDate(dateStr) {
  if (!dateStr) return '__/__/20__';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).trim());
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return formatCairoDate(dateStr) || '__/__/20__';
}

function renderGdgEmblemSvg(size = 64, decorative = true) {
  return `
    <svg class="lc-emblem-svg" width="${size}" height="${size}" viewBox="0 0 100 100" ${decorative ? 'aria-hidden="true"' : ''}>
      <!-- 4-segment outer ring matching GDG Bonus Card 2.pdf -->
      <path d="M50 7 A43 43 0 0 0 7 50" fill="none" stroke="#4285f4" stroke-width="5" stroke-linecap="butt"/>
      <path d="M93 50 A43 43 0 0 0 50 7" fill="none" stroke="#ea4335" stroke-width="5" stroke-linecap="butt"/>
      <path d="M7 50 A43 43 0 0 0 50 93" fill="none" stroke="#34a853" stroke-width="5" stroke-linecap="butt"/>
      <path d="M50 93 A43 43 0 0 0 93 50" fill="none" stroke="#fbbc04" stroke-width="5" stroke-linecap="butt"/>
      <!-- Subtle drop shadow behind brackets -->
      <g transform="translate(0, 2.5)" opacity="0.22">
        <path d="M41 34 L23 48" fill="none" stroke="#0f172a" stroke-width="11" stroke-linecap="round"/>
        <path d="M23 50 L41 64" fill="none" stroke="#0f172a" stroke-width="11" stroke-linecap="round"/>
        <path d="M59 34 L77 48" fill="none" stroke="#0f172a" stroke-width="11" stroke-linecap="round"/>
        <path d="M77 50 L59 64" fill="none" stroke="#0f172a" stroke-width="11" stroke-linecap="round"/>
      </g>
      <!-- Left bracket (<): Red top, Blue bottom -->
      <path d="M41 34 L23 48" fill="none" stroke="#ea4335" stroke-width="10.5" stroke-linecap="round"/>
      <path d="M23 50 L41 64" fill="none" stroke="#4285f4" stroke-width="10.5" stroke-linecap="round"/>
      <!-- Right bracket (>): Green top, Yellow bottom -->
      <path d="M59 34 L77 48" fill="none" stroke="#34a853" stroke-width="10.5" stroke-linecap="round"/>
      <path d="M77 50 L59 64" fill="none" stroke="#fbbc04" stroke-width="10.5" stroke-linecap="round"/>
    </svg>
  `;
}

function renderWatermarkSvg() {
  return `
    <svg class="lc-watermark-svg" viewBox="0 0 120 120" aria-hidden="true">
      <circle cx="60" cy="60" r="52" fill="none" stroke="#4285f4" stroke-width="6"/>
      <path d="M48 41 L27 58" fill="none" stroke="#ea4335" stroke-width="12" stroke-linecap="round"/>
      <path d="M27 62 L48 79" fill="none" stroke="#4285f4" stroke-width="12" stroke-linecap="round"/>
      <path d="M72 41 L93 58" fill="none" stroke="#34a853" stroke-width="12" stroke-linecap="round"/>
      <path d="M93 62 L72 79" fill="none" stroke="#fbbc04" stroke-width="12" stroke-linecap="round"/>
    </svg>
  `;
}

function renderStampSealSvg() {
  return `
    <svg class="lc-stamp-seal-svg" viewBox="0 0 64 64" aria-hidden="true">
      <circle cx="32" cy="32" r="24" fill="#eff6ff" stroke="#2563eb" stroke-width="2.5"/>
      <circle cx="32" cy="32" r="20" fill="none" stroke="#4285f4" stroke-width="1.2" stroke-dasharray="3 2" opacity="0.7"/>
      <path d="M27 23 L17 31.5" fill="none" stroke="#2563eb" stroke-width="5.2" stroke-linecap="round"/>
      <path d="M17 32.5 L27 41" fill="none" stroke="#3b82f6" stroke-width="5.2" stroke-linecap="round"/>
      <path d="M37 23 L47 31.5" fill="none" stroke="#2563eb" stroke-width="5.2" stroke-linecap="round"/>
      <path d="M47 32.5 L37 41" fill="none" stroke="#3b82f6" stroke-width="5.2" stroke-linecap="round"/>
      <circle cx="50" cy="50" r="9.5" fill="#16a34a" stroke="#ffffff" stroke-width="2"/>
      <path d="M46 50 L48.8 52.8 L54.2 47.4" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;
}

function renderFooterEmblemSvg() {
  return `
    <svg class="lc-footer-emblem" width="18" height="18" viewBox="0 0 64 64" aria-hidden="true">
      <circle cx="32" cy="32" r="27" fill="none" stroke="#4285f4" stroke-width="3.5"/>
      <path d="M27 23 L17 31.5" fill="none" stroke="#4285f4" stroke-width="5" stroke-linecap="round"/>
      <path d="M17 32.5 L27 41" fill="none" stroke="#4285f4" stroke-width="5" stroke-linecap="round"/>
      <path d="M37 23 L47 31.5" fill="none" stroke="#4285f4" stroke-width="5" stroke-linecap="round"/>
      <path d="M47 32.5 L37 41" fill="none" stroke="#4285f4" stroke-width="5" stroke-linecap="round"/>
    </svg>
  `;
}

function renderSnakeSlot(slotNum, filled, { connRight = false, connDown = false } = {}) {
  const numLabel = String(slotNum).padStart(2, '0');
  const isEarned = slotNum <= filled;
  return `
    <div class="lc-slot ${isEarned ? 'is-filled' : 'is-empty'}" role="listitem" aria-label="Slot ${numLabel}: ${isEarned ? 'Stamped' : 'Empty'}">
      <div class="lc-slot-ring-wrap">
        <span class="lc-slot-num" aria-hidden="true">${numLabel}</span>
        <div class="lc-slot-circle ${isEarned ? 'is-filled' : ''}">
          ${isEarned ? renderStampSealSvg() : ''}
        </div>
        ${connRight ? '<span class="lc-conn-h" aria-hidden="true"></span>' : ''}
        ${connDown ? '<span class="lc-conn-v" aria-hidden="true"></span>' : ''}
      </div>
    </div>
  `;
}

function renderProgressSlots(filled, cardSize) {
  if (cardSize === 6) {
    return `
      <div class="lc-snake-grid" role="list" aria-label="${filled} of 6 stamps earned">
        ${renderSnakeSlot(1, filled, { connRight: true })}
        ${renderSnakeSlot(2, filled, { connRight: true })}
        ${renderSnakeSlot(3, filled, { connDown: true })}
        ${renderSnakeSlot(6, filled, { connRight: true })}
        ${renderSnakeSlot(5, filled, { connRight: true })}
        ${renderSnakeSlot(4, filled, {})}
      </div>
    `;
  }
  const items = [];
  for (let i = 1; i <= cardSize; i++) {
    items.push(renderSnakeSlot(i, filled, {}));
  }
  return `
    <div class="lc-snake-grid lc-snake-grid--custom" role="list" aria-label="${filled} of ${cardSize} stamps earned">
      ${items.join('')}
    </div>
  `;
}

/**
 * Renders the physical-style GDG AASTMT Cairo Loyalty Card (front identity + 01-06 snake progress)
 * paired with a high-contrast status summary pill.
 */
export function renderLoyaltyCardHtml({
  fullName,
  studentCode,
  issuedOn,
  stampsCount = 0,
  cardSize = 6,
  cardStatus = 'active',
  collection = null,
  isDemo = false,
  compact = false,
}) {
  const safeSize = Math.max(1, Number(cardSize) || 6);
  const rawCount = Math.max(0, Number(stampsCount) || 0);
  const filled = Math.min(rawCount, safeSize);
  const formattedDate = formatCardDate(issuedOn);
  const hasDate = Boolean(issuedOn);
  const isRewardCollected = cardStatus === 'reward_collected';
  const isRewardReady = !isRewardCollected && rawCount >= safeSize && cardStatus === 'active';

  let statusBadgeHtml = `<span class="lc-status-pill is-progress">In progress</span>`;
  if (isRewardCollected) {
    statusBadgeHtml = `<span class="lc-status-pill is-collected">Reward collected</span>`;
  } else if (isRewardReady) {
    statusBadgeHtml = `<span class="lc-status-pill is-ready">Reward ready</span>`;
  }

  const collectionNote = isRewardCollected && collection?.reward_description
    ? `<span class="lc-status-meta">${escapeHtml(collection.reward_description)}</span>`
    : '';

  return `
    <div class="loyalty-card-shell ${compact ? 'is-compact' : ''}">
      <article class="loyalty-card ${compact ? 'is-compact' : ''}" aria-label="GDG AASTMT Cairo Loyalty Card for ${escapeHtml(fullName || 'Member')}">
        <span class="lc-corner lc-corner-tl" aria-hidden="true"></span>
        <span class="lc-corner lc-corner-tr" aria-hidden="true"></span>
        <span class="lc-corner lc-corner-bl" aria-hidden="true"></span>
        <span class="lc-corner lc-corner-br" aria-hidden="true"></span>
        <div class="lc-watermark" aria-hidden="true">${renderWatermarkSvg()}</div>

        <div class="lc-inner">
          <header class="lc-header">
            <div class="lc-emblem">${renderGdgEmblemSvg(compact ? 48 : 58)}</div>
            <div class="lc-brand">GDG AASTMT <span class="lc-brand-cairo">CAIRO</span></div>
            <div class="lc-subtitle">Loyalty Card</div>
          </header>

          <div class="lc-fields">
            <div class="lc-field-row">
              <span class="lc-field-label">Name</span>
              <span class="lc-field-line">${escapeHtml(fullName || '')}</span>
            </div>
            <div class="lc-field-row">
              <span class="lc-field-label">Member ID</span>
              <span class="lc-field-line lc-code">${escapeHtml(studentCode || '')}</span>
            </div>
            <div class="lc-field-row">
              <span class="lc-field-label">Date</span>
              <span class="lc-field-line lc-date ${hasDate ? '' : 'is-placeholder'}">${escapeHtml(formattedDate)}</span>
            </div>
          </div>

          <div class="lc-divider" aria-hidden="true"></div>

          <section class="lc-progress" aria-label="Loyalty progress">
            <div class="lc-progress-title">LOYALTY PROGRESS</div>
            ${renderProgressSlots(filled, safeSize)}
          </section>

          <footer class="lc-footer">
            <span>${safeSize === 6 ? 'SIX' : safeSize}</span>
            ${renderFooterEmblemSvg()}
            <span>ONE REWARD</span>
          </footer>
        </div>
      </article>

      <div class="lc-status-bar">
        <div class="row-wrap">
          <span class="lc-count-pill"><strong>${rawCount}</strong> of ${safeSize} ${safeSize === 1 ? 'stamp' : 'stamps'}</span>
          ${statusBadgeHtml}
          ${isDemo ? '<span class="badge demo">DEMO</span>' : ''}
        </div>
        ${collectionNote}
      </div>
    </div>
  `;
}
