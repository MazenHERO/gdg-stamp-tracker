# GDG Stamp Tracker

Standalone loyalty-card stamp tracker for **GDG AASTMT** instructors and operations staff. Designed for one-handed phone use during live sessions, with a shared PostgreSQL backend, role enforcement, idempotent connection-drop recovery, CSV roster import/export, and direct navigation to and from [GDG AASTMT Hub](https://mazenhero.github.io/gdg-aastmt-hub/).

---

## Quick Start (Local Dev)

The local dev server emulates Supabase Auth and PostgREST over an in-memory/local **PGlite** database running the exact SQL migrations from `supabase/migrations/`.

```bash
npm install
npm test        # runs DB/RLS, CSV, recovery, and HTTP multi-device E2E tests
npm run dev     # starts http://127.0.0.1:4180
```

> **Windows PowerShell note:** If PowerShell blocks `npm.ps1`, run `npm.cmd install`, `npm.cmd test`, or `node dev/server.mjs`.

Dev accounts (local dev server only, password `stamp-demo`):
- `ops@gdg.test` — Operations role (roster, opening balances, sessions, staff, policy publishing, exports)
- `instructor@gdg.test` — Instructor role (assigned to the seeded demo session)
- `instructor2@gdg.test` — Instructor role (also assigned in local dev; unassigned in unit tests)

---

## Project Structure

- `public/` — Zero-build ES module web app matching GDG AASTMT Hub styling and light/dark theme.
- `supabase/migrations/` — Append-only stamp ledger schema, role-checked RPC API, and demo policy placeholder.
- `dev/` — Local PGlite + Auth/RPC dev harness (`dev/server.mjs`, `dev/db.mjs`, `dev/auth-stub.sql`).
- `tests/` — Automated test suite (`db.test.mjs`, `csv.test.mjs`, `recovery.test.mjs`, `e2e.test.mjs`).
- `scripts/build.mjs` — Builds static `dist/` for GitHub Pages with runtime `config.js`.
- `.github/workflows/deploy.yml` — Runs tests on every push to `main` and deploys `dist/` to GitHub Pages.

---

## Security & Privacy

- **Zero direct table access:** Row-Level Security is enabled with no table policies or grants; browsers only invoke `SECURITY DEFINER` RPCs that verify `auth.uid()` and staff roles.
- **No data or secrets in Git:** `.gitignore` and `scripts/build.mjs` block `.env`, `service_role` keys, and `.csv` rosters/exports from commits or build artifacts.
- **Hub separation:** This repository is the single source of truth; the hub links directly to the deployed Stamp Tracker URL so releases reach users without copying files between repositories.

See [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) for production Supabase + GitHub Pages setup and [docs/POLICY.md](./docs/POLICY.md) for publishing the chapter's approved loyalty-card rules.
