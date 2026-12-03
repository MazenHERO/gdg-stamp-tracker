import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPendingStore, submitWrite, checkPending } from '../public/js/recovery.js';
import { ApiError } from '../public/js/api.js';

const memoryStorage = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: k => m.delete(k) }; };

// Fake server with idempotent writes keyed by request id.
function fakeServer() {
  const saved = new Map();
  let mode = 'ok';
  return {
    saved,
    setMode(m) { mode = m; },
    async rpc(fn, args) {
      if (mode === 'offline') throw new ApiError('offline', { network: true });
      if (fn === 'request_status') return saved.get(args.p_request_id) ?? null;
      if (mode === 'reject') throw new ApiError('Already earned this session', { status: 400, hint: 'not_eligible' });
      const existing = saved.get(args.p_request_id);
      const result = existing ? { ...existing, replayed: true } : { after: saved.size + 5, replayed: false };
      saved.set(args.p_request_id, result);
      if (mode === 'drop-after-save') { mode = 'ok'; throw new ApiError('lost reply', { network: true }); }
      return result;
    },
  };
}

const op = () => ({ requestId: crypto.randomUUID(), fn: 'award_stamp', args: { p_request_id: 'x' }, createdAt: Date.now() });
const withId = o => ({ ...o, args: { p_request_id: o.requestId } });

test('a reply lost after the server saved is recovered by a status check, not a second award', async () => {
  const server = fakeServer();
  const pending = createPendingStore(memoryStorage());
  server.setMode('drop-after-save');
  const outcome = await submitWrite(server, pending, withId(op()));
  assert.equal(outcome.status, 'saved');
  assert.equal(outcome.recovered, true);
  assert.equal(server.saved.size, 1);
  assert.equal(pending.list().length, 0);
});

test('when the device is offline the write stays pending and is not lost', async () => {
  const server = fakeServer();
  const storage = memoryStorage();
  const pending = createPendingStore(storage);
  server.setMode('offline');
  const write = withId(op());
  const outcome = await submitWrite(server, pending, write);
  assert.equal(outcome.status, 'unknown');
  // Survives a page reload (new store on the same storage).
  const reloaded = createPendingStore(storage);
  assert.equal(reloaded.get(write.requestId).requestId, write.requestId);
  server.setMode('ok');
  assert.equal((await checkPending(server, reloaded, write)).status, 'not_saved');
  const retried = await submitWrite(server, reloaded, write);
  assert.equal(retried.status, 'saved');
  // Retrying the same request id again only replays.
  const again = await submitWrite(server, reloaded, write);
  assert.equal(again.result.replayed, true);
  assert.equal(server.saved.size, 1);
});

test('a refusal from the server is final and clears the pending write', async () => {
  const server = fakeServer();
  const pending = createPendingStore(memoryStorage());
  server.setMode('reject');
  const outcome = await submitWrite(server, pending, withId(op()));
  assert.equal(outcome.status, 'rejected');
  assert.match(outcome.error.message, /Already earned/);
  assert.equal(pending.list().length, 0);
});
