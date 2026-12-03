// Database rules, exercised against the real migrations in PGlite.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDatabase, addUser, callRpc } from '../dev/db.mjs';

let db, ops, karim, laila, stranger, demoSession, liveSession, policy;
const rid = () => randomUUID();
const rejects = async (promise, pattern) => {
  await assert.rejects(promise, err => { assert.match(err.message, pattern); return true; });
};

before(async () => {
  db = await createDatabase();
  ops = await addUser(db, { email: 'ops@test', name: 'Nadia', role: 'operations' });
  karim = await addUser(db, { email: 'karim@test', name: 'Karim', role: 'instructor' });
  laila = await addUser(db, { email: 'laila@test', name: 'Laila', role: 'instructor' });
  stranger = await addUser(db, { email: 'nobody@test', name: 'Nobody' });
  demoSession = (await callRpc(db, ops, 'load_demo_data')).session_id;
  await callRpc(db, ops, 'set_assignment', { p_session_id: demoSession, p_staff_id: karim, p_assigned: true });
  liveSession = (await callRpc(db, ops, 'create_session', { p_title: 'Intro to Kotlin', p_session_date: '2026-12-03', p_is_demo: false })).id;
  await callRpc(db, ops, 'set_assignment', { p_session_id: liveSession, p_staff_id: karim, p_assigned: true });
  policy = await callRpc(db, ops, 'get_policy');
});

const find = async (code, user = ops, session = demoSession) =>
  (await callRpc(db, user, 'search_students', { p_session_id: session, p_query: code }))[0];
const award = (user, student, type, session = demoSession, request = rid()) =>
  callRpc(db, user, 'award_stamp', { p_request_id: request, p_session_id: session, p_student_id: student, p_award_type_id: type });

test('browsers cannot read or write tables directly', async () => {
  for (const role of ['authenticated', 'anon']) {
    await db.exec('begin');
    await db.exec(`set local role ${role}`);
    await assert.rejects(db.query('select * from public.ledger'), /permission denied/);
    await db.exec('rollback');
  }
  await db.exec('begin');
  await db.exec('set local role authenticated');
  await assert.rejects(db.query(`select app_private.student_total(gen_random_uuid())`), /permission denied/);
  await db.exec('rollback');
});

test('signed-in users without a staff role and anonymous callers are refused', async () => {
  await rejects(callRpc(db, stranger, 'whoami'), /not set up/);
  await rejects(callRpc(db, null, 'get_policy'), /permission denied|not set up/);
});

test('roles are enforced on the server', async () => {
  await rejects(callRpc(db, karim, 'import_roster', { p_rows: [{ student_code: '1', full_name: 'X' }], p_file_name: 'x.csv' }), /Only operations/);
  await rejects(callRpc(db, karim, 'export_totals'), /Only operations/);
  await rejects(callRpc(db, karim, 'create_session', { p_title: 'x', p_session_date: '2026-12-03', p_is_demo: true }), /Only operations/);
  await rejects(callRpc(db, karim, 'save_staff', { p_email: 'karim@test', p_display_name: 'K', p_role: 'operations', p_active: true }), /Only operations/);
  // Laila is not assigned to the demo session.
  await rejects(callRpc(db, laila, 'search_students', { p_session_id: demoSession, p_query: 'mar' }), /not assigned/);
  assert.deepEqual(await callRpc(db, laila, 'my_sessions'), []);
  const karimSessions = await callRpc(db, karim, 'my_sessions');
  assert.equal(karimSessions.length, 2);
});

test('the demo policy is clearly labelled and live awards stay off until approved rules are published', async () => {
  assert.equal(policy.status, 'demo');
  assert.equal(policy.live_awards_enabled, false);
  assert.match(policy.title, /DEMO/);
  for (const key of ['earns_answer', 'limit_answer', 'full_card_answer', 'duplicate_answer']) assert.match(policy[key], /^Demo:/);
  await callRpc(db, ops, 'import_roster', { p_rows: [{ student_code: '00412', full_name: 'Real Student' }], p_file_name: 'r.csv' });
  const real = await find('00412', karim, liveSession);
  const card = await callRpc(db, karim, 'student_card', { p_session_id: liveSession, p_student_id: real.id });
  assert.ok(card.awards.every(a => /Live awards are off/.test(a.blocked_reason)));
  await rejects(award(karim, real.id, policy.award_types[0].id, liveSession), /Live awards are off/);
  // A demo student in a live session is also refused.
  const demo = await find('DEMO-0006', karim, liveSession);
  await rejects(award(karim, demo.id, policy.award_types[0].id, liveSession), /Live awards are off/);
});

