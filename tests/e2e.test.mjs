import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startDevServer, DEV_PASSWORD } from '../dev/server.mjs';
import { buildHubSignInUrl, createClient } from '../public/js/api.js';
import { createPendingStore, submitWrite } from '../public/js/recovery.js';
import { formatAwardSummary, todayCairo } from '../public/js/state.js';

const pgArray = ids => `{${ids.join(',')}}`;

const DEV_KEY = 'dev-publishable-key';
const memoryStorage = () => {
  const m = new Map();
  return {
    getItem: k => m.get(k) ?? null,
    setItem: (k, v) => m.set(k, v),
    removeItem: k => m.delete(k),
  };
};

let serverHandle;
let baseUrl;

before(async () => {
  serverHandle = await startDevServer({ port: 0, quiet: true });
  baseUrl = serverHandle.address;
});

after(async () => {
  await serverHandle?.close();
});

async function setNetworkMode(mode) {
  const res = await fetch(`${baseUrl}/__dev/network`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  assert.equal(res.status, 200);
}

test('HTTP role enforcement rejects unauthenticated and non-staff callers and blocks instructor ops RPCs', async () => {
  const anonClient = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  await assert.rejects(anonClient.rpc('whoami'), err => err.auth && err.status === 401);

  const nostaffClient = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  await nostaffClient.signIn('nostaff@gdg.test', DEV_PASSWORD);
  await assert.rejects(nostaffClient.rpc('whoami'), err => err.status === 403 && /not set up/.test(err.message));

  const instructorClient = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  await instructorClient.signIn('instructor@gdg.test', DEV_PASSWORD);
  await assert.rejects(instructorClient.rpc('export_totals'), err => err.status === 403 && /Only operations/.test(err.message));
});

test('multi-device release scenario over HTTP: opening balance 4, award, duplicate from 2nd device, drop-after-save, undo, reconciled history', async () => {
  const opsClient = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  const instructorClient = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  const opsPending = createPendingStore(memoryStorage());
  const instructorPending = createPendingStore(memoryStorage());

  await opsClient.signIn('ops@gdg.test', DEV_PASSWORD);
  await instructorClient.signIn('instructor@gdg.test', DEV_PASSWORD);

  const sessions = await instructorClient.rpc('my_sessions');
  assert.ok(sessions.length >= 1);
  const demoSession = sessions.find(s => s.is_demo);
  assert.ok(demoSession);

  const policy = await instructorClient.rpc('get_policy');
  assert.equal(policy.status, 'approved');
  assert.equal(policy.live_awards_enabled, true);
  assert.equal(policy.card_size, 6);
  assert.equal(policy.session_cap, 1);

  const matches = await instructorClient.rpc('search_students', { p_session_id: demoSession.id, p_query: 'DEMO-0001' });
  assert.equal(matches.length, 1);
  const mariam = matches[0];

  // Operations records verified opening balance of 4 on physical card.
  const openingId = randomUUID();
  const openingRes = await submitWrite(opsClient, opsPending, {
    requestId: openingId,
    fn: 'record_opening_balance',
    args: {
      p_request_id: openingId,
      p_student_id: mariam.id,
      p_stamps: 4,
      p_verified_on: '2026-12-01',
      p_note: 'Verified physical card #01',
    },
    summary: 'Opening balance 4',
    createdAt: Date.now(),
  });
  assert.equal(openingRes.status, 'saved');
  assert.equal(openingRes.result.after, 4);

  // Both devices see Mariam starting at 4 stamps.
  const cardBefore = await instructorClient.rpc('student_card', { p_session_id: demoSession.id, p_student_id: mariam.id });
  const histBefore = await opsClient.rpc('student_history', { p_student_id: mariam.id });
  assert.equal(cardBefore.total, 4);
  assert.equal(histBefore.total, 4);

  const attended = cardBefore.awards[0];
  const task = cardBefore.awards[1];

  // Instructor awards eligible stamp (4 -> 5).
  const award1Id = randomUUID();
  const award1 = await submitWrite(instructorClient, instructorPending, {
    requestId: award1Id,
    fn: 'award_stamp',
    args: {
      p_request_id: award1Id,
      p_session_id: demoSession.id,
      p_student_id: mariam.id,
      p_award_type_id: attended.id,
    },
    summary: `${mariam.full_name} · ${attended.label}`,
    createdAt: Date.now(),
  });
  assert.equal(award1.status, 'saved');
  assert.equal(award1.result.before, 4);
  assert.equal(award1.result.after, 5);
  assert.equal(formatAwardSummary(award1.result), `Mariam · 4 → 5 stamps · ${attended.label}.`);

  // Second device (Operations) attempts the same award -> rejected as duplicate.
  const dupId = randomUUID();
  const dupAttempt = await submitWrite(opsClient, opsPending, {
    requestId: dupId,
    fn: 'award_stamp',
    args: {
      p_request_id: dupId,
      p_session_id: demoSession.id,
      p_student_id: mariam.id,
      p_award_type_id: attended.id,
    },
    summary: 'Duplicate attempt',
    createdAt: Date.now(),
  });
  assert.equal(dupAttempt.status, 'rejected');
  assert.match(dupAttempt.error.message, /Already earned this session/);

  // Connection drops immediately after server saves the second award (in a 2nd demo session) -> automatic recovery, no duplicate.
  const instWho = await instructorClient.rpc('whoami');
  const demoEvent = await opsClient.rpc('create_special_event', {
    p_cycle_id: null,
    p_title: 'Demo Special Event',
    p_session_date: todayCairo(),
    p_description: 'Demo special event for 2nd stamp',
    p_instructor_ids: pgArray([instWho.user_id]),
    p_is_demo: true,
  });
  await setNetworkMode('drop-after-save');
  const award2Id = randomUUID();
  const award2Op = {
    requestId: award2Id,
    fn: 'award_stamp',
    args: {
      p_request_id: award2Id,
      p_session_id: demoEvent.session.id,
      p_student_id: mariam.id,
      p_award_type_id: task.id,
    },
    summary: `${mariam.full_name} · ${task.label}`,
    createdAt: Date.now(),
  };
  const award2 = await submitWrite(instructorClient, instructorPending, award2Op);
  assert.equal(award2.status, 'saved');
  assert.equal(award2.recovered, true);
  assert.equal(award2.result.after, 6);
  assert.equal(instructorPending.list().length, 0);

  // Explicit replay of the same request ID must never add another stamp.
  const replay = await submitWrite(instructorClient, instructorPending, award2Op);
  assert.equal(replay.status, 'saved');
  assert.equal(replay.result.replayed, true);
  assert.equal(replay.result.after, 6);

  // Instructor undoes the second award -> 6 -> 5 with correction in history.
  const undoId = randomUUID();
  const undoRes = await submitWrite(instructorClient, instructorPending, {
    requestId: undoId,
    fn: 'undo_entry',
    args: { p_request_id: undoId, p_entry_id: award2.result.entry_id, p_reason: 'Accidental tap' },
    summary: 'Undo accidental tap',
    createdAt: Date.now(),
  });
  assert.equal(undoRes.status, 'saved');
  assert.equal(undoRes.result.before, 6);
  assert.equal(undoRes.result.after, 5);

  // Confirm final total matches transaction history on both devices.
  const cardAfter = await instructorClient.rpc('student_card', { p_session_id: demoSession.id, p_student_id: mariam.id });
  const histAfter = await opsClient.rpc('student_history', { p_student_id: mariam.id });
  assert.equal(cardAfter.total, 5);
  assert.equal(histAfter.total, 5);
  assert.deepEqual(histAfter.breakdown, { opening_balance: 4, awards: 2, corrections: -1 });
  assert.equal(histAfter.entries.reduce((sum, e) => sum + e.stamps, 0), 5);
});

test('CSV import over HTTP preserves leading zeros, flags duplicates, and keeps opening balances on re-import', async () => {
  const opsClient = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  await opsClient.signIn('ops@gdg.test', DEV_PASSWORD);

  const dupPreview = await opsClient.rpc('preview_roster', {
    p_rows: [
      { student_code: '00419', full_name: 'Nourhan Ali' },
      { student_code: '00419', full_name: 'Duplicate Row' },
    ],
  });
  assert.deepEqual(dupPreview.map(r => r.status), ['duplicate', 'duplicate']);

  const cleanRows = [{ student_code: '00419', full_name: 'Nourhan Ali' }];
  const imported = await opsClient.rpc('import_roster', { p_rows: cleanRows, p_file_name: 'roster.csv' });
  assert.equal(imported.new, 1);

  const student = (await opsClient.rpc('list_students', { p_query: '00419', p_include_inactive: false }))[0];
  assert.equal(student.student_code, '00419');

  const openingId = randomUUID();
  await opsClient.rpc('record_opening_balance', {
    p_request_id: openingId,
    p_student_id: student.id,
    p_stamps: 3,
    p_verified_on: '2026-12-01',
    p_note: 'Physical card check',
  });

  const reimport = await opsClient.rpc('import_roster', {
    p_rows: [{ student_code: '00419', full_name: 'Nourhan Ali Hassan' }],
    p_file_name: 'roster-v2.csv',
  });
  assert.equal(reimport.updated, 1);

  const hist = await opsClient.rpc('student_history', { p_student_id: student.id });
  assert.equal(hist.total, 3);
  assert.equal(hist.student.full_name, 'Nourhan Ali Hassan');
});

test('buildHubSignInUrl constructs Hub sign-in redirect and strips hash and auth tokens from returnTo', () => {
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const url = buildHubSignInUrl(
    'https://mazenhero.github.io/gdg-aastmt-hub/',
    `https://mazenhero.github.io/gdg-stamp-tracker/?session=${sessionId}&access_token=leak#access_token=secret&type=invite`,
  );
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname, 'https://mazenhero.github.io/gdg-aastmt-hub/');
  assert.equal(parsed.searchParams.get('signin'), '1');
  assert.equal(
    parsed.searchParams.get('returnTo'),
    `https://mazenhero.github.io/gdg-stamp-tracker/?session=${sessionId}`,
  );
  assert.equal(parsed.hash, '');
});

