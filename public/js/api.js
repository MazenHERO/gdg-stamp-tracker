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

const SESSION_KEY = 'gdg-aastmt-hub:auth-session-v1';
const LEGACY_SESSION_KEYS = ['gdg-stamp-tracker:auth', 'gdg-attendance-tracker:auth'];
const AUTH_CHANNEL_NAME = 'gdg-aastmt-hub-auth';
const DEFAULT_HUB_URL = 'https://mazenhero.github.io/gdg-aastmt-hub/';

export function buildHubSignInUrl(hubUrl, returnUrl) {
  let target;
  try {
    target = new URL(hubUrl || DEFAULT_HUB_URL);
  } catch {
    target = new URL(DEFAULT_HUB_URL);
  }
  target.hash = '';
  let cleanReturn = '';
  if (returnUrl) {
    try {
      const parsed = new URL(String(returnUrl), target.origin);
      parsed.hash = '';
      for (const param of ['access_token', 'refresh_token', 'token_hash', 'code']) {
        parsed.searchParams.delete(param);
      }
      cleanReturn = parsed.toString();
    } catch {
      cleanReturn = String(returnUrl).split('#')[0];
    }
  }
  target.searchParams.set('signin', '1');
  if (cleanReturn) {
    target.searchParams.set('returnTo', cleanReturn);
  }
  return target.toString();
}

export function createClient({ url, key, storage = globalThis.localStorage, fetchImpl = globalThis.fetch?.bind(globalThis), timeoutMs = 12000 }) {
  const base = String(url || '').replace(/\/+$/, '');
  let session = readSession();
  let refreshing = null;
  const listeners = new Set();

  let channel = null;
  try {
    if (typeof globalThis.BroadcastChannel === 'function') {
      channel = new globalThis.BroadcastChannel(AUTH_CHANNEL_NAME);
      channel.unref?.();
    }
  } catch {
    channel = null;
  }

  function readSession() {
    try {
      const raw = storage?.getItem(SESSION_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed) return parsed;
      }
      const legacyRaw = storage?.getItem('gdg-stamp-tracker:auth');
      if (legacyRaw) {
        const legacy = JSON.parse(legacyRaw);
        if (legacy) {
          try {
            storage?.setItem(SESSION_KEY, JSON.stringify(legacy));
            storage?.removeItem('gdg-stamp-tracker:auth');
          } catch { /* private mode */ }
          return legacy;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  function clearStoredSessions() {
    try { storage?.removeItem(SESSION_KEY); } catch { /* private mode */ }
    for (const legacyKey of LEGACY_SESSION_KEYS) {
      try { storage?.removeItem(legacyKey); } catch { /* private mode */ }
    }
  }

  function notifyListeners() {
    listeners.forEach(fn => fn(session));
  }

  function applyExternalSession(next) {
    const prevKey = session ? `${session.access_token || ''}:${session.refresh_token || ''}:${session.expires_at || ''}` : '';
    const nextKey = next ? `${next.access_token || ''}:${next.refresh_token || ''}:${next.expires_at || ''}` : '';
    if (prevKey === nextKey && Boolean(session) === Boolean(next)) return;
    session = next;
    notifyListeners();
  }

  function writeSession(next, { broadcastType } = {}) {
    session = next;
    if (next) {
      try { storage?.setItem(SESSION_KEY, JSON.stringify(next)); } catch { /* private mode */ }
      if (broadcastType && channel) {
        try { channel.postMessage({ type: broadcastType }); } catch { /* private mode */ }
      }
    } else {
      clearStoredSessions();
      if (channel) {
        try { channel.postMessage({ type: 'signout' }); } catch { /* private mode */ }
      }
    }
    notifyListeners();
  }

  if (channel) {
    channel.addEventListener('message', event => {
      const msg = event?.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'signout') {
        clearStoredSessions();
        applyExternalSession(null);
      } else if (msg.type === 'session' || msg.type === 'refresh' || msg.type === 'token_refresh' || msg.type === 'signin') {
        const next = readSession() ?? (msg.session && storage === globalThis.localStorage ? msg.session : null);
        applyExternalSession(next);
      }
    });
  }

  if (typeof globalThis.window?.addEventListener === 'function') {
    globalThis.window.addEventListener('storage', event => {
      if (event.key !== SESSION_KEY && event.key !== null) return;
      let next = null;
      if (event.key === null) {
        next = readSession();
      } else if (event.newValue) {
        try { next = JSON.parse(event.newValue); } catch { next = null; }
      }
      applyExternalSession(next);
    });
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

  async function refresh(failedToken = null) {
    if (!session?.refresh_token) throw new ApiError('Please sign in again.', { auth: true, status: 401 });
    const runRefresh = async () => {
      const latest = readSession();
      if (latest?.access_token && latest?.refresh_token) {
        const stillValid = latest.expires_at - 60 >= Date.now() / 1000;
        const alreadyRotated = latest.refresh_token !== session?.refresh_token || (failedToken && latest.access_token !== failedToken);
        if (alreadyRotated && stillValid) {
          applyExternalSession(latest);
          return session;
        }
      }
      const refreshToken = latest?.refresh_token || session?.refresh_token;
      if (!refreshToken) throw new ApiError('Please sign in again.', { auth: true, status: 401 });
      try {
        const next = await send('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: refreshToken } });
        writeSession(normalize(next), { broadcastType: 'refresh' });
        return session;
      } catch (error) {
        if (!error.network) writeSession(null);
        throw error.network ? error : new ApiError('Please sign in again.', { auth: true, status: 401 });
      }
    };
    const withLock = () => {
      try {
        if (typeof globalThis.navigator?.locks?.request === 'function') {
          return globalThis.navigator.locks.request('gdg-aastmt-hub-refresh', runRefresh);
        }
      } catch { /* locks unavailable */ }
      return runRefresh();
    };
    refreshing ??= withLock().finally(() => { refreshing = null; });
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
      const usedToken = await token();
      try {
        return await send(`/rest/v1/rpc/${fn}`, { body: args, token: usedToken });
      } catch (error) {
        if (error.status !== 401 || error.network) throw error;
        await refresh(usedToken); // expired token: refresh once and repeat (safe: writes carry request ids)
        return send(`/rest/v1/rpc/${fn}`, { body: args, token: session.access_token });
      }
    },
  };
}
