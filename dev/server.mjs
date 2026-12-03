// Local development server: serves the app and emulates the two Supabase
// endpoints the app uses (Auth password sign-in and PostgREST /rpc), backed by
// PGlite with the real migrations. Dev accounts are fake and local only.
//
//   npm run dev              → http://localhost:4180
//   PORT=5000 npm run dev    → custom port
//   DEV_DATA=dev/.data npm run dev   → keep data between restarts
import http from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, addUser, callRpc } from './db.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const SECRET = randomUUID();
const DEV_KEY = 'dev-publishable-key';
export const DEV_PASSWORD = 'stamp-demo';
export const DEV_ACCOUNTS = [
  { email: 'ops@gdg.test', name: 'Nadia (operations)', role: 'operations' },
  { email: 'instructor@gdg.test', name: 'Karim (instructor)', role: 'instructor' },
  { email: 'instructor2@gdg.test', name: 'Laila (instructor)', role: 'instructor' },
  { email: 'nostaff@gdg.test', name: 'No role', role: null },
];

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };

const b64 = value => Buffer.from(value).toString('base64url');
function sign(payload) {
  const body = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(JSON.stringify(payload))}`;
  return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
}
function verify(token) {
  const [h, p, s] = String(token || '').split('.');
  if (!s) return null;
  const expected = createHmac('sha256', SECRET).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  return payload.exp * 1000 > Date.now() ? payload : null;
}

export async function startDevServer({ port = 4180, dataDir, accessTtl = 3600, quiet = false } = {}) {
  const db = await createDatabase({ dataDir });
  const users = new Map(); // email → { id, password }
  const refresh = new Map(); // refresh token → email
  let network = 'online'; // online | offline | drop-after-save
  let opsId;
  for (const account of DEV_ACCOUNTS) {
    const id = await addUser(db, account);
    users.set(account.email, { id, password: DEV_PASSWORD, email: account.email });
    if (account.role === 'operations') opsId = id;
  }
  const seeded = await db.query(`select count(*)::int as n from public.students where is_demo`);
  if (!seeded.rows[0].n) {
    const { session_id } = await callRpc(db, opsId, 'load_demo_data');
    for (const account of DEV_ACCOUNTS.filter(a => a.role === 'instructor')) {
      await callRpc(db, opsId, 'set_assignment', { p_session_id: session_id, p_staff_id: users.get(account.email).id, p_assigned: true });
    }
  }

  const session = email => {
    const user = users.get(email);
    const expires_at = Math.floor(Date.now() / 1000) + accessTtl;
    const refresh_token = randomUUID();
    refresh.set(refresh_token, email);
    return { access_token: sign({ sub: user.id, email, role: 'authenticated', exp: expires_at }), token_type: 'bearer',
      expires_in: accessTtl, expires_at, refresh_token, user: { id: user.id, email } };
  };

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const readBody = req => new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 5e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    try {
      if (url.pathname === '/config.js') {
        res.writeHead(200, { 'content-type': types['.js'], 'cache-control': 'no-store' });
        return res.end(`window.STAMP_TRACKER_CONFIG = ${JSON.stringify({ supabaseUrl: `http://${req.headers.host}`,
          supabaseKey: DEV_KEY, hubUrl: process.env.HUB_URL || 'https://mazenhero.github.io/gdg-aastmt-hub/',
          environment: 'Local dev' })};\n`);
      }
      if (url.pathname === '/__dev/network' && req.method === 'POST') {
        network = (await readBody(req)).mode || 'online';
        return send(res, 200, { network });
      }
      if (url.pathname.startsWith('/auth/v1/') || url.pathname.startsWith('/rest/v1/')) {
        if (req.headers.apikey !== DEV_KEY) return send(res, 401, { message: 'Invalid API key' });
        if (network === 'offline') return req.socket.destroy();
      }
      if (url.pathname === '/auth/v1/token' && req.method === 'POST') {
        const body = await readBody(req);
        if (url.searchParams.get('grant_type') === 'password') {
          const user = users.get(String(body.email || '').toLowerCase());
          if (!user || user.password !== body.password) return send(res, 400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
          return send(res, 200, session(user.email));
        }
        if (url.searchParams.get('grant_type') === 'refresh_token') {
          const email = refresh.get(body.refresh_token);
          if (!email) return send(res, 400, { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
          refresh.delete(body.refresh_token);
          return send(res, 200, session(email));
        }
        return send(res, 400, { msg: 'Unsupported grant type' });
      }
      if (url.pathname === '/auth/v1/logout' && req.method === 'POST') return send(res, 204);
      if (url.pathname === '/auth/v1/recover' && req.method === 'POST') return send(res, 200, {});
      if (url.pathname === '/auth/v1/user') {
        const claims = verify((req.headers.authorization || '').replace(/^Bearer /, ''));
        if (!claims) return send(res, 401, { code: 401, msg: 'Invalid JWT' });
        if (req.method === 'PUT') {
          const body = await readBody(req);
          if (String(body.password || '').length < 8) return send(res, 422, { msg: 'Password should be at least 8 characters.' });
          users.get(claims.email).password = body.password;
        }
        return send(res, 200, { id: claims.sub, email: claims.email });
      }
      const rpc = url.pathname.match(/^\/rest\/v1\/rpc\/([a-z_][a-z0-9_]*)$/);
      if (rpc && req.method === 'POST') {
        const auth = req.headers.authorization || '';
        const claims = auth ? verify(auth.replace(/^Bearer /, '')) : null;
        if (auth && auth !== `Bearer ${DEV_KEY}` && !claims) return send(res, 401, { code: 'PGRST301', message: 'JWT expired', hint: null, details: null });
        const body = await readBody(req);
        try {
          const result = await callRpc(db, claims?.sub ?? null, rpc[1], body);
          if (network === 'drop-after-save' && /^(award_stamp|award_activity|undo_entry|correct_award|record_opening_balance|record_opening_balance_v2|collect_reward)$/.test(rpc[1])) {
            network = 'online'; // one-shot: the write is committed, but the reply never arrives
            return req.socket.destroy();
          }
          return send(res, 200, result);
        } catch (error) {
          const status = error.code === '42501' ? 403 : error.code === '23505' ? 409 : error.code === 'PGRST202' ? 404 : 400;
          if (!quiet && status !== 400) console.warn(`[rpc ${rpc[1]}]`, error.code, error.message);
          return send(res, status, { code: error.code, message: error.message, hint: error.hint ?? null, details: error.detail ?? null });
        }
      }
      // Static files
      let file = path.normalize(path.join(publicDir, decodeURIComponent(url.pathname)));
      if (!file.startsWith(publicDir)) return send(res, 403, { message: 'Forbidden' });
      if ((await stat(file).catch(() => null))?.isDirectory()) file = path.join(file, 'index.html');
      const content = await readFile(file).catch(() => null);
      if (!content) return send(res, 404, { message: 'Not found' });
      res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      return res.end(content);
    } catch (error) {
      if (!quiet) console.error(error);
      if (!res.headersSent) send(res, 500, { message: 'Dev server error' });
    }
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${server.address().port}`;
  if (!quiet) {
    console.log(`GDG Stamp Tracker dev server: ${address}`);
    console.log(`Dev accounts (password "${DEV_PASSWORD}"): ${DEV_ACCOUNTS.filter(a => a.role).map(a => `${a.email} [${a.role}]`).join(', ')}`);
  }
  return { server, db, address, users, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startDevServer({ port: Number(process.env.PORT) || 4180, dataDir: process.env.DEV_DATA });
}
