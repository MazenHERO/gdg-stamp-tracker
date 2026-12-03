// Database rules, exercised against the real migrations in PGlite.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createDatabase, addUser, callRpc } from '../dev/db.mjs';
import { todayCairo } from '../public/js/state.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pgArray = ids => `{${ids.join(',')}}`;
function shiftIsoDate(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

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

test('the approved 6-stamp policy turns on live awards and enforces strict demo/real isolation', async () => {
  assert.equal(policy.status, 'approved');
  assert.equal(policy.live_awards_enabled, true);
  assert.equal(policy.card_size, 6);
  assert.equal(policy.session_cap, 1);
  assert.equal(policy.full_card_blocks, true);
  assert.equal(policy.award_types.length, 3);

  await callRpc(db, ops, 'import_roster', { p_rows: [{ student_code: '00901', full_name: 'Real Student' }], p_file_name: 'r.csv' });
  const real = await find('00901', karim, liveSession);
  const card = await callRpc(db, karim, 'student_card', { p_session_id: liveSession, p_student_id: real.id });
  assert.equal(card.total, 0);
  assert.equal(card.card_size, 6);

  // Demo students are excluded from live session searches and cannot earn stamps in live sessions.
  assert.equal(await find('DEMO-0006', karim, liveSession), undefined);
  const demo = await find('DEMO-0006', karim, demoSession);
  await rejects(award(karim, demo.id, policy.award_types[0].id, liveSession), /Demo members cannot earn stamps in live sessions/);

  // Real members cannot earn stamps in demo sessions.
  await rejects(award(karim, real.id, policy.award_types[0].id, demoSession), /Demo sessions can only award demo members/);

  // Real member can earn in live session under the approved policy.
  const res = await award(karim, real.id, policy.award_types[0].id, liveSession);
  assert.equal(res.after, 1);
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
  await rejects(award(ops, mariam.id, attended, demoSession), /Already earned this session: .*recorded by Karim/);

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
  await rejects(callRpc(db, ops, 'record_opening_balance', { p_request_id: rid(), p_student_id: hana.id, p_stamps: 7, p_verified_on: '2026-12-01', p_note: 'too many' }), /between 0 and 6/);
  await rejects(callRpc(db, ops, 'record_opening_balance', { p_request_id: rid(), p_student_id: hana.id, p_stamps: 4, p_verified_on: '2026-12-01', p_note: 'again' }), /already recorded/);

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
  await rejects(award(karim, omar.id, task), /Already earned this session/);
  const card = await callRpc(db, karim, 'student_card', { p_session_id: demoSession, p_student_id: omar.id });
  assert.equal(card.session_earned, 1);
  assert.ok(card.awards.every(a => a.blocked_reason));
  assert.ok(card.activities.every(a => a.blocked_reason));

  const youssef = await find('DEMO-0004');
  await callRpc(db, ops, 'record_opening_balance', { p_request_id: rid(), p_student_id: youssef.id, p_stamps: 6, p_verified_on: '2026-11-20', p_note: 'Full physical card' });
  await rejects(award(karim, youssef.id, attended), /Card is full: 6 of 6/);

  const closed = (await callRpc(db, ops, 'create_session', { p_title: 'Old demo', p_session_date: '2026-11-01', p_is_demo: true })).id;
  await callRpc(db, ops, 'set_session_status', { p_session_id: closed, p_status: 'closed' });
  await rejects(award(ops, (await find('DEMO-0005')).id, attended, closed), /closed/);
});

test('history is append-only, even for the database owner', async () => {
  await assert.rejects(db.query(`update public.ledger set stamps = 99`), /cannot be edited/);
  await assert.rejects(db.query(`delete from public.ledger`), /cannot be edited/);
});

test('publishing updated approved rules retires old award types and keeps 6-stamp live awards active', async () => {
  const approved = await callRpc(db, ops, 'publish_policy', { p_policy: {
    title: 'GDG AASTMT Cairo · Revised Wording', card_wording: 'Revised 6-stamp card wording',
    earns_answer: 'Eligible activity earns 1 stamp', limit_answer: 'Max 1 per session',
    full_card_answer: '6 stamps = Reward ready', duplicate_answer: 'Once per activity ID',
    card_size: 6, full_card_blocks: true, session_cap: 1,
    approved_by: 'Test lead', approved_on: '2026-12-03',
    award_types: [
      { label: 'Special event entry', stamps: 1, duplicate_rule: 'once_per_session' },
      { label: 'Weekly assignment', stamps: 1, duplicate_rule: 'once_per_session' },
      { label: 'DataCamp challenge', stamps: 1, duplicate_rule: 'once_per_period' },
    ] } });
  assert.equal(approved.live_awards_enabled, true);
  assert.equal(approved.card_size, 6);
  assert.equal(approved.session_cap, 1);
  assert.equal((await callRpc(db, karim, 'get_policy')).id, approved.id);
  const real = await find('00901', karim, liveSession);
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

test('direct table access to shared Hub identity and assignment tables is denied for authenticated and anon', async () => {
  const tables = [
    'user_profiles',
    'staff_permissions',
    'track_catalog',
    'track_assignments',
    'session_assignment_history',
    'staff_invitations',
  ];
  for (const role of ['authenticated', 'anon']) {
    for (const table of tables) {
      await db.exec('begin');
      await db.exec(`set local role ${role}`);
      await assert.rejects(db.query(`select * from public.${table}`), /permission denied/);
      await db.exec('rollback');
    }
  }
});

test('my_hub_access returns access summary for unassigned users, instructors, and operations', async () => {
  const plainUser = await addUser(db, { email: 'plain@test', name: 'Plain User' });
  const plainAccess = await callRpc(db, plainUser, 'my_hub_access');
  assert.equal(plainAccess.has_stamp_access, false);
  assert.equal(plainAccess.has_staff_access, false);
  assert.equal(plainAccess.has_attendance_access, false);
  assert.equal(plainAccess.is_active_staff, false);
  assert.deepEqual(plainAccess.assigned_tracks, []);
  assert.deepEqual(plainAccess.assigned_sessions, []);

  // Laila is an active instructor with no assigned sessions or tracks yet.
  const lailaAccess = await callRpc(db, laila, 'my_hub_access');
  assert.equal(lailaAccess.is_active_staff, true);
  assert.equal(lailaAccess.has_stamp_access, false);
  assert.equal(lailaAccess.has_staff_access, false);
  assert.deepEqual(lailaAccess.assigned_sessions, []);

  // Grant Karim a canonical track assignment and verify my_hub_access returns both tracks and sessions.
  await db.query(
    `insert into public.track_assignments (user_id, track_slug, assigned_by) values ($1, 'full-stack', $2)`,
    [karim, ops],
  );
  const karimAccess = await callRpc(db, karim, 'my_hub_access');
  assert.equal(karimAccess.has_stamp_access, true);
  assert.equal(karimAccess.has_staff_access, true);
  assert.equal(karimAccess.has_attendance_access, true);
  assert.equal(karimAccess.assigned_tracks.length, 1);
  assert.equal(karimAccess.assigned_tracks[0].slug, 'full-stack');
  assert.ok(karimAccess.assigned_sessions.some(s => s.id === demoSession));
  assert.ok(karimAccess.assigned_sessions.some(s => s.id === liveSession));

  const opsAccess = await callRpc(db, ops, 'my_hub_access');
  assert.equal(opsAccess.is_operations, true);
  assert.equal(opsAccess.has_stamp_access, true);
  assert.equal(opsAccess.has_staff_access, true);
});

test('revoking session assignment or staff access records audit fields, blocks instructor RPCs, and preserves other staff and ledger history', async () => {
  await callRpc(db, ops, 'set_assignment', { p_session_id: demoSession, p_staff_id: laila, p_assigned: true });
  const currentPolicy = await callRpc(db, ops, 'get_policy');
  const awardTypeId = currentPolicy.award_types[0].id;
  const student = await find('DEMO-0002', laila, demoSession);
  const lailaAward = await award(laila, student.id, awardTypeId, demoSession);
  assert.equal(lailaAward.after, 1);

  // Revoke Laila's assignment to demoSession.
  await callRpc(db, ops, 'set_assignment', { p_session_id: demoSession, p_staff_id: laila, p_assigned: false });
  const histRows = await db.query(
    `select revoked_by, revoked_at from public.session_assignment_history
     where session_id = $1 and user_id = $2 order by assigned_at desc limit 1`,
    [demoSession, laila],
  );
  assert.equal(histRows.rows[0].revoked_by, ops);
  assert.ok(histRows.rows[0].revoked_at);

  await rejects(callRpc(db, laila, 'search_students', { p_session_id: demoSession, p_query: 'DEMO-0002' }), /not assigned/);
  await rejects(callRpc(db, laila, 'student_card', { p_session_id: demoSession, p_student_id: student.id }), /not assigned/);
  await rejects(award(laila, student.id, awardTypeId, demoSession), /not assigned/);
  await rejects(callRpc(db, laila, 'undo_entry', { p_request_id: rid(), p_entry_id: lailaAward.entry_id, p_reason: 'Late undo' }), /not assigned/);
  assert.equal((await callRpc(db, laila, 'my_hub_access')).has_stamp_access, false);

  // Karim remains assigned and ledger history is preserved.
  const karimCard = await callRpc(db, karim, 'student_card', { p_session_id: demoSession, p_student_id: student.id });
  assert.equal(karimCard.total, 1);
  assert.ok(karimCard.entries.some(e => e.entry_id === lailaAward.entry_id));

  // Revoke Karim's staff access completely.
  await callRpc(db, ops, 'save_staff', { p_email: 'karim@test', p_display_name: 'Karim', p_role: 'instructor', p_active: false });
  const permRows = await db.query(
    `select active, revoked_by, revoked_at from public.staff_permissions where user_id = $1`,
    [karim],
  );
  assert.equal(permRows.rows[0].active, false);
  assert.equal(permRows.rows[0].revoked_by, ops);
  assert.ok(permRows.rows[0].revoked_at);

  const karimAssignHist = await db.query(
    `select revoked_by, revoked_at from public.session_assignment_history where user_id = $1 and session_id = $2`,
    [karim, demoSession],
  );
  assert.equal(karimAssignHist.rows[0].revoked_by, ops);
  assert.ok(karimAssignHist.rows[0].revoked_at);

  await rejects(callRpc(db, karim, 'search_students', { p_session_id: demoSession, p_query: 'DEMO-0002' }), /not set up/);
  await rejects(callRpc(db, karim, 'student_card', { p_session_id: demoSession, p_student_id: student.id }), /not set up/);
  await rejects(award(karim, student.id, awardTypeId, demoSession), /not set up/);
  await rejects(callRpc(db, karim, 'undo_entry', { p_request_id: rid(), p_entry_id: lailaAward.entry_id, p_reason: 'Blocked' }), /not set up/);
  const karimAfter = await callRpc(db, karim, 'my_hub_access');
  assert.equal(karimAfter.has_stamp_access, false);
  assert.equal(karimAfter.has_staff_access, false);

  // Operations still sees preserved ledger history.
  const opsHist = await callRpc(db, ops, 'student_history', { p_student_id: student.id });
  assert.equal(opsHist.total, 1);
  assert.ok(opsHist.entries.some(e => e.entry_id === lailaAward.entry_id));
});

test('loyalty card 1: ordinary attendance earns 0 stamps and unlinked weekly session offers 0 activity actions', async () => {
  const inst = await addUser(db, { email: 'inst-lc1@test', name: 'Tariq', role: 'instructor' });
  const today = todayCairo();
  const weeklySession = await callRpc(db, ops, 'create_session_v2', {
    p_title: 'Robotics Weekly Attendance Only',
    p_session_date: today,
    p_is_demo: false,
    p_track_slug: 'robotics',
    p_session_kind: 'weekly',
  });
  await callRpc(db, ops, 'set_assignment', { p_session_id: weeklySession.id, p_staff_id: inst, p_assigned: true });

  await callRpc(db, ops, 'import_roster', {
    p_rows: [{ student_code: '00500', full_name: 'Nour El-Din' }],
    p_file_name: 'lc1.csv',
  });

  const sessions = await callRpc(db, inst, 'my_sessions');
  const listed = sessions.find(s => s.id === weeklySession.id);
  assert.ok(listed);
  assert.equal(listed.session_kind, 'weekly');
  assert.equal(listed.track_slug, 'robotics');
  assert.equal(listed.activity_count, 0);

  const searchHit = await find('00500', inst, weeklySession.id);
  assert.equal(searchHit.total, 0);
  assert.equal(searchHit.session_earned, 0);
  assert.equal(searchHit.session_award, null);
  assert.equal(searchHit.reward_ready, false);

  const card = await callRpc(db, inst, 'student_card', { p_session_id: weeklySession.id, p_student_id: searchHit.id });
  assert.equal(card.total, 0);
  assert.equal(card.session_earned, 0);
  assert.deepEqual(card.activities, []);
  assert.deepEqual(card.entries, []);

  const hist = await callRpc(db, ops, 'student_history', { p_student_id: searchHit.id });
  assert.equal(hist.total, 0);
  assert.equal(hist.entries.length, 0);
});

test('loyalty card 2 & 3: same-session cap under concurrent award_activity and separate special event in same week', async () => {
  const instA = await addUser(db, { email: 'inst-lc2a@test', name: 'Salma', role: 'instructor' });
  const instB = await addUser(db, { email: 'inst-lc2b@test', name: 'Ziad', role: 'instructor' });
  const today = todayCairo();

  const fsSession = await callRpc(db, ops, 'create_session_v2', {
    p_title: 'Full Stack Week 1',
    p_session_date: today,
    p_is_demo: false,
    p_track_slug: 'full-stack',
    p_session_kind: 'weekly',
  });
  await callRpc(db, ops, 'set_assignment', { p_session_id: fsSession.id, p_staff_id: instA, p_assigned: true });
  await callRpc(db, ops, 'set_assignment', { p_session_id: fsSession.id, p_staff_id: instB, p_assigned: true });

  await callRpc(db, ops, 'generate_weekly_assignments', {
    p_cycle_id: null,
    p_track_slug: 'full-stack',
    p_weeks: [{ week_number: 1, title: 'FS Week 1 Lab', due_date: today, skipped: false, session_ids: [fsSession.id] }],
  });
  const dc1 = await callRpc(db, ops, 'save_datacamp_challenge', {
    p_cycle_id: null,
    p_challenge_slot: 1,
    p_title: 'DataCamp Challenge 1',
    p_description: 'Python Fundamentals',
    p_window_starts_on: shiftIsoDate(today, -7),
    p_window_ends_on: shiftIsoDate(today, 14),
    p_session_ids: pgArray([fsSession.id]),
  });

  await callRpc(db, ops, 'import_roster', {
    p_rows: [{ student_code: '00501', full_name: 'Heba Samir' }],
    p_file_name: 'lc2.csv',
  });
  const heba = await find('00501', instA, fsSession.id);
  const initialCard = await callRpc(db, instA, 'student_card', { p_session_id: fsSession.id, p_student_id: heba.id });
  assert.equal(initialCard.activities.length, 2);
  assert.ok(initialCard.activities.every(a => a.blocked_reason === null));
  const weeklyAct = initialCard.activities.find(a => a.category === 'weekly_assignment');
  assert.ok(weeklyAct);

  // Concurrent award_activity across two instructors in the same session: exactly 1 succeeds, 1 rejects.
  const results = await Promise.allSettled([
    callRpc(db, instA, 'award_activity', { p_request_id: rid(), p_session_id: fsSession.id, p_student_id: heba.id, p_activity_id: weeklyAct.id }),
    callRpc(db, instB, 'award_activity', { p_request_id: rid(), p_session_id: fsSession.id, p_student_id: heba.id, p_activity_id: dc1.id }),
  ]);
  const fulfilled = results.filter(r => r.status === 'fulfilled');
  const rejected = results.filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /Already earned this session/);
  assert.equal(fulfilled[0].value.before, 0);
  assert.equal(fulfilled[0].value.after, 1);

  const cardA = await callRpc(db, instA, 'student_card', { p_session_id: fsSession.id, p_student_id: heba.id });
  const cardB = await callRpc(db, instB, 'student_card', { p_session_id: fsSession.id, p_student_id: heba.id });
  assert.equal(cardA.total, 1);
  assert.equal(cardB.total, 1);
  assert.equal(cardA.session_award.activity_id, fulfilled[0].value.activity_id);
  assert.equal(cardB.session_award.activity_id, fulfilled[0].value.activity_id);
  assert.ok(cardA.activities.every(a => a.blocked_reason));

  // Separate Special Event in the same week earns +1, and second check-in at the same event is rejected.
  const special = await callRpc(db, ops, 'create_special_event', {
    p_cycle_id: null,
    p_title: 'GDG Study Jam Kickoff',
    p_session_date: today,
    p_description: 'Special event stamp',
    p_instructor_ids: pgArray([instA]),
    p_is_demo: false,
  });
  assert.equal(special.session.session_kind, 'special_event');
  assert.equal(special.activity.category, 'special_event');

  const spCard = await callRpc(db, instA, 'student_card', { p_session_id: special.session.id, p_student_id: heba.id });
  assert.equal(spCard.activities.length, 1);
  assert.equal(spCard.activities[0].blocked_reason, null);

  const spAward = await callRpc(db, instA, 'award_activity', {
    p_request_id: rid(), p_session_id: special.session.id, p_student_id: heba.id, p_activity_id: special.activity.id,
  });
  assert.equal(spAward.before, 1);
  assert.equal(spAward.after, 2);

  await rejects(
    callRpc(db, ops, 'award_activity', {
      p_request_id: rid(), p_session_id: special.session.id, p_student_id: heba.id, p_activity_id: special.activity.id,
    }),
    /Already credited|Already earned this session/,
  );
  assert.equal((await callRpc(db, ops, 'student_history', { p_student_id: heba.id })).total, 2);
});

test('loyalty card 4: chapter-wide DataCamp limit, 2-slot cap, and idempotent weekly generator', async () => {
  const inst = await addUser(db, { email: 'inst-lc4@test', name: 'Maged', role: 'instructor' });
  const today = todayCairo();

  const robSession = await callRpc(db, ops, 'create_session_v2', {
    p_title: 'Robotics Week 1',
    p_session_date: today,
    p_is_demo: false,
    p_track_slug: 'robotics',
    p_session_kind: 'weekly',
  });
  const fsSession2 = await callRpc(db, ops, 'create_session_v2', {
    p_title: 'Full Stack Week 2',
    p_session_date: today,
    p_is_demo: false,
    p_track_slug: 'full-stack',
    p_session_kind: 'weekly',
  });
  await callRpc(db, ops, 'set_assignment', { p_session_id: robSession.id, p_staff_id: inst, p_assigned: true });
  await callRpc(db, ops, 'set_assignment', { p_session_id: fsSession2.id, p_staff_id: inst, p_assigned: true });

  const dc1 = await callRpc(db, ops, 'save_datacamp_challenge', {
    p_cycle_id: null,
    p_challenge_slot: 1,
    p_title: 'DataCamp Challenge 1',
    p_description: 'Track-wide Challenge 1',
    p_window_starts_on: shiftIsoDate(today, -7),
    p_window_ends_on: shiftIsoDate(today, 21),
    p_session_ids: pgArray([robSession.id, fsSession2.id]),
  });
  const dc2 = await callRpc(db, ops, 'save_datacamp_challenge', {
    p_cycle_id: null,
    p_challenge_slot: 2,
    p_title: 'DataCamp Challenge 2',
    p_description: 'Track-wide Challenge 2',
    p_window_starts_on: shiftIsoDate(today, -7),
    p_window_ends_on: shiftIsoDate(today, 21),
    p_session_ids: pgArray([fsSession2.id]),
  });

  await callRpc(db, ops, 'import_roster', {
    p_rows: [
      { student_code: '00502', full_name: 'Yara Adel' },
      { student_code: '00503', full_name: 'Karim Tarek' },
    ],
    p_file_name: 'lc4.csv',
  });
  const yara = await find('00502', inst, robSession.id);
  const karimT = await find('00503', inst, robSession.id);

  // Yara earns Challenge 1 in Robotics -> blocked in Full Stack, while Challenge 2 in Full Stack succeeds.
  const earnDc1 = await callRpc(db, inst, 'award_activity', {
    p_request_id: rid(), p_session_id: robSession.id, p_student_id: yara.id, p_activity_id: dc1.id,
  });
  assert.equal(earnDc1.after, 1);

  const fsCard = await callRpc(db, inst, 'student_card', { p_session_id: fsSession2.id, p_student_id: yara.id });
  const fsDc1 = fsCard.activities.find(a => a.id === dc1.id);
  assert.match(fsDc1.blocked_reason, /Already credited|DataCamp Challenge 1 already earned/);
  await rejects(
    callRpc(db, inst, 'award_activity', {
      p_request_id: rid(), p_session_id: fsSession2.id, p_student_id: yara.id, p_activity_id: dc1.id,
    }),
    /Already credited|DataCamp Challenge 1 already earned/,
  );

  const earnDc2 = await callRpc(db, inst, 'award_activity', {
    p_request_id: rid(), p_session_id: fsSession2.id, p_student_id: yara.id, p_activity_id: dc2.id,
  });
  assert.deepEqual([earnDc2.before, earnDc2.after], [1, 2]);

  // Operations cannot create a 3rd official DataCamp challenge via RPC or raw SQL.
  await rejects(
    callRpc(db, ops, 'save_datacamp_challenge', {
      p_cycle_id: null, p_challenge_slot: 3, p_title: 'Challenge 3', p_description: null,
      p_window_starts_on: null, p_window_ends_on: null, p_session_ids: null,
    }),
    /Only DataCamp Challenge 1 and Challenge 2/,
  );
  await rejects(
    callRpc(db, ops, 'save_activity', {
      p_activity_id: null, p_cycle_id: null, p_category: 'datacamp_challenge', p_title: 'Challenge 3',
      p_description: null, p_track_slug: null, p_week_number: null, p_due_date: null,
      p_window_starts_on: null, p_window_ends_on: null, p_challenge_slot: 3,
      p_skipped: false, p_active: true, p_is_demo: false, p_session_ids: null,
    }),
    /Only DataCamp Challenge 1 and Challenge 2/,
  );
  await assert.rejects(
    db.query(
      `insert into public.activities (cycle_id, category, title, challenge_slot, is_demo)
       values ($1, 'datacamp_challenge', 'Raw Slot 3', 3, false)`,
      [dc1.cycle_id],
    ),
    /check|constraint/i,
  );
  await assert.rejects(
    db.query(
      `insert into public.activities (cycle_id, category, title, challenge_slot, is_demo)
       values ($1, 'datacamp_challenge', 'Duplicate Slot 1', 1, false)`,
      [dc1.cycle_id],
    ),
    /unique|duplicate/i,
  );

  // Idempotent weekly generator preserves activity_id and existing award history across rename/due_date/skip edits.
  const robSession2 = await callRpc(db, ops, 'create_session_v2', {
    p_title: 'Robotics Week 2',
    p_session_date: today,
    p_is_demo: false,
    p_track_slug: 'robotics',
    p_session_kind: 'weekly',
  });
  await callRpc(db, ops, 'set_assignment', { p_session_id: robSession2.id, p_staff_id: inst, p_assigned: true });

  const gen1 = await callRpc(db, ops, 'generate_weekly_assignments', {
    p_cycle_id: null,
    p_track_slug: 'robotics',
    p_weeks: [
      { week_number: 1, title: 'Robotics W1: CAD', due_date: shiftIsoDate(today, 3), skipped: false, session_ids: [robSession.id] },
      { week_number: 2, title: 'Robotics W2: Sensors', due_date: shiftIsoDate(today, 10), skipped: false, session_ids: [robSession2.id] },
    ],
  });
  assert.deepEqual([gen1.created, gen1.updated], [2, 0]);

  const actsBefore = (await callRpc(db, ops, 'list_activities', { p_cycle_id: null, p_include_demo: false })).activities;
  const w1Before = actsBefore.find(a => a.category === 'weekly_assignment' && a.track_slug === 'robotics' && a.week_number === 1);
  const w2Before = actsBefore.find(a => a.category === 'weekly_assignment' && a.track_slug === 'robotics' && a.week_number === 2);
  assert.ok(w1Before && w2Before);

  await callRpc(db, inst, 'award_activity', {
    p_request_id: rid(), p_session_id: robSession.id, p_student_id: karimT.id, p_activity_id: w1Before.id,
  });

  const gen2 = await callRpc(db, ops, 'generate_weekly_assignments', {
    p_cycle_id: null,
    p_track_slug: 'robotics',
    p_weeks: [
      { week_number: 1, title: 'Robotics W1: CAD Updated', due_date: shiftIsoDate(today, 5), skipped: false, session_ids: [robSession.id, robSession2.id] },
      { week_number: 2, title: 'Robotics W2: Holiday Skip', due_date: shiftIsoDate(today, 12), skipped: true, session_ids: [robSession2.id] },
    ],
  });
  assert.deepEqual([gen2.created, gen2.updated], [0, 2]);

  const actsAfter = (await callRpc(db, ops, 'list_activities', { p_cycle_id: null, p_include_demo: false })).activities;
  const w1After = actsAfter.find(a => a.category === 'weekly_assignment' && a.track_slug === 'robotics' && a.week_number === 1);
  const w2After = actsAfter.find(a => a.category === 'weekly_assignment' && a.track_slug === 'robotics' && a.week_number === 2);
  assert.equal(w1After.id, w1Before.id);
  assert.equal(w2After.id, w2Before.id);
  assert.equal(w1After.title, 'Robotics W1: CAD Updated');
  assert.equal(w1After.due_date, shiftIsoDate(today, 5));
  assert.equal(w1After.awards_count, 1);
  assert.equal(w2After.skipped, true);

  // Skipped Week 2 is hidden from student_card and rejected if called directly; Karim Tarek still cannot re-earn renamed W1.
  const card2 = await callRpc(db, inst, 'student_card', { p_session_id: robSession2.id, p_student_id: karimT.id });
  assert.ok(!card2.activities.some(a => a.id === w2After.id));
  const w1InS2 = card2.activities.find(a => a.id === w1After.id);
  assert.match(w1InS2.blocked_reason, /Already credited/);
  await rejects(
    callRpc(db, inst, 'award_activity', { p_request_id: rid(), p_session_id: robSession2.id, p_student_id: karimT.id, p_activity_id: w2After.id }),
    /inactive or marked skipped/,
  );
  await rejects(
    callRpc(db, inst, 'award_activity', { p_request_id: rid(), p_session_id: robSession2.id, p_student_id: karimT.id, p_activity_id: w1After.id }),
    /Already credited/,
  );
});

test('loyalty card 5: physical card 00412 opening balance 4, re-import, 6 of 6, concurrent collect_reward & card #2', async () => {
  const inst = await addUser(db, { email: 'inst-lc5@test', name: 'Dina', role: 'instructor' });
  const today = todayCairo();

  const importRes = await callRpc(db, ops, 'import_roster', {
    p_rows: [{ student_code: '00412', full_name: 'Mariam', card_issued_on: '2026-10-15' }],
    p_file_name: 'physical-cards.csv',
  });
  assert.equal(importRes.new, 1);

  const mariam = (await callRpc(db, ops, 'list_students_v2', { p_query: '00412', p_include_inactive: false, p_include_demo: false }))[0];
  assert.equal(mariam.student_code, '00412');
  assert.equal(mariam.card_issued_on, '2026-10-15');

  const opening = await callRpc(db, ops, 'record_opening_balance_v2', {
    p_request_id: rid(),
    p_student_id: mariam.id,
    p_stamps: 4,
    p_verified_on: '2026-12-01',
    p_note: 'Physical card #00412 checked',
    p_card_issued_on: '2026-10-15',
  });
  assert.equal(opening.after, 4);

  // CSV re-import preserves leading zero '00412', distinct card_issued_on date, and opening balance 4.
  const preview = await callRpc(db, ops, 'preview_roster', {
    p_rows: [{ student_code: '00412', full_name: 'Mariam Hany' }],
  });
  assert.equal(preview[0].student_code, '00412');
  assert.equal(preview[0].existing_total, 4);
  assert.equal(preview[0].has_opening_balance, true);

  const reimport = await callRpc(db, ops, 'import_roster', {
    p_rows: [{ student_code: '00412', full_name: 'Mariam Hany' }],
    p_file_name: 'physical-cards-v2.csv',
  });
  assert.equal(reimport.updated, 1);

  const histAfterReimport = await callRpc(db, ops, 'student_history', { p_student_id: mariam.id });
  assert.equal(histAfterReimport.student.student_code, '00412');
  assert.equal(histAfterReimport.student.card_issued_on, '2026-10-15');
  assert.equal(histAfterReimport.total, 4);

  // Earn 1 stamp in 2 separate eligible sessions -> 6 of 6, reward_ready: true.
  const ev1 = await callRpc(db, ops, 'create_special_event', {
    p_cycle_id: null, p_title: 'Event 1 for 00412', p_session_date: today,
    p_description: null, p_instructor_ids: pgArray([inst]), p_is_demo: false,
  });
  const ev2 = await callRpc(db, ops, 'create_special_event', {
    p_cycle_id: null, p_title: 'Event 2 for 00412', p_session_date: today,
    p_description: null, p_instructor_ids: pgArray([inst]), p_is_demo: false,
  });
  const ev3 = await callRpc(db, ops, 'create_special_event', {
    p_cycle_id: null, p_title: 'Event 3 for 00412', p_session_date: today,
    p_description: null, p_instructor_ids: pgArray([inst]), p_is_demo: false,
  });

  const a5 = await callRpc(db, inst, 'award_activity', {
    p_request_id: rid(), p_session_id: ev1.session.id, p_student_id: mariam.id, p_activity_id: ev1.activity.id,
  });
  assert.equal(a5.after, 5);

  const a6 = await callRpc(db, inst, 'award_activity', {
    p_request_id: rid(), p_session_id: ev2.session.id, p_student_id: mariam.id, p_activity_id: ev2.activity.id,
  });
  assert.equal(a6.after, 6);

  const fullCard = await callRpc(db, inst, 'student_card', { p_session_id: ev3.session.id, p_student_id: mariam.id });
  assert.equal(fullCard.total, 6);
  assert.equal(fullCard.card.stamps_count, 6);
  assert.equal(fullCard.card.card_size, 6);
  assert.equal(fullCard.card.reward_ready, true);
  assert.equal(fullCard.card.reward_collected, false);

  // 7th stamp is rejected.
  await rejects(
    callRpc(db, inst, 'award_activity', {
      p_request_id: rid(), p_session_id: ev3.session.id, p_student_id: mariam.id, p_activity_id: ev3.activity.id,
    }),
    /Reward ready: card has 6 of 6/,
  );

  // Concurrent collect_reward calls produce exactly one reward_collections row.
  const collectResults = await Promise.allSettled([
    callRpc(db, ops, 'collect_reward', {
      p_request_id: rid(), p_student_id: mariam.id, p_card_id: fullCard.card.id, p_reward_description: 'GDG Hoodie',
    }),
    callRpc(db, ops, 'collect_reward', {
      p_request_id: rid(), p_student_id: mariam.id, p_card_id: fullCard.card.id, p_reward_description: 'GDG Hoodie (2nd tap)',
    }),
  ]);
  const cOk = collectResults.filter(r => r.status === 'fulfilled');
  const cErr = collectResults.filter(r => r.status === 'rejected');
  assert.equal(cOk.length, 1);
  assert.equal(cErr.length, 1);
  assert.match(cErr[0].reason.message, /Reward already collected for this card/);
  assert.equal(cOk[0].value.stamps_at_collection, 6);

  const rcRows = await db.query(`select count(*)::int as n from public.reward_collections where card_id = $1`, [fullCard.card.id]);
  assert.equal(rcRows.rows[0].n, 1);

  const collectedCard = await callRpc(db, inst, 'student_card', { p_session_id: ev3.session.id, p_student_id: mariam.id });
  assert.equal(collectedCard.card.status, 'reward_collected');
  assert.equal(collectedCard.card.reward_collected, true);
  assert.equal(collectedCard.card.reward_ready, false);

  await rejects(
    callRpc(db, inst, 'award_activity', {
      p_request_id: rid(), p_session_id: ev3.session.id, p_student_id: mariam.id, p_activity_id: ev3.activity.id,
    }),
    /Reward already collected for this card/,
  );

  // issue_new_card opens Card #2 at 0 of 6 and archives Card #1.
  const card2 = await callRpc(db, ops, 'issue_new_card', { p_student_id: mariam.id, p_issued_on: today });
  assert.equal(card2.card_number, 2);
  assert.equal(card2.status, 'active');
  assert.equal(card2.stamps_count, 0);
  assert.equal(card2.card_size, 6);
  assert.equal(card2.reward_ready, false);

  const histCard2 = await callRpc(db, ops, 'student_history', { p_student_id: mariam.id });
  assert.equal(histCard2.total, 0);
  assert.equal(histCard2.lifetime_total, 6);
  assert.equal(histCard2.past_cards.length, 1);
  assert.equal(histCard2.past_cards[0].card_number, 1);
  assert.equal(histCard2.past_cards[0].status, 'archived');
  assert.equal(histCard2.past_cards[0].collection.reward_description, 'GDG Hoodie');

  const card2Earn = await callRpc(db, inst, 'award_activity', {
    p_request_id: rid(), p_session_id: ev3.session.id, p_student_id: mariam.id, p_activity_id: ev3.activity.id,
  });
  assert.deepEqual([card2Earn.before, card2Earn.after], [0, 1]);
});

test('loyalty card 6: immutable activity history, correct_award, late entries, permissions & scan_migration_flags', async () => {
  const inst = await addUser(db, { email: 'inst-lc6@test', name: 'Rana', role: 'instructor' });
  const unassignedInst = await addUser(db, { email: 'inst-lc6b@test', name: 'Basem', role: 'instructor' });
  const today = todayCairo();
  const earlierDate = shiftIsoDate(today, -10);

  await callRpc(db, ops, 'import_roster', {
    p_rows: [{ student_code: '00504', full_name: 'Tamer Fouad' }],
    p_file_name: 'lc6.csv',
  });
  const sToday = await callRpc(db, ops, 'create_session_v2', {
    p_title: 'Today Open Session', p_session_date: today, p_is_demo: false, p_track_slug: 'full-stack', p_session_kind: 'weekly',
  });
  const sEarlier = await callRpc(db, ops, 'create_session_v2', {
    p_title: 'Earlier Open Session', p_session_date: earlierDate, p_is_demo: false, p_track_slug: 'full-stack', p_session_kind: 'weekly',
  });
  await callRpc(db, ops, 'set_assignment', { p_session_id: sToday.id, p_staff_id: inst, p_assigned: true });
  await callRpc(db, ops, 'set_assignment', { p_session_id: sEarlier.id, p_staff_id: inst, p_assigned: true });

  const actA = await callRpc(db, ops, 'save_activity', {
    p_activity_id: null, p_cycle_id: null, p_category: 'weekly_assignment', p_title: 'FS Lab Alpha',
    p_description: 'Alpha', p_track_slug: 'full-stack', p_week_number: 10, p_due_date: today,
    p_window_starts_on: null, p_window_ends_on: null, p_challenge_slot: null,
    p_skipped: false, p_active: true, p_is_demo: false, p_session_ids: pgArray([sEarlier.id, sToday.id]),
  });
  const actB = await callRpc(db, ops, 'save_activity', {
    p_activity_id: null, p_cycle_id: null, p_category: 'weekly_assignment', p_title: 'FS Lab Beta',
    p_description: 'Beta', p_track_slug: 'full-stack', p_week_number: 11, p_due_date: today,
    p_window_starts_on: null, p_window_ends_on: null, p_challenge_slot: null,
    p_skipped: false, p_active: true, p_is_demo: false, p_session_ids: pgArray([sEarlier.id, sToday.id]),
  });

  const tamer = await find('00504', inst, sEarlier.id);

  // Late entry in earlier open session -> is_late_entry: true; session cap enforced on earning session_id.
  const lateAward = await callRpc(db, inst, 'award_activity', {
    p_request_id: rid(), p_session_id: sEarlier.id, p_student_id: tamer.id, p_activity_id: actA.id,
  });
  assert.equal(lateAward.is_late_entry, true);
  assert.equal(lateAward.after, 1);

  await rejects(
    callRpc(db, inst, 'award_activity', {
      p_request_id: rid(), p_session_id: sEarlier.id, p_student_id: tamer.id, p_activity_id: actB.id,
    }),
    /Already earned this session/,
  );

  // Earning in today's different open session succeeds with is_late_entry: false.
  const todayAward = await callRpc(db, inst, 'award_activity', {
    p_request_id: rid(), p_session_id: sToday.id, p_student_id: tamer.id, p_activity_id: actB.id,
  });
  assert.equal(todayAward.is_late_entry, false);
  assert.equal(todayAward.after, 2);

  // Renaming already-credited actA AND republishing policy wording NEVER reopens eligibility for actA.
  await callRpc(db, ops, 'save_activity', {
    p_activity_id: actA.id, p_cycle_id: null, p_category: 'weekly_assignment', p_title: 'FS Lab Alpha Renamed',
    p_description: 'Renamed', p_track_slug: 'full-stack', p_week_number: 10, p_due_date: shiftIsoDate(today, 2),
    p_window_starts_on: null, p_window_ends_on: null, p_challenge_slot: null,
    p_skipped: false, p_active: true, p_is_demo: false, p_session_ids: pgArray([sEarlier.id, sToday.id]),
  });
  await callRpc(db, ops, 'publish_policy', { p_policy: {
    title: 'GDG AASTMT Cairo · Republished Wording', card_wording: 'Republished wording',
    earns_answer: 'Activity earns 1', limit_answer: '1 per session',
    full_card_answer: '6 = reward', duplicate_answer: 'Stable ID',
    card_size: 6, full_card_blocks: true, session_cap: 1,
    approved_by: 'Lead', approved_on: today,
    award_types: [
      { label: 'Special event entry', stamps: 1, duplicate_rule: 'once_per_session' },
      { label: 'Weekly assignment', stamps: 1, duplicate_rule: 'once_per_session' },
      { label: 'DataCamp challenge', stamps: 1, duplicate_rule: 'once_per_period' },
    ],
  } });

  const sExtra = await callRpc(db, ops, 'create_session_v2', {
    p_title: 'Extra Open Session', p_session_date: today, p_is_demo: false, p_track_slug: 'full-stack', p_session_kind: 'weekly',
  });
  await callRpc(db, ops, 'set_assignment', { p_session_id: sExtra.id, p_staff_id: inst, p_assigned: true });
  await callRpc(db, ops, 'save_activity', {
    p_activity_id: actA.id, p_cycle_id: null, p_category: 'weekly_assignment', p_title: 'FS Lab Alpha Renamed',
    p_description: 'Renamed', p_track_slug: 'full-stack', p_week_number: 10, p_due_date: shiftIsoDate(today, 2),
    p_window_starts_on: null, p_window_ends_on: null, p_challenge_slot: null,
    p_skipped: false, p_active: true, p_is_demo: false, p_session_ids: pgArray([sEarlier.id, sToday.id, sExtra.id]),
  });
  await rejects(
    callRpc(db, inst, 'award_activity', {
      p_request_id: rid(), p_session_id: sExtra.id, p_student_id: tamer.id, p_activity_id: actA.id,
    }),
    /Already credited/,
  );

  // correct_award replaces actB with actC in sToday, preserving original + correction + replacement and net total = 2.
  const actC = await callRpc(db, ops, 'save_activity', {
    p_activity_id: null, p_cycle_id: null, p_category: 'weekly_assignment', p_title: 'FS Lab Gamma',
    p_description: 'Gamma', p_track_slug: 'full-stack', p_week_number: 12, p_due_date: today,
    p_window_starts_on: null, p_window_ends_on: null, p_challenge_slot: null,
    p_skipped: false, p_active: true, p_is_demo: false, p_session_ids: pgArray([sToday.id]),
  });
  const corrReqId = rid();
  const corrected = await callRpc(db, inst, 'correct_award', {
    p_request_id: corrReqId, p_entry_id: todayAward.entry_id, p_new_activity_id: actC.id, p_reason: 'Wrong week selected',
  });
  assert.equal(corrected.replaces_entry_id, todayAward.entry_id);
  assert.equal(corrected.activity_id, actC.id);
  assert.equal(corrected.after, 2);
  assert.equal(corrected.replayed, false);

  // Idempotent replay of correct_award returns replayed: true without adding rows.
  const corrReplay = await callRpc(db, inst, 'correct_award', {
    p_request_id: corrReqId, p_entry_id: todayAward.entry_id, p_new_activity_id: actC.id, p_reason: 'Wrong week selected',
  });
  assert.equal(corrReplay.replayed, true);
  assert.equal(corrReplay.entry_id, corrected.entry_id);

  const histAfterCorr = await callRpc(db, ops, 'student_history', { p_student_id: tamer.id });
  assert.equal(histAfterCorr.total, 2);
  assert.equal(histAfterCorr.entries.filter(e => e.kind === 'award').length, 3);
  assert.equal(histAfterCorr.entries.filter(e => e.kind === 'correction').length, 1);
  assert.ok(histAfterCorr.entries.some(e => e.entry_id === todayAward.entry_id && e.corrected === true));
  assert.ok(histAfterCorr.entries.some(e => e.kind === 'correction' && e.corrects_id === todayAward.entry_id && e.stamps === -1));
  assert.ok(histAfterCorr.entries.some(e => e.entry_id === corrected.entry_id && e.replaces_entry_id === todayAward.entry_id));

  // Permissions: instructor cannot call Ops RPCs or act in unassigned sessions.
  await rejects(callRpc(db, inst, 'collect_reward', { p_request_id: rid(), p_student_id: tamer.id, p_card_id: null, p_reward_description: 'Mug' }), /Only operations/);
  await rejects(callRpc(db, inst, 'issue_new_card', { p_student_id: tamer.id, p_issued_on: today }), /Only operations/);
  await rejects(callRpc(db, inst, 'generate_weekly_assignments', { p_cycle_id: null, p_track_slug: 'full-stack', p_weeks: [{ week_number: 15, title: 'X' }] }), /Only operations/);
  await rejects(callRpc(db, inst, 'create_special_event', { p_cycle_id: null, p_title: 'X', p_session_date: today }), /Only operations/);
  await rejects(callRpc(db, inst, 'save_datacamp_challenge', {
    p_cycle_id: null, p_challenge_slot: 1, p_title: 'X', p_description: null, p_window_starts_on: null, p_window_ends_on: null, p_session_ids: null,
  }), /Only operations/);
  await rejects(callRpc(db, inst, 'list_review_flags', { p_include_resolved: false }), /Only operations/);
  await rejects(callRpc(db, inst, 'resolve_review_flag', { p_flag_id: rid(), p_note: 'ok' }), /Only operations/);

  await rejects(
    callRpc(db, unassignedInst, 'award_activity', { p_request_id: rid(), p_session_id: sToday.id, p_student_id: tamer.id, p_activity_id: actC.id }),
    /not assigned/,
  );
  await rejects(
    callRpc(db, unassignedInst, 'correct_award', { p_request_id: rid(), p_entry_id: corrected.entry_id, p_new_activity_id: actB.id, p_reason: 'Nope' }),
    /not assigned/,
  );

  // Pre-migration app_private.scan_migration_flags() test on a synthetic fresh DB upgrading from pre-loyalty-card schema.
  const preDb = new PGlite();
  await preDb.waitReady;
  await preDb.exec(await readFile(path.join(rootDir, 'dev', 'auth-stub.sql'), 'utf8'));
  const migDir = path.join(rootDir, 'supabase', 'migrations');
  const migFiles = (await readdir(migDir)).filter(f => f.endsWith('.sql')).sort();
  const preMigFiles = migFiles.filter(f => f !== '20261203210000_loyalty_card_rules.sql');
  for (const f of preMigFiles) {
    await preDb.exec(await readFile(path.join(migDir, f), 'utf8'));
  }

  const preOps = await addUser(preDb, { email: 'pre-ops@test', name: 'PreOps', role: 'operations' });
  const preInst = await addUser(preDb, { email: 'pre-inst@test', name: 'PreInst', role: 'instructor' });
  const preDemo = (await callRpc(preDb, preOps, 'load_demo_data')).session_id;
  await callRpc(preDb, preOps, 'set_assignment', { p_session_id: preDemo, p_staff_id: preInst, p_assigned: true });
  const prePolicy = await callRpc(preDb, preOps, 'get_policy');

  await callRpc(preDb, preOps, 'import_roster', {
    p_rows: [
      { student_code: '00701', full_name: 'Above Six Legacy' },
      { student_code: '00702', full_name: 'Exact Six Legacy' },
    ],
    p_file_name: 'pre.csv',
  });
  const preStuAbove = (await callRpc(preDb, preOps, 'list_students', { p_query: '00701', p_include_inactive: false }))[0];
  const preStuSix = (await callRpc(preDb, preOps, 'list_students', { p_query: '00702', p_include_inactive: false }))[0];
  await callRpc(preDb, preOps, 'record_opening_balance', {
    p_request_id: rid(), p_student_id: preStuAbove.id, p_stamps: 8, p_verified_on: '2026-11-01', p_note: 'Legacy >6 card',
  });
  await callRpc(preDb, preOps, 'record_opening_balance', {
    p_request_id: rid(), p_student_id: preStuSix.id, p_stamps: 6, p_verified_on: '2026-11-01', p_note: 'Legacy 6 card',
  });

  // Under pre-migration demo policy (session_cap = 2), award 2 stamps in the same demo session.
  const preDemoStu = (await callRpc(preDb, preOps, 'search_students', { p_session_id: preDemo, p_query: 'DEMO-0001' }))[0];
  await callRpc(preDb, preInst, 'award_stamp', {
    p_request_id: rid(), p_session_id: preDemo, p_student_id: preDemoStu.id, p_award_type_id: prePolicy.award_types[0].id,
  });
  await callRpc(preDb, preInst, 'award_stamp', {
    p_request_id: rid(), p_session_id: preDemo, p_student_id: preDemoStu.id, p_award_type_id: prePolicy.award_types[1].id,
  });

  // Apply 20261203210000_loyalty_card_rules.sql (which executes app_private.scan_migration_flags()).
  await preDb.exec(await readFile(path.join(migDir, '20261203210000_loyalty_card_rules.sql'), 'utf8'));

  // Re-running scan_migration_flags() must be idempotent for open flags.
  await preDb.exec('select app_private.scan_migration_flags();');

  const flags = await callRpc(preDb, preOps, 'list_review_flags', { p_include_resolved: false });
  assert.ok(flags.some(f => f.student_id === preStuAbove.id && f.flag_type === 'balance_above_six' && f.details.total === 8));
  assert.ok(flags.some(f => f.student_id === preStuSix.id && f.flag_type === 'full_card_unknown_collection' && f.details.total === 6));
  assert.ok(flags.some(f => f.student_id === preDemoStu.id && f.flag_type === 'multiple_session_awards' && f.session_id === preDemo && f.details.active_award_count === 2));

  const targetFlag = flags.find(f => f.student_id === preStuAbove.id && f.flag_type === 'balance_above_six');
  await rejects(callRpc(preDb, preOps, 'resolve_review_flag', { p_flag_id: targetFlag.id, p_note: '  ' }), /resolution note/);
  const resolved = await callRpc(preDb, preOps, 'resolve_review_flag', { p_flag_id: targetFlag.id, p_note: 'Verified legacy balance' });
  assert.ok(resolved.resolved_at);

  const openAfter = await callRpc(preDb, preOps, 'list_review_flags', { p_include_resolved: false });
  assert.ok(!openAfter.some(f => f.id === targetFlag.id));
  const allAfter = await callRpc(preDb, preOps, 'list_review_flags', { p_include_resolved: true });
  const resolvedView = allAfter.find(f => f.id === targetFlag.id);
  assert.equal(resolvedView.resolved_by_name, 'PreOps');
  assert.equal(resolvedView.resolution_note, 'Verified legacy balance');

  await preDb.close();
});
