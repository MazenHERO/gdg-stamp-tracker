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

const ID_HEADERS = ['student id', 'student_id', 'studentid', 'id', 'code', 'student code', 'student_code', 'registration number', 'registration no', 'reg no', 'reg. no', 'reg number'];
const NAME_HEADERS = ['name', 'full name', 'full_name', 'fullname', 'student name', 'student_name'];
const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;

// Returns { rows: [{ row, student_code, full_name, problems: [] }], duplicates: Map, warnings: [], counts }
export function buildRoster(text) {
  const table = parseCsv(text);
  const warnings = [];
  if (!table.length) return { rows: [], duplicates: new Map(), warnings: ['The file is empty.'], counts: { total: 0, problems: 0 } };
  const header = table[0].map(norm);
  let idCol = header.findIndex(h => ID_HEADERS.includes(h));
  let nameCol = header.findIndex(h => NAME_HEADERS.includes(h));
  let body = table.slice(1);
  if (idCol < 0 || nameCol < 0) {
    if (idCol >= 0 || nameCol >= 0) {
      warnings.push('Could not find both a student ID column and a name column. Use headers "Student ID" and "Name".');
      return { rows: [], duplicates: new Map(), warnings, counts: { total: 0, problems: 0 } };
    }
    idCol = 0; nameCol = 1; body = table;
    warnings.push('No header row found: reading column 1 as student ID and column 2 as name.');
  }
  const rows = body.map((cells, i) => ({
    row: i + 1,
    student_code: String(cells[idCol] ?? '').trim(),
    full_name: String(cells[nameCol] ?? '').trim().replace(/\s+/g, ' '),
    problems: [],
  }));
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
