import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startDevServer, DEV_PASSWORD } from '../dev/server.mjs';
import { buildHubSignInUrl, createClient } from '../public/js/api.js';
import { createPendingStore, submitWrite } from '../public/js/recovery.js';
import { formatAwardSummary } from '../public/js/state.js';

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
  assert.equal(policy.status, 'demo');
  assert.equal(policy.live_awards_enabled, false);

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
  assert.equal(formatAwardSummary(award1.result), 'Mariam · 4 → 5 stamps.');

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

  // Connection drops immediately after server saves the second award -> automatic recovery, no duplicate.
  await setNetworkMode('drop-after-save');
  const award2Id = randomUUID();
  const award2Op = {
    requestId: award2Id,
    fn: 'award_stamp',
    args: {
      p_request_id: award2Id,
      p_session_id: demoSession.id,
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
      { student_code: '00412', full_name: 'Nourhan Ali' },
      { student_code: '00412', full_name: 'Duplicate Row' },
    ],
  });
  assert.deepEqual(dupPreview.map(r => r.status), ['duplicate', 'duplicate']);

  const cleanRows = [{ student_code: '00412', full_name: 'Nourhan Ali' }];
  const imported = await opsClient.rpc('import_roster', { p_rows: cleanRows, p_file_name: 'roster.csv' });
  assert.equal(imported.new, 1);

  const student = (await opsClient.rpc('list_students', { p_query: '00412', p_include_inactive: false }))[0];
  assert.equal(student.student_code, '00412');

  const openingId = randomUUID();
  await opsClient.rpc('record_opening_balance', {
    p_request_id: openingId,
    p_student_id: student.id,
    p_stamps: 3,
    p_verified_on: '2026-12-01',
    p_note: 'Physical card check',
  });

  const reimport = await opsClient.rpc('import_roster', {
    p_rows: [{ student_code: '00412', full_name: 'Nourhan Ali Hassan' }],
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
