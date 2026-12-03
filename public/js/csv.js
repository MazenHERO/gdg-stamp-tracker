// CSV roster parsing. Student IDs stay as text so leading zeros survive.

export function parseCsv(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const delimiter = detectDelimiter(src);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delimiter) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(cell => cell.trim() !== ''));
}

function detectDelimiter(src) {
  const first = src.split(/\r?\n/, 1)[0] || '';
  const counts = [',', ';', '\t'].map(d => [d, first.split(d).length]);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 1 ? counts[0][0] : ',';
}

const ID_HEADERS = [
  'student id', 'student_id', 'studentid', 'id', 'code', 'student code', 'student_code',
  'member id', 'member_id', 'memberid', 'member code', 'member_code',
  'registration number', 'registration no', 'reg no', 'reg. no', 'reg number',
];
const NAME_HEADERS = ['name', 'full name', 'full_name', 'fullname', 'student name', 'student_name', 'member name', 'member_name'];
const CARD_DATE_HEADERS = ['card date', 'card_date', 'issued on', 'issued_on', 'issue date', 'date'];
const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function parseCardDate(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { value: null, error: null };

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    if (!isValidCalendarDate(Number(y), Number(m), Number(d))) {
      return { value: null, error: 'Card issue date is not a valid calendar date' };
    }
    return { value: s, error: null };
  }

  const dmyMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    const year = Number(dmyMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return { value: null, error: 'Card issue date is not a valid calendar date' };
    }
    return {
      value: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      error: null,
    };
  }

  return { value: null, error: 'Card issue date must be YYYY-MM-DD or DD/MM/YYYY' };
}

// Returns { rows: [{ row, student_code, full_name, card_issued_on, problems: [] }], duplicates: Map, warnings: [], counts }
export function buildRoster(text) {
  const table = parseCsv(text);
  const warnings = [];
  if (!table.length) return { rows: [], duplicates: new Map(), warnings: ['The file is empty.'], counts: { total: 0, problems: 0 } };
  const header = table[0].map(norm);
  let idCol = header.findIndex(h => ID_HEADERS.includes(h));
  let nameCol = header.findIndex(h => NAME_HEADERS.includes(h));
  let dateCol = header.findIndex(h => CARD_DATE_HEADERS.includes(h));
  let body = table.slice(1);
  if (idCol < 0 || nameCol < 0) {
    if (idCol >= 0 || nameCol >= 0) {
      warnings.push('Could not find both a member ID column and a name column. Use headers "Member ID" (or "Student ID") and "Name".');
      return { rows: [], duplicates: new Map(), warnings, counts: { total: 0, problems: 0 } };
    }
    idCol = 0; nameCol = 1; dateCol = -1; body = table;
    warnings.push('No header row found: reading column 1 as member ID and column 2 as name.');
  }
  const rows = body.map((cells, i) => {
    const parsedDate = dateCol >= 0 ? parseCardDate(cells[dateCol]) : { value: null, error: null };
    const problems = [];
    if (parsedDate.error) problems.push(parsedDate.error);
    return {
      row: i + 1,
      student_code: String(cells[idCol] ?? '').trim(),
      full_name: String(cells[nameCol] ?? '').trim().replace(/\s+/g, ' '),
      card_issued_on: parsedDate.value,
      problems,
    };
  });
  const seen = new Map();
  for (const r of rows) seen.set(r.student_code, [...(seen.get(r.student_code) || []), r.row]);
  const duplicates = new Map([...seen].filter(([code, list]) => code && list.length > 1));
  for (const r of rows) {
    if (!r.student_code) r.problems.push('Missing student ID');
    else if (/^\d+(\.\d+)?e\+?\d+$/i.test(r.student_code)) r.problems.push('ID looks converted by a spreadsheet (scientific notation)');
    else if (!ID_PATTERN.test(r.student_code)) r.problems.push('ID has unsupported characters');
    else if (/^demo-/i.test(r.student_code)) r.problems.push('DEMO- IDs are reserved for demo data');
    if (!r.full_name) r.problems.push('Missing name');
    if (duplicates.has(r.student_code)) r.problems.push(`Duplicate ID (rows ${duplicates.get(r.student_code).join(', ')})`);
  }
  return { rows, duplicates, warnings, counts: { total: rows.length, problems: rows.filter(r => r.problems.length).length } };
}

// CSV export with spreadsheet-formula neutralising for text cells.
export function toCsv(records, columns) {
  const cell = value => {
    if (value === null || value === undefined) return '';
    let s = String(value);
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n;]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [columns.map(c => cell(c.label)).join(',')];
  for (const record of records) lines.push(columns.map(c => cell(typeof c.value === 'function' ? c.value(record) : record[c.key])).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
