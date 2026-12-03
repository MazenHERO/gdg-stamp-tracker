// Minimal Supabase client: password sign-in, token refresh and /rest/v1/rpc calls.
// Errors are classified so the app can tell "the server said no" apart from
// "we don't know whether the server got it" (network drop, timeout, 5xx).

export class ApiError extends Error {
  constructor(message, { status = 0, code = null, hint = null, network = false, auth = false } = {}) {
    super(message);
    this.name = 'ApiError';
    Object.assign(this, { status, code, hint, network, auth });
  }
}

const SESSION_KEY = 'gdg-stamp-tracker:auth';

export function createClient({ url, key, storage = globalThis.localStorage, fetchImpl = globalThis.fetch?.bind(globalThis), timeoutMs = 12000 }) {
  const base = String(url || '').replace(/\/+$/, '');
  let session = readSession();
  let refreshing = null;
  const listeners = new Set();

  function readSession() {
    try { return JSON.parse(storage?.getItem(SESSION_KEY) || 'null'); } catch { return null; }
  }
  function writeSession(next) {
    session = next;
    try { next ? storage?.setItem(SESSION_KEY, JSON.stringify(next)) : storage?.removeItem(SESSION_KEY); } catch { /* private mode */ }
    listeners.forEach(fn => fn(session));
  }

  async function send(path, { method = 'POST', body, token } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    let text;
    try {
      const headers = { apikey: key, 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      res = await fetchImpl(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        cache: 'no-store',
      });
      text = await res.text();
    } catch {
      throw new ApiError('No connection to the server.', { network: true });
    } finally {
      clearTimeout(timer);
    }
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (res.status >= 500 || (res.status >= 400 && data === null && res.status !== 401)) {
      throw new ApiError('The server is not responding properly.', { status: res.status, network: true });
    }
    if (!res.ok) {
      const message = data?.message || data?.msg || data?.error_description || data?.error || `Request failed (${res.status})`;
      throw new ApiError(message, { status: res.status, code: data?.code ?? data?.error_code ?? null, hint: data?.hint ?? null, auth: res.status === 401 });
    }
    return data;
  }

  async function refresh() {
    if (!session?.refresh_token) throw new ApiError('Please sign in again.', { auth: true, status: 401 });
    refreshing ??= send('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: session.refresh_token } })
      .then(next => { writeSession(normalize(next)); return session; })
      .catch(error => { if (!error.network) writeSession(null); throw error.network ? error : new ApiError('Please sign in again.', { auth: true, status: 401 }); })
      .finally(() => { refreshing = null; });
    return refreshing;
  }

  function normalize(data) {
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: data.expires_at || Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
      user: data.user ? { id: data.user.id, email: data.user.email } : session?.user ?? null,
    };
  }

  async function token() {
    if (!session) throw new ApiError('Please sign in.', { auth: true, status: 401 });
    if (session.expires_at - 60 < Date.now() / 1000) await refresh();
    return session.access_token;
  }

  return {
    get session() { return session; },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    async signIn(email, password) {
      const data = await send('/auth/v1/token?grant_type=password', { body: { email: String(email).trim(), password } });
      writeSession(normalize(data));
      return session;
    },

    async signOut() {
      const current = session;
      writeSession(null);
      if (current) await send('/auth/v1/logout', { token: current.access_token }).catch(() => {});
    },

    async requestPasswordReset(email, redirectTo) {
      await send('/auth/v1/recover', { body: { email: String(email).trim(), redirect_to: redirectTo } });
    },

    // Supabase invite / recovery links land on the app with tokens in the URL hash.
    consumeUrlSession(hash) {
      const params = new URLSearchParams(String(hash || '').replace(/^#/, ''));
      if (params.get('error_description')) return { error: params.get('error_description') };
      if (!params.get('access_token')) return null;
      writeSession(normalize({
        access_token: params.get('access_token'), refresh_token: params.get('refresh_token'),
        expires_at: Number(params.get('expires_at')) || undefined, expires_in: params.get('expires_in'),
      }));
      return { type: params.get('type') || 'signin' };
    },

    async setPassword(password) {
      return send('/auth/v1/user', { method: 'PUT', body: { password }, token: await token() });
    },

    async rpc(fn, args = {}) {
      try {
        return await send(`/rest/v1/rpc/${fn}`, { body: args, token: await token() });
      } catch (error) {
        if (error.status !== 401 || error.network) throw error;
        await refresh(); // expired token: refresh once and repeat (safe: writes carry request ids)
        return send(`/rest/v1/rpc/${fn}`, { body: args, token: session.access_token });
      }
    },
  };
}