test('cross-tab signOut clears gdg-aastmt-hub:auth-session-v1 and legacy keys and notifies other tabs', async () => {
  const sharedStorage = memoryStorage();
  const tab1 = createClient({ url: baseUrl, key: DEV_KEY, storage: sharedStorage });
  await tab1.signIn('instructor@gdg.test', DEV_PASSWORD);

  assert.ok(sharedStorage.getItem('gdg-aastmt-hub:auth-session-v1'));
  sharedStorage.setItem('gdg-stamp-tracker:auth', '{"legacy":true}');
  sharedStorage.setItem('gdg-attendance-tracker:auth', '{"legacy":true}');

  const tab2 = createClient({ url: baseUrl, key: DEV_KEY, storage: sharedStorage });
  assert.ok(tab2.session?.access_token);

  const observed = [];
  tab2.onChange(next => observed.push(next));

  await tab1.signOut();
  // Allow BroadcastChannel message delivery across tabs in the event loop.
  await new Promise(resolve => setTimeout(resolve, 25));

  assert.equal(sharedStorage.getItem('gdg-aastmt-hub:auth-session-v1'), null);
  assert.equal(sharedStorage.getItem('gdg-stamp-tracker:auth'), null);
  assert.equal(sharedStorage.getItem('gdg-attendance-tracker:auth'), null);
  assert.equal(tab1.session, null);
  assert.equal(tab2.session, null);
  assert.deepEqual(observed, [null]);
  await assert.rejects(tab2.rpc('whoami'), err => err.auth && err.status === 401);
});

