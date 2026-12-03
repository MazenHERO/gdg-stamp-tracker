import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, buildRoster, toCsv } from '../public/js/csv.js';

test('keeps leading zeros and quoted commas', () => {
  const { rows, counts } = buildRoster('Student ID,Name\r\n000123,"Adel, Mariam"\n0042,Omar Khaled\n');
  assert.deepEqual(rows.map(r => [r.student_code, r.full_name]), [['000123', 'Adel, Mariam'], ['0042', 'Omar Khaled']]);
  assert.equal(counts.problems, 0);
});

test('flags duplicate IDs with their row numbers', () => {
  const { rows, duplicates } = buildRoster('id,name\n0042,A\n42,B\n0042,C\n');
  assert.deepEqual([...duplicates.keys()], ['0042']);
  assert.match(rows[0].problems[0], /rows 1, 3/);
  assert.equal(rows[1].problems.length, 0, '42 and 0042 are different IDs');
});

test('handles BOM, semicolons, extra columns and missing headers', () => {
  assert.deepEqual(parseCsv('\uFEFFa;b\n1;2'), [['a', 'b'], ['1', '2']]);
  const r = buildRoster('Email,Full Name,Registration Number\nx@y,Salma,00077\n');
  assert.deepEqual([r.rows[0].student_code, r.rows[0].full_name], ['00077', 'Salma']);
  const noHeader = buildRoster('0001,Nour\n0002,Hany\n');
  assert.equal(noHeader.rows.length, 2);
  assert.match(noHeader.warnings[0], /No header/);
});

test('flags spreadsheet-mangled and reserved IDs', () => {
  const { rows } = buildRoster('id,name\n1.23E+11,A\nDEMO-1,B\n,C\n0009,\n');
  assert.match(rows[0].problems[0], /scientific/);
  assert.match(rows[1].problems[0], /reserved/);
  assert.match(rows[2].problems[0], /Missing student ID/);
  assert.match(rows[3].problems[0], /Missing name/);
});

test('exports escape quotes and neutralise formulas but keep numbers', () => {
  const csv = toCsv([{ a: '=HYPERLINK("x")', b: -1, c: '0042' }], [{ label: 'A', key: 'a' }, { label: 'B', key: 'b' }, { label: 'C', key: 'c' }]);
  assert.equal(csv, '\uFEFFA,B,C\r\n"\'=HYPERLINK(""x"")",-1,0042\r\n');
});

test('supports Member ID and optional Card Date headers', () => {
  const withDate = buildRoster('Member ID,Name,Card Date\r\n00412,Mariam,2026-10-15\n00413,Omar,15/10/2026\n00415,Salma,\n');
  assert.equal(withDate.counts.problems, 0);
  assert.equal(withDate.rows.length, 3);
  assert.deepEqual(
    [withDate.rows[0].student_code, withDate.rows[0].full_name, withDate.rows[0].card_issued_on],
    ['00412', 'Mariam', '2026-10-15'],
  );
  assert.deepEqual(
    [withDate.rows[1].student_code, withDate.rows[1].full_name, withDate.rows[1].card_issued_on],
    ['00413', 'Omar', '2026-10-15'],
  );
  assert.equal(withDate.rows[2].student_code, '00415');
  assert.equal(withDate.rows[2].full_name, 'Salma');
  assert.ok(!withDate.rows[2].card_issued_on);

  const badDate = buildRoster('Member ID,Name,Card Date\n00416,Ali,2026-02-30\n');
  assert.equal(badDate.counts.problems, 1);
  assert.match(badDate.rows[0].problems[0], /Card issue date/);

  const withoutDate = buildRoster('Member ID,Name\n00414,Youssef\n');
  assert.equal(withoutDate.counts.problems, 0);
  assert.equal(withoutDate.rows[0].student_code, '00414');
  assert.equal(withoutDate.rows[0].full_name, 'Youssef');
  assert.ok(!withoutDate.rows[0].card_issued_on);
});
