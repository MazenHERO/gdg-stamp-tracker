// Local Postgres (PGlite) with the real migrations applied. Shared by the dev
// server and the tests so both exercise exactly the SQL that ships to Supabase.
import { PGlite } from '@electric-sql/pglite';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function createDatabase({ dataDir } = {}) {
  const db = new PGlite(dataDir);
  await db.waitReady;
  const applied = await db.query(`select to_regclass('public.ledger') as t`);
  if (!applied.rows[0].t) {
    await db.exec(await readFile(path.join(root, 'dev', 'auth-stub.sql'), 'utf8'));
    const dir = path.join(root, 'supabase', 'migrations');
    for (const file of (await readdir(dir)).filter(f => f.endsWith('.sql')).sort()) {
      try {
        await db.exec(await readFile(path.join(dir, file), 'utf8'));
      } catch (error) {
        error.message = `${file}: ${error.message}`;
        throw error;
      }
    }
  }
  return db;
}

// Creates a login (auth.users) and optionally a staff role for it.
export async function addUser(db, { email, name, role }) {
  const user = await db.query(
    `insert into auth.users (email) values ($1) on conflict (email) do update set email = excluded.email returning id`, [email]);
  const id = user.rows[0].id;
  if (role) {
    await db.query(
      `insert into public.staff (user_id, email, display_name, role) values ($1, $2, $3, $4)
       on conflict (user_id) do update set role = excluded.role, display_name = excluded.display_name, active = true`,
      [id, email, name ?? email, role]);
  }
  return id;
}

let queue = Promise.resolve();

// Calls a public API function exactly the way PostgREST does: as the
// `authenticated` role with the caller's JWT claims, in its own transaction.
export function callRpc(db, userId, fn, args = {}) {
  const run = async () => {
    if (!/^[a-z_][a-z0-9_]*$/.test(fn)) throw Object.assign(new Error('Unknown function'), { code: 'PGRST202' });
    const keys = Object.keys(args);
    for (const key of keys) if (!/^p_[a-z0-9_]+$/.test(key)) throw Object.assign(new Error(`Bad argument ${key}`), { code: 'PGRST202' });
    const values = keys.map(k => {
      if (Array.isArray(args[k]) && /^p_.*_ids$/.test(k)) return `{${args[k].join(',')}}`;
      return (args[k] !== null && typeof args[k] === 'object') ? JSON.stringify(args[k]) : args[k] ?? null;
    });
    const named = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
    await db.exec('begin');
    try {
      await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: userId ?? '', role: userId ? 'authenticated' : 'anon' })]);
      await db.exec(userId ? 'set local role authenticated' : 'set local role anon');
      const result = await db.query(`select public.${fn}(${named})::text as result`, values);
      await db.exec('commit');
      const text = result.rows[0]?.result;
      return text ? JSON.parse(text) : null;
    } catch (error) {
      await db.exec('rollback');
      throw error;
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
}
