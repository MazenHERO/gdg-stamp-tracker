# Deployment Guide

GDG Stamp Tracker runs as a static web app on GitHub Pages backed by Supabase (PostgreSQL + Auth + PostgREST RPCs). No student data or credentials belong in either repository.

---

## 1. Create the Supabase Project

1. Create a new Supabase project in the Supabase dashboard.
2. Apply all database migrations in `supabase/migrations/` in filename order:
   - `20261203090000_core_schema.sql`
   - `20261203090100_api_functions.sql`
   - `20261203090200_demo_policy.sql`
   You can either run them using the Supabase CLI (`supabase db push`) or paste them in order in the Supabase **SQL Editor**.
3. Verify RLS and grants: browsers have zero direct table access; every operation runs through `public.*` RPC functions.

---

## 2. Create the First Operations Staff Account

1. In Supabase **Authentication → Users**, invite or create the initial operations lead by email.
2. In Supabase **Authentication → URL Configuration**:
   - Set **Site URL** to `https://mazenhero.github.io/gdg-stamp-tracker/`
   - Add `https://mazenhero.github.io/gdg-stamp-tracker/**` to **Redirect URLs** so invite and password-reset links return to the tracker.
3. Grant that user the `operations` role in the **SQL Editor** (replace the email and name):

```sql
insert into public.staff (user_id, email, display_name, role)
select id, lower(email), 'Operations Lead', 'operations'
from auth.users
where lower(email) = lower('ops@example.com')
on conflict (user_id) do update
  set role = 'operations', display_name = excluded.display_name, active = true;
```

4. Once signed in, that operations lead can grant roles to additional instructors and operations staff from the app's **Staff** tab (after inviting them in Supabase Auth).

---

## 3. Configure GitHub Repository & GitHub Pages

1. Push this repository to `https://github.com/MazenHERO/gdg-stamp-tracker`.
2. In GitHub **Settings → Secrets and variables → Actions → Variables**, add:
   - `SUPABASE_URL`: your Supabase project URL (e.g. `https://<project-ref>.supabase.co`)
   - `SUPABASE_PUBLISHABLE_KEY`: your Supabase anon / publishable key (`sb_publishable_...` or anon JWT — **never** the `service_role` secret key)
   - Optional `HUB_URL`: defaults to `https://mazenhero.github.io/gdg-aastmt-hub/`
3. In GitHub **Settings → Pages**, set **Source** to **GitHub Actions**.
4. Pushing to `main` (or running the **Test and Deploy GDG Stamp Tracker** workflow manually) runs `npm test`, builds `dist/` with `config.js`, and deploys to `https://mazenhero.github.io/gdg-stamp-tracker/`.

---

## 4. Pre-Release Verification Checklist

Before announcing live use to staff:

1. **Test with Demo Data**:
   - On the **Sessions** tab, click **Load demo roster & session** (if not already present) and assign an instructor account to the demo session.
   - Open `Mariam Adel (demo)` (`DEMO-0001`) on the **Roster** tab and record an opening balance of `4` with a verification note.
   - Verify on both an instructor's phone and the operations dashboard that Mariam starts at `4`.
   - On the instructor's phone, award an eligible demo stamp (`4 → 5`).
   - From a second device, tap the same award and confirm the duplicate check blocks it.
   - Trigger a connection drop / airplane mode check and confirm retrying never awards twice.
   - Use **Undo** with a reason and confirm the correction (`-1`) appears in history and both devices show the reconciled total.
2. **Verify Hub Navigation on a Phone**:
   - Open `https://mazenhero.github.io/gdg-aastmt-hub/` on a phone.
   - Tap **Open Stamp Tracker**, sign in, look up a student, and tap **Back to Hub** to return.
3. **Publish Approved Policy**:
   - Follow [POLICY.md](./POLICY.md) to publish the chapter's approved loyalty-card wording and unlock live awards.
4. **Import Official Roster**:
   - Import the chapter CSV roster via **Roster → Import CSV**, check the preview for leading zeros and duplicate IDs, and confirm.