test('release scenario: opening balance 4, award, duplicate from a second device, lost reply, correction', async () => {
  const mariam = await find('DEMO-0001');
  const opening = await callRpc(db, ops, 'record_opening_balance', {
    p_request_id: rid(), p_student_id: mariam.id, p_stamps: 4, p_verified_on: '2026-12-01', p_note: 'Physical card checked at desk' });
  assert.equal(opening.after, 4);
  // Phone and dashboard both start at 4.
  assert.equal((await callRpc(db, karim, 'student_card', { p_session_id: demoSession, p_student_id: mariam.id })).total, 4);
  assert.equal((await callRpc(db, ops, 'student_history', { p_student_id: mariam.id })).total, 4);

  const attended = policy.award_types[0].id;
  const requestId = rid();
  const first = await award(karim, mariam.id, attended, demoSession, requestId);
  assert.deepEqual([first.before, first.after, first.replayed], [4, 5, false]);

  // Same tap retried after a lost reply: original result returned, nothing added.
  const status = await callRpc(db, karim, 'request_status', { p_request_id: requestId });
  assert.equal(status.after, 5);
  const retry = await award(karim, mariam.id, attended, demoSession, requestId);
  assert.deepEqual([retry.entry_id, retry.after, retry.replayed], [first.entry_id, 5, true]);

  // Second device (operations) tries the same award: refused as a duplicate.
  await rejects(award(ops, mariam.id, attended, demoSession), /Already earned this session \(recorded by Karim/);

  // Undo the accidental tap; the correction is in history.
  await rejects(callRpc(db, karim, 'undo_entry', { p_request_id: rid(), p_entry_id: first.entry_id, p_reason: '  ' }), /reason/);
  const undo = await callRpc(db, karim, 'undo_entry', { p_request_id: rid(), p_entry_id: first.entry_id, p_reason: 'Accidental tap' });
  assert.deepEqual([undo.before, undo.after, undo.stamps], [5, 4, -1]);
  await rejects(callRpc(db, ops, 'undo_entry', { p_request_id: rid(), p_entry_id: first.entry_id, p_reason: 'again' }), /already corrected/);

  // After the correction the award is eligible again.
  const again = await award(ops, mariam.id, attended, demoSession);
  assert.equal(again.after, 5);

  const history = await callRpc(db, ops, 'student_history', { p_student_id: mariam.id });
  assert.equal(history.total, 5);
  assert.deepEqual(history.breakdown, { opening_balance: 4, awards: 2, corrections: -1 });
  assert.deepEqual(history.entries.map(e => [e.kind, e.stamps, e.after, e.created_by_name]), [
    ['opening_balance', 4, 4, 'Nadia'], ['award', 1, 5, 'Karim'], ['correction', -1, 4, 'Karim'], ['award', 1, 5, 'Nadia']]);
  assert.equal(history.entries.reduce((sum, e) => sum + e.stamps, 0), history.total);
  const card = await callRpc(db, karim, 'student_card', { p_session_id: demoSession, p_student_id: mariam.id });
  assert.equal(card.total, 5);
  assert.equal(card.session_earned, 1);
});

test('opening balance can be recorded once per student and survives a roster re-import', async () => {
  await callRpc(db, ops, 'import_roster', { p_rows: [{ student_code: '000123', full_name: 'Hana  Mostafa' }], p_file_name: 'a.csv' });
  const hana = (await callRpc(db, ops, 'search_students', { p_session_id: null, p_query: '000123' }))[0];
  assert.equal(hana.student_code, '000123');
  assert.equal(hana.full_name, 'Hana Mostafa');
  await rejects(callRpc(db, karim, 'record_opening_balance', { p_request_id: rid(), p_student_id: hana.id, p_stamps: 3, p_verified_on: '2026-12-01', p_note: 'x' }), /Only operations/);
  await rejects(callRpc(db, ops, 'record_opening_balance', { p_request_id: rid(), p_student_id: hana.id, p_stamps: 3, p_verified_on: '2026-12-01', p_note: '' }), /note/);
  await callRpc(db, ops, 'record_opening_balance', { p_request_id: rid(), p_student_id: hana.id, p_stamps: 3, p_verified_on: '2026-12-01', p_note: 'Card #88' });
  await rejects(callRpc(db, ops, 'record_opening_balance', { p_request_id: rid(), p_student_id: hana.id, p_stamps: 7, p_verified_on: '2026-12-01', p_note: 'again' }), /already recorded/);

  const rows = [{ student_code: '000123', full_name: 'Hana Mostafa Ali' }, { student_code: '0042', full_name: 'Ziad Samy' }];
  const preview = await callRpc(db, ops, 'preview_roster', { p_rows: rows });
  assert.deepEqual(preview.map(r => [r.student_code, r.status, r.existing_total, r.has_opening_balance]),
    [['000123', 'update', 3, true], ['0042', 'new', null, false]]);
  assert.deepEqual(await callRpc(db, ops, 'import_roster', { p_rows: rows, p_file_name: 'b.csv' }), { new: 1, updated: 1, unchanged: 0 });
  assert.deepEqual(await callRpc(db, ops, 'import_roster', { p_rows: rows, p_file_name: 'b.csv' }), { new: 0, updated: 0, unchanged: 2 });
  const after = await callRpc(db, ops, 'student_history', { p_student_id: hana.id });
  assert.equal(after.total, 3);
  assert.equal(after.student.full_name, 'Hana Mostafa Ali');
});

test('duplicate and invalid roster IDs are flagged and block the import', async () => {
  const rows = [{ student_code: '0007', full_name: 'A' }, { student_code: '0007', full_name: 'B' }, { student_code: 'DEMO-9', full_name: 'C' }, { student_code: '', full_name: 'D' }];
  const preview = await callRpc(db, ops, 'preview_roster', { p_rows: rows });
  assert.deepEqual(preview.map(r => r.status), ['duplicate', 'duplicate', 'invalid', 'invalid']);
  await rejects(callRpc(db, ops, 'import_roster', { p_rows: rows, p_file_name: 'bad.csv' }), /duplicate or invalid/);
  assert.equal((await callRpc(db, ops, 'search_students', { p_session_id: null, p_query: '0007' })).length, 0);
});

test('session limit, card-full rule and closed sessions come from the policy', async () => {
  const omar = await find('DEMO-0003');
  const [attended, task] = policy.award_types.map(a => a.id);
  await award(karim, omar.id, attended);
  await award(karim, omar.id, task);
  const card = await callRpc(db, karim, 'student_card', { p_session_id: demoSession, p_student_id: omar.id });
  assert.equal(card.session_earned, 2);
  assert.ok(card.awards.every(a => a.blocked_reason));

  const youssef = await find('DEMO-0004');
  await callRpc(db, ops, 'record_opening_balance', { p_request_id: rid(), p_student_id: youssef.id, p_stamps: 10, p_verified_on: '2026-11-20', p_note: 'Full physical card' });
  await rejects(award(karim, youssef.id, attended), /Card is full: 10 of 10/);

  const closed = (await callRpc(db, ops, 'create_session', { p_title: 'Old demo', p_session_date: '2026-11-01', p_is_demo: true })).id;
  await callRpc(db, ops, 'set_session_status', { p_session_id: closed, p_status: 'closed' });
  await rejects(award(ops, (await find('DEMO-0005')).id, attended, closed), /closed/);
});

test('history is append-only, even for the database owner', async () => {
  await assert.rejects(db.query(`update public.ledger set stamps = 99`), /cannot be edited/);
  await assert.rejects(db.query(`delete from public.ledger`), /cannot be edited/);
});

test('publishing approved rules turns on live awards with the approved values', async () => {
  const approved = await callRpc(db, ops, 'publish_policy', { p_policy: {
    title: 'Test approved rules', card_wording: 'Test wording', earns_answer: 'Attend', limit_answer: 'One per session',
    full_card_answer: 'Card stays full', duplicate_answer: 'Once per session', card_size: 8, full_card_blocks: true,
    session_cap: 1, approved_by: 'Test lead', approved_on: '2026-12-02',
    award_types: [{ label: 'Attended', stamps: 1, duplicate_rule: 'once_per_session' }] } });
  assert.equal(approved.live_awards_enabled, true);
  assert.equal((await callRpc(db, karim, 'get_policy')).id, approved.id);
  const real = await find('00412', karim, liveSession);
  const result = await award(karim, real.id, approved.award_types[0].id, liveSession);
  assert.equal(result.after, 1);
  await rejects(award(karim, real.id, policy.award_types[0].id, liveSession), /not part of the current rules/);
  await rejects(callRpc(db, karim, 'publish_policy', { p_policy: {} }), /Only operations/);
});

test('exports reconcile with history', async () => {
  const totals = await callRpc(db, ops, 'export_totals');
  for (const row of totals) assert.equal(row.total, row.opening_balance + row.awards + row.corrections);
  const mariam = totals.find(r => r.student_code === 'DEMO-0001');
  assert.equal(mariam.total, 5);
  const activity = await callRpc(db, ops, 'export_session_activity', { p_session_id: demoSession });
  assert.ok(activity.some(a => a.kind === 'correction' && a.reason === 'Accidental tap' && a.staff === 'Karim'));
});

test('operations cannot lock themselves out', async () => {
  await rejects(callRpc(db, ops, 'save_staff', { p_email: 'ops@test', p_display_name: 'Nadia', p_role: 'instructor', p_active: true }), /own operations access/);
  await rejects(callRpc(db, ops, 'save_staff', { p_email: 'missing@test', p_display_name: 'M', p_role: 'instructor', p_active: true }), /No login exists/);
  const saved = await callRpc(db, ops, 'save_staff', { p_email: 'nobody@test', p_display_name: 'Now staff', p_role: 'instructor', p_active: true });
  assert.equal(saved.role, 'instructor');
});
