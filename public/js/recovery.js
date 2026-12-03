// Safe writes over an unreliable connection.
// 1. Every write gets a request id on the device and is saved locally *before* it is sent.
// 2. If the reply is lost, ask the server whether that request id was saved.
// 3. Only if the server confirms it was not saved, offer a retry with the SAME id.
// The server returns the original result for a repeated id, so a retry can never
// add the same award twice.

const PENDING_KEY = 'gdg-stamp-tracker:pending';

export function createPendingStore(storage = globalThis.localStorage, key = PENDING_KEY) {
  const read = () => { try { return JSON.parse(storage.getItem(key) || '[]'); } catch { return []; } };
  const write = list => { try { storage.setItem(key, JSON.stringify(list)); } catch { /* storage full or blocked */ } };
  return {
    list: read,
    get: requestId => read().find(op => op.requestId === requestId) || null,
    add(op) { write([...read().filter(o => o.requestId !== op.requestId), op]); },
    remove(requestId) { write(read().filter(o => o.requestId !== requestId)); },
  };
}

export function newRequestId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// op: { requestId, fn, args, summary, createdAt }
// Resolves to { status: 'saved' | 'rejected' | 'not_saved' | 'unknown', result?, error?, recovered? }
export async function submitWrite(api, pending, op) {
  pending.add(op);
  try {
    const result = await api.rpc(op.fn, op.args);
    pending.remove(op.requestId);
    return { status: 'saved', result, recovered: Boolean(result?.replayed) };
  } catch (error) {
    if (!error.network) {
      pending.remove(op.requestId);
      return { status: 'rejected', error };
    }
    return checkPending(api, pending, op);
  }
}

export async function checkPending(api, pending, op) {
  try {
    const saved = await api.rpc('request_status', { p_request_id: op.requestId });
    if (saved) {
      pending.remove(op.requestId);
      return { status: 'saved', result: saved, recovered: true };
    }
    return { status: 'not_saved' };
  } catch (error) {
    if (error.network || error.auth) return { status: 'unknown', error };
    pending.remove(op.requestId);
    return { status: 'rejected', error };
  }
}