test('HTTP concurrent same-session cap: two instructors race Weekly Assignment vs DataCamp Challenge', async () => {
  const opsClient = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  const inst1Client = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  const inst2Client = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  await opsClient.signIn('ops@gdg.test', DEV_PASSWORD);
  await inst1Client.signIn('instructor@gdg.test', DEV_PASSWORD);
  await inst2Client.signIn('instructor2@gdg.test', DEV_PASSWORD);

  const who1 = await inst1Client.rpc('whoami');
  const who2 = await inst2Client.rpc('whoami');
  const today = todayCairo();

  const session = await opsClient.rpc('create_session_v2', {
    p_title: 'HTTP Concurrency Weekly',
    p_session_date: today,
    p_is_demo: false,
    p_track_slug: 'full-stack',
    p_session_kind: 'weekly',
  });
  await opsClient.rpc('set_assignment', { p_session_id: session.id, p_staff_id: who1.user_id, p_assigned: true });
  await opsClient.rpc('set_assignment', { p_session_id: session.id, p_staff_id: who2.user_id, p_assigned: true });

  await opsClient.rpc('generate_weekly_assignments', {
    p_cycle_id: null,
    p_track_slug: 'full-stack',
    p_weeks: [{ week_number: 1, title: 'FS Week 1 HTTP', due_date: today, skipped: false, session_ids: [session.id] }],
  });
  const dc1 = await opsClient.rpc('save_datacamp_challenge', {
    p_cycle_id: null,
    p_challenge_slot: 1,
    p_title: 'DataCamp Challenge 1',
    p_description: 'HTTP DC1',
    p_window_starts_on: today,
    p_window_ends_on: today,
    p_session_ids: pgArray([session.id]),
  });

  await opsClient.rpc('import_roster', {
    p_rows: [{ student_code: '00510', full_name: 'Sama Wael' }],
    p_file_name: 'http-conc.csv',
  });
  const sama = (await inst1Client.rpc('search_students', { p_session_id: session.id, p_query: '00510' }))[0];
  const card0 = await inst1Client.rpc('student_card', { p_session_id: session.id, p_student_id: sama.id });
  const weeklyAct = card0.activities.find(a => a.category === 'weekly_assignment');
  assert.ok(weeklyAct);

  const results = await Promise.allSettled([
    inst1Client.rpc('award_activity', {
      p_request_id: randomUUID(), p_session_id: session.id, p_student_id: sama.id, p_activity_id: weeklyAct.id,
    }),
    inst2Client.rpc('award_activity', {
      p_request_id: randomUUID(), p_session_id: session.id, p_student_id: sama.id, p_activity_id: dc1.id,
    }),
  ]);
  const ok = results.filter(r => r.status === 'fulfilled');
  const err = results.filter(r => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(err.length, 1);
  assert.equal(err[0].reason.status, 400);
  assert.match(err[0].reason.message, /Already earned this session/);
  assert.equal(ok[0].value.after, 1);

  const card1 = await inst1Client.rpc('student_card', { p_session_id: session.id, p_student_id: sama.id });
  const card2 = await inst2Client.rpc('student_card', { p_session_id: session.id, p_student_id: sama.id });
  assert.equal(card1.total, 1);
  assert.equal(card2.total, 1);
  assert.equal(card1.session_award.activity_id, ok[0].value.activity_id);
  assert.equal(card2.session_award.activity_id, ok[0].value.activity_id);
});

test('HTTP physical card 00412 Mariam: opening balance 4, 6 of 6, 7th rejected, concurrent collect_reward & Card #2', async () => {
  const opsClient = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  const instClient = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  await opsClient.signIn('ops@gdg.test', DEV_PASSWORD);
  await instClient.signIn('instructor@gdg.test', DEV_PASSWORD);
  const instWho = await instClient.rpc('whoami');
  const today = todayCairo();

  await opsClient.rpc('import_roster', {
    p_rows: [{ student_code: '00412', full_name: 'Mariam', card_issued_on: '2026-10-15' }],
    p_file_name: 'card-00412.csv',
  });
  const mariam = (await opsClient.rpc('list_students_v2', { p_query: '00412', p_include_inactive: false, p_include_demo: false }))[0];
  assert.equal(mariam.student_code, '00412');
  assert.equal(mariam.card_issued_on, '2026-10-15');

  await opsClient.rpc('record_opening_balance_v2', {
    p_request_id: randomUUID(),
    p_student_id: mariam.id,
    p_stamps: 4,
    p_verified_on: '2026-12-01',
    p_note: 'Physical card #00412',
    p_card_issued_on: '2026-10-15',
  });

  // Re-import CSV preserves '00412', distinct card_issued_on, and balance 4.
  await opsClient.rpc('import_roster', {
    p_rows: [{ student_code: '00412', full_name: 'Mariam Adel' }],
    p_file_name: 'card-00412-v2.csv',
  });
  const histAfterReimport = await opsClient.rpc('student_history', { p_student_id: mariam.id });
  assert.equal(histAfterReimport.student.student_code, '00412');
  assert.equal(histAfterReimport.student.card_issued_on, '2026-10-15');
  assert.equal(histAfterReimport.total, 4);

  const ev1 = await opsClient.rpc('create_special_event', {
    p_cycle_id: null, p_title: 'HTTP Event 1', p_session_date: today, p_description: null, p_instructor_ids: pgArray([instWho.user_id]), p_is_demo: false,
  });
  const ev2 = await opsClient.rpc('create_special_event', {
    p_cycle_id: null, p_title: 'HTTP Event 2', p_session_date: today, p_description: null, p_instructor_ids: pgArray([instWho.user_id]), p_is_demo: false,
  });
  const ev3 = await opsClient.rpc('create_special_event', {
    p_cycle_id: null, p_title: 'HTTP Event 3', p_session_date: today, p_description: null, p_instructor_ids: pgArray([instWho.user_id]), p_is_demo: false,
  });

  await instClient.rpc('award_activity', { p_request_id: randomUUID(), p_session_id: ev1.session.id, p_student_id: mariam.id, p_activity_id: ev1.activity.id });
  await instClient.rpc('award_activity', { p_request_id: randomUUID(), p_session_id: ev2.session.id, p_student_id: mariam.id, p_activity_id: ev2.activity.id });

  const fullCard = await instClient.rpc('student_card', { p_session_id: ev3.session.id, p_student_id: mariam.id });
  assert.equal(fullCard.total, 6);
  assert.equal(fullCard.card.reward_ready, true);

  await assert.rejects(
    instClient.rpc('award_activity', { p_request_id: randomUUID(), p_session_id: ev3.session.id, p_student_id: mariam.id, p_activity_id: ev3.activity.id }),
    err => err.status === 400 && /Reward ready: card has 6 of 6/.test(err.message),
  );

  const collectRes = await Promise.allSettled([
    opsClient.rpc('collect_reward', { p_request_id: randomUUID(), p_student_id: mariam.id, p_card_id: fullCard.card.id, p_reward_description: 'GDG T-Shirt' }),
    opsClient.rpc('collect_reward', { p_request_id: randomUUID(), p_student_id: mariam.id, p_card_id: fullCard.card.id, p_reward_description: 'GDG T-Shirt dup' }),
  ]);
  const cOk = collectRes.filter(r => r.status === 'fulfilled');
  const cErr = collectRes.filter(r => r.status === 'rejected');
  assert.equal(cOk.length, 1);
  assert.equal(cErr.length, 1);
  assert.match(cErr[0].reason.message, /Reward already collected for this card/);

  const card2 = await opsClient.rpc('issue_new_card', { p_student_id: mariam.id, p_issued_on: today });
  assert.equal(card2.card_number, 2);
  assert.equal(card2.stamps_count, 0);
  assert.equal(card2.card_size, 6);
});

test('HTTP correct_award with drop-after-save recovery and 403 instructor permission boundaries', async () => {
  const opsClient = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  const inst1Client = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  const inst2Client = createClient({ url: baseUrl, key: DEV_KEY, storage: memoryStorage() });
  const inst1Pending = createPendingStore(memoryStorage());
  await opsClient.signIn('ops@gdg.test', DEV_PASSWORD);
  await inst1Client.signIn('instructor@gdg.test', DEV_PASSWORD);
  await inst2Client.signIn('instructor2@gdg.test', DEV_PASSWORD);

  const who1 = await inst1Client.rpc('whoami');
  const today = todayCairo();

  const session = await opsClient.rpc('create_session_v2', {
    p_title: 'HTTP Correction Session', p_session_date: today, p_is_demo: false, p_track_slug: 'robotics', p_session_kind: 'weekly',
  });
  await opsClient.rpc('set_assignment', { p_session_id: session.id, p_staff_id: who1.user_id, p_assigned: true });

  const act1 = await opsClient.rpc('save_activity', {
    p_activity_id: null, p_cycle_id: null, p_category: 'weekly_assignment', p_title: 'Robotics HTTP 1',
    p_description: null, p_track_slug: 'robotics', p_week_number: 20, p_due_date: today,
    p_window_starts_on: null, p_window_ends_on: null, p_challenge_slot: null,
    p_skipped: false, p_active: true, p_is_demo: false, p_session_ids: pgArray([session.id]),
  });
  const act2 = await opsClient.rpc('save_activity', {
    p_activity_id: null, p_cycle_id: null, p_category: 'weekly_assignment', p_title: 'Robotics HTTP 2',
    p_description: null, p_track_slug: 'robotics', p_week_number: 21, p_due_date: today,
    p_window_starts_on: null, p_window_ends_on: null, p_challenge_slot: null,
    p_skipped: false, p_active: true, p_is_demo: false, p_session_ids: pgArray([session.id]),
  });

  await opsClient.rpc('import_roster', { p_rows: [{ student_code: '00511', full_name: 'Mostafa Ali' }], p_file_name: 'http-corr.csv' });
  const mostafa = (await inst1Client.rpc('search_students', { p_session_id: session.id, p_query: '00511' }))[0];

  const first = await inst1Client.rpc('award_activity', {
    p_request_id: randomUUID(), p_session_id: session.id, p_student_id: mostafa.id, p_activity_id: act1.id,
  });
  assert.equal(first.after, 1);

  // Drop-after-save during correct_award -> recovered cleanly with same net total and no duplicate.
  await setNetworkMode('drop-after-save');
  const corrId = randomUUID();
  const corrOp = {
    requestId: corrId,
    fn: 'correct_award',
    args: { p_request_id: corrId, p_entry_id: first.entry_id, p_new_activity_id: act2.id, p_reason: 'Wrong assignment tapped' },
    summary: 'Correct activity',
    createdAt: Date.now(),
  };
  const corrRes = await submitWrite(inst1Client, inst1Pending, corrOp);
  assert.equal(corrRes.status, 'saved');
  assert.equal(corrRes.recovered, true);
  assert.equal(corrRes.result.replaces_entry_id, first.entry_id);
  assert.equal(corrRes.result.activity_id, act2.id);
  assert.equal(corrRes.result.after, 1);

  const replay = await submitWrite(inst1Client, inst1Pending, corrOp);
  assert.equal(replay.status, 'saved');
  assert.equal(replay.result.replayed, true);

  const hist = await opsClient.rpc('student_history', { p_student_id: mostafa.id });
  assert.equal(hist.total, 1);

  // 403 permission boundaries for instructor calling Ops RPCs or unassigned session.
  await assert.rejects(
    inst1Client.rpc('collect_reward', { p_request_id: randomUUID(), p_student_id: mostafa.id, p_card_id: null, p_reward_description: 'X' }),
    err => err.status === 403 && /Only operations/.test(err.message),
  );
  await assert.rejects(
    inst1Client.rpc('issue_new_card', { p_student_id: mostafa.id, p_issued_on: today }),
    err => err.status === 403 && /Only operations/.test(err.message),
  );
  await assert.rejects(
    inst1Client.rpc('generate_weekly_assignments', { p_cycle_id: null, p_track_slug: 'robotics', p_weeks: [{ week_number: 22, title: 'X' }] }),
    err => err.status === 403 && /Only operations/.test(err.message),
  );
  await assert.rejects(
    inst1Client.rpc('create_special_event', { p_cycle_id: null, p_title: 'X', p_session_date: today }),
    err => err.status === 403 && /Only operations/.test(err.message),
  );
  await assert.rejects(
    inst1Client.rpc('save_datacamp_challenge', { p_cycle_id: null, p_challenge_slot: 1, p_title: 'X', p_description: null, p_window_starts_on: null, p_window_ends_on: null, p_session_ids: null }),
    err => err.status === 403 && /Only operations/.test(err.message),
  );
  await assert.rejects(
    inst2Client.rpc('award_activity', { p_request_id: randomUUID(), p_session_id: session.id, p_student_id: mostafa.id, p_activity_id: act1.id }),
    err => err.status === 403 && /not assigned/.test(err.message),
  );
});
