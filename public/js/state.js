// Shared formatting, HTML escaping, and resilient local workspace persistence.

const WORKSPACE_KEY = 'gdg-stamp-tracker:workspace';
const CAIRO_TZ = 'Africa/Cairo';

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const workspaceStore = {
  load() {
    try {
      const parsed = JSON.parse(globalThis.localStorage?.getItem(WORKSPACE_KEY) || '{}');
      return {
        tab: typeof parsed.tab === 'string' ? parsed.tab : 'stamp',
        sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : '',
        studentId: typeof parsed.studentId === 'string' ? parsed.studentId : '',
        query: typeof parsed.query === 'string' ? parsed.query : '',
      };
    } catch {
      return { tab: 'stamp', sessionId: '', studentId: '', query: '' };
    }
  },
  save(patch) {
    const next = { ...this.load(), ...patch };
    try {
      globalThis.localStorage?.setItem(WORKSPACE_KEY, JSON.stringify(next));
    } catch { /* ignore private-mode storage failures */ }
    return next;
  },
};

export function firstName(fullName) {
  const cleaned = String(fullName ?? '').replace(/\s*\(demo\)\s*$/i, '').trim();
  if (!cleaned) return 'Student';
  return cleaned.split(/\s+/)[0];
}

export function pluralStamps(n) {
  return Math.abs(Number(n)) === 1 ? 'stamp' : 'stamps';
}

export function formatAwardSummary(entry) {
  const base = `${firstName(entry.student_name)} · ${entry.before} → ${entry.after} ${pluralStamps(entry.after)}`;
  if (entry.kind === 'award' && entry.label) {
    return `${base} · ${entry.label}.`;
  }
  return `${base}.`;
}

export function formatCairoTime(iso) {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: CAIRO_TZ,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

export function formatCairoDateTime(iso) {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: CAIRO_TZ,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

export function formatCairoDate(dateStr) {
  if (!dateStr) return '';
  try {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    if (!y || !m || !d) return String(dateStr);
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'UTC',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(new Date(Date.UTC(y, m - 1, d)));
  } catch {
    return String(dateStr);
  }
}

export function todayCairo() {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: CAIRO_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function downloadCsv(filename, csvText) {
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
