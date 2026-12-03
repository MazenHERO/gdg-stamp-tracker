-- GDG Shared Hub Identity, Staff Permissions, Invitations, and Track/Session Assignments
-- Separates account identity (user_profiles), staff permissions (staff_permissions),
-- and track/session assignments (track_assignments, session_assignment_history).
-- Preserves all existing auth.users, public.staff, sessions, students, and ledger rows.

create table if not exists public.user_profiles (
  user_id      uuid primary key references auth.users(id) on delete restrict,
  email        text not null unique,
  display_name text not null check (length(btrim(display_name)) between 1 and 80),
  student_code text unique,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create table if not exists public.staff_permissions (
  user_id    uuid primary key references public.user_profiles(user_id) on delete restrict,
  role       text not null check (role in ('instructor', 'operations')),
  active     boolean not null default true,
  granted_by uuid references public.user_profiles(user_id),
  granted_at timestamptz not null default now(),
  revoked_by uuid references public.user_profiles(user_id),
  revoked_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.track_catalog (
  slug                text primary key,
  name                text not null unique check (length(btrim(name)) between 1 and 80),
  attendance_track_id uuid,
  active              boolean not null default true,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create table if not exists public.track_assignments (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.user_profiles(user_id) on delete restrict,
  track_slug  text not null references public.track_catalog(slug) on delete restrict,
  assigned_by uuid references public.user_profiles(user_id),
  assigned_at timestamptz not null default now(),
  revoked_by  uuid references public.user_profiles(user_id),
  revoked_at  timestamptz
);
create unique index if not exists track_assignments_active_uniq
  on public.track_assignments (user_id, track_slug) where revoked_at is null;
create index if not exists track_assignments_user_active_idx
  on public.track_assignments (user_id) where revoked_at is null;

create table if not exists public.session_assignment_history (
  id          uuid primary key default gen_random_uuid(),
  session_id  uuid not null references public.sessions(id) on delete cascade,
  user_id     uuid not null references public.user_profiles(user_id) on delete restrict,
  assigned_by uuid references public.user_profiles(user_id),
  assigned_at timestamptz not null default now(),
  revoked_by  uuid references public.user_profiles(user_id),
  revoked_at  timestamptz
);
create unique index if not exists session_assignment_history_active_uniq
  on public.session_assignment_history (session_id, user_id) where revoked_at is null;

create table if not exists public.staff_invitations (
  id           uuid primary key default gen_random_uuid(),
  token_hash   text not null unique,
  email        text not null,
  display_name text not null check (length(btrim(display_name)) between 1 and 80),
  role         text not null default 'instructor' check (role in ('instructor', 'operations')),
  track_slugs  text[] not null default '{}',
  session_ids  uuid[] not null default '{}',
  status       text not null default 'pending' check (status in ('pending', 'accepted', 'revoked', 'expired')),
  expires_at   timestamptz not null,
  invited_by   uuid not null references public.user_profiles(user_id),
  invited_at   timestamptz not null default now(),
  accepted_by  uuid references public.user_profiles(user_id),
  accepted_at  timestamptz,
  revoked_by   uuid references public.user_profiles(user_id),
  revoked_at   timestamptz
);
create index if not exists staff_invitations_email_status_idx
  on public.staff_invitations (lower(email), status);

-- Backfill user_profiles from existing staff and auth.users
insert into public.user_profiles (user_id, email, display_name, created_at, updated_at)
select s.user_id, lower(btrim(s.email)), s.display_name, s.created_at, s.updated_at
from public.staff s
on conflict (user_id) do update
  set email = excluded.email,
      display_name = excluded.display_name,
      updated_at = excluded.updated_at;

insert into public.user_profiles (user_id, email, display_name)
select u.id, lower(btrim(u.email)), coalesce(nullif(btrim(split_part(u.email, '@', 1)), ''), 'GDG Member')
from auth.users u
where u.email is not null
  and not exists (select 1 from public.user_profiles p where p.user_id = u.id)
on conflict (user_id) do nothing;

-- Backfill staff_permissions from existing public.staff
insert into public.staff_permissions (user_id, role, active, granted_at, revoked_at, updated_at)
select s.user_id, s.role, s.active, s.created_at,
       case when s.active then null else s.updated_at end,
       s.updated_at
from public.staff s
on conflict (user_id) do update
  set role = excluded.role,
      active = excluded.active,
      revoked_at = excluded.revoked_at,
      updated_at = excluded.updated_at;

-- Backfill session assignment history from active session_instructors
insert into public.session_assignment_history (session_id, user_id, assigned_by, assigned_at)
select si.session_id, si.staff_id, si.assigned_by, si.assigned_at
from public.session_instructors si
where exists (select 1 from public.user_profiles up where up.user_id = si.staff_id)
on conflict (session_id, user_id) where revoked_at is null do nothing;

-- Seed canonical tracks
insert into public.track_catalog (slug, name, attendance_track_id, active)
values
  ('full-stack', 'Full Stack', 'b3df229a-8c01-463c-8806-34322f240377'::uuid, true),
  ('robotics', 'Robotics', null, true)
on conflict (slug) do nothing;

-- Sync triggers keeping public.staff and (user_profiles + staff_permissions) consistent
create or replace function app_private.sync_from_staff() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if pg_trigger_depth() > 1 then
    return new;
  end if;

  insert into public.user_profiles (user_id, email, display_name, updated_at)
  values (new.user_id, lower(btrim(new.email)), btrim(new.display_name), now())
  on conflict (user_id) do update
    set email = excluded.email,
        display_name = excluded.display_name,
        updated_at = now();

  insert into public.staff_permissions (user_id, role, active, granted_at, revoked_at, updated_at)
  values (
    new.user_id,
    new.role,
    new.active,
    coalesce(new.created_at, now()),
    case when new.active then null else now() end,
    now()
  )
  on conflict (user_id) do update
    set role = excluded.role,
        active = excluded.active,
        revoked_at = case when excluded.active then null else coalesce(public.staff_permissions.revoked_at, now()) end,
        revoked_by = case when excluded.active then null else public.staff_permissions.revoked_by end,
        updated_at = now();

  return new;
end $$;

drop trigger if exists staff_sync_identity_trg on public.staff;
create trigger staff_sync_identity_trg
  after insert or update on public.staff
  for each row execute function app_private.sync_from_staff();

create or replace function app_private.sync_from_staff_permissions() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_profile public.user_profiles;
  v_effective_active boolean;
begin
  if pg_trigger_depth() > 1 then
    return new;
  end if;

  select * into v_profile from public.user_profiles where user_id = new.user_id;
  if not found then
    return new;
  end if;

  v_effective_active := (new.active and new.revoked_at is null);

  insert into public.staff (user_id, email, display_name, role, active, updated_at)
  values (new.user_id, lower(btrim(v_profile.email)), v_profile.display_name, new.role, v_effective_active, now())
  on conflict (user_id) do update
    set email = excluded.email,
        display_name = excluded.display_name,
        role = excluded.role,
        active = excluded.active,
        updated_at = now();

  return new;
end $$;

drop trigger if exists staff_permissions_sync_staff_trg on public.staff_permissions;
create trigger staff_permissions_sync_staff_trg
  after insert or update on public.staff_permissions
  for each row execute function app_private.sync_from_staff_permissions();

create or replace function app_private.sync_from_user_profile() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if pg_trigger_depth() > 1 then
    return new;
  end if;

  update public.staff
     set email = lower(btrim(new.email)),
         display_name = btrim(new.display_name),
         updated_at = now()
   where user_id = new.user_id;

  return new;
end $$;

drop trigger if exists user_profiles_sync_staff_trg on public.user_profiles;
create trigger user_profiles_sync_staff_trg
  after update of email, display_name on public.user_profiles
  for each row execute function app_private.sync_from_user_profile();

-- Enforce active staff_permissions in app_private.me()
create or replace function app_private.me(p_roles text[] default null) returns public.staff
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v public.staff;
begin
  select s.* into v
  from public.staff s
  join public.staff_permissions sp on sp.user_id = s.user_id
  where s.user_id = auth.uid()
    and s.active
    and sp.active
    and sp.revoked_at is null;

  if not found then
    perform app_private.fail('Your account is not set up for the Stamp Tracker. Ask operations to add you.', 'forbidden', '42501');
  end if;
  if p_roles is not null and not (v.role = any (p_roles)) then
    perform app_private.fail('Only ' || array_to_string(p_roles, ' or ') || ' staff can do this.', 'forbidden', '42501');
  end if;
  return v;
end $$;

-- Update set_assignment to also record assignment/revocation audit history
create or replace function public.set_assignment(p_session_id uuid, p_staff_id uuid, p_assigned boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v public.staff := app_private.me(array['operations']);
begin
  if not exists (select 1 from public.sessions where id = p_session_id) then
    perform app_private.fail('That session no longer exists.', 'not_found');
  end if;
  if p_assigned and not exists (select 1 from public.staff where user_id = p_staff_id and active) then
    perform app_private.fail('That staff member is not active.', 'not_found');
  end if;

  if p_assigned then
    insert into public.session_instructors (session_id, staff_id, assigned_by)
    values (p_session_id, p_staff_id, v.user_id)
    on conflict do nothing;

    insert into public.session_assignment_history (session_id, user_id, assigned_by)
    values (p_session_id, p_staff_id, v.user_id)
    on conflict (session_id, user_id) where revoked_at is null do nothing;
  else
    delete from public.session_instructors
    where session_id = p_session_id and staff_id = p_staff_id;

    update public.session_assignment_history
       set revoked_at = now(),
           revoked_by = v.user_id
     where session_id = p_session_id
       and user_id = p_staff_id
       and revoked_at is null;
  end if;

  perform app_private.audit(
    v.user_id,
    case when p_assigned then 'session.assign' else 'session.unassign' end,
    jsonb_build_object('session_id', p_session_id, 'staff_id', p_staff_id)
  );
end $$;

-- Update save_staff to preserve granted_by/revoked_by attribution on staff_permissions
create or replace function public.save_staff(p_email text, p_display_name text, p_role text, p_active boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_user uuid;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_name text := btrim(coalesce(p_display_name, ''));
  v_active boolean := coalesce(p_active, true);
  v_row public.staff;
begin
  if p_role not in ('instructor', 'operations') then
    perform app_private.fail('Role must be instructor or operations.');
  end if;
  if length(v_name) = 0 then
    perform app_private.fail('Enter the staff member''s name.');
  end if;

  select id into v_user from auth.users where lower(email) = v_email;
  if v_user is null then
    perform app_private.fail('No login exists for ' || v_email || '. Invite them from the Hub first.', 'not_found');
  end if;

  if v_user = v.user_id and (p_role <> 'operations' or not v_active) then
    perform app_private.fail('You cannot remove your own operations access.', 'forbidden', '42501');
  end if;

  insert into public.user_profiles (user_id, email, display_name, updated_at)
  values (v_user, v_email, v_name, now())
  on conflict (user_id) do update
    set email = excluded.email,
        display_name = excluded.display_name,
        updated_at = now();

  insert into public.staff_permissions (user_id, role, active, granted_by, granted_at, revoked_by, revoked_at, updated_at)
  values (
    v_user,
    p_role,
    v_active,
    case when v_active then v.user_id else null end,
    now(),
    case when v_active then null else v.user_id end,
    case when v_active then null else now() end,
    now()
  )
  on conflict (user_id) do update
    set role = excluded.role,
        active = excluded.active,
        granted_by = case when excluded.active then v.user_id else public.staff_permissions.granted_by end,
        granted_at = case when excluded.active then now() else public.staff_permissions.granted_at end,
        revoked_by = case when excluded.active then null else v.user_id end,
        revoked_at = case when excluded.active then null else now() end,
        updated_at = now();

  if not v_active then
    update public.track_assignments
       set revoked_at = now(),
           revoked_by = v.user_id
     where user_id = v_user and revoked_at is null;

    delete from public.session_instructors where staff_id = v_user;

    update public.session_assignment_history
       set revoked_at = now(),
           revoked_by = v.user_id
     where user_id = v_user and revoked_at is null;
  end if;

  select * into v_row from public.staff where user_id = v_user;

  perform app_private.audit(v.user_id, 'staff.save', jsonb_build_object('user_id', v_user, 'role', p_role, 'active', v_row.active));
  return jsonb_build_object(
    'user_id', v_row.user_id,
    'email', v_row.email,
    'display_name', v_row.display_name,
    'role', v_row.role,
    'active', v_row.active
  );
end $$;

-- Server-truth access summary for the currently signed-in authenticated user.
-- Works for ALL signed-in users (operations, instructors, and unassigned users).
create or replace function public.my_hub_access() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_confirmed timestamptz;
  v_profile public.user_profiles;
  v_perm public.staff_permissions;
  v_is_active_staff boolean := false;
  v_is_operations boolean := false;
  v_tracks jsonb := '[]'::jsonb;
  v_sessions jsonb := '[]'::jsonb;
  v_pending_invites jsonb := '[]'::jsonb;
  v_has_attendance boolean := false;
  v_has_stamp boolean := false;
begin
  if v_uid is null then
    perform app_private.fail('Authentication required.', 'forbidden', '42501');
  end if;

  select lower(btrim(email)), email_confirmed_at
    into v_email, v_confirmed
  from auth.users
  where id = v_uid;

  if v_email is null then
    perform app_private.fail('Signed-in account has no email address.', 'forbidden', '42501');
  end if;

  select * into v_profile from public.user_profiles where user_id = v_uid;
  select * into v_perm from public.staff_permissions where user_id = v_uid;

  v_is_active_staff := coalesce(v_perm.active, false) and v_perm.revoked_at is null;
  v_is_operations := v_is_active_staff and v_perm.role = 'operations';

  if v_is_active_staff then
    select coalesce(jsonb_agg(jsonb_build_object(
      'slug', tc.slug,
      'name', tc.name,
      'attendance_track_id', tc.attendance_track_id
    ) order by tc.name), '[]'::jsonb)
    into v_tracks
    from public.track_assignments ta
    join public.track_catalog tc on tc.slug = ta.track_slug
    where ta.user_id = v_uid
      and ta.revoked_at is null
      and tc.active = true;

    select coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id,
      'title', s.title,
      'session_date', s.session_date,
      'is_demo', s.is_demo,
      'status', s.status
    ) order by s.session_date desc, s.title), '[]'::jsonb)
    into v_sessions
    from public.session_instructors si
    join public.sessions s on s.id = si.session_id
    where si.staff_id = v_uid
      and s.status = 'open';
  end if;

  if v_confirmed is not null then
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', i.id,
      'role', i.role,
      'display_name', i.display_name,
      'track_slugs', to_jsonb(i.track_slugs),
      'session_ids', to_jsonb(i.session_ids),
      'expires_at', i.expires_at,
      'invited_at', i.invited_at
    ) order by i.invited_at desc), '[]'::jsonb)
    into v_pending_invites
    from public.staff_invitations i
    where lower(i.email) = v_email
      and i.status = 'pending'
      and i.expires_at > now();
  end if;

  v_has_attendance := v_is_operations or (v_is_active_staff and jsonb_array_length(v_tracks) > 0);
  v_has_stamp := v_is_operations or (v_is_active_staff and jsonb_array_length(v_sessions) > 0);

  return jsonb_build_object(
    'user_id', v_uid,
    'email', v_email,
    'email_verified', v_confirmed is not null,
    'display_name', coalesce(v_profile.display_name, nullif(btrim(split_part(v_email, '@', 1)), ''), v_email),
    'student_code', v_profile.student_code,
    'role', case when v_is_active_staff then v_perm.role else null end,
    'active', v_is_active_staff,
    'is_active_staff', v_is_active_staff,
    'is_operations', v_is_operations,
    'assigned_tracks', v_tracks,
    'assigned_sessions', v_sessions,
    'has_attendance_access', v_has_attendance,
    'has_stamp_access', v_has_stamp,
    'has_staff_access', v_is_operations or v_has_attendance or v_has_stamp,
    'pending_invitations', v_pending_invites
  );
end $$;

-- Lock down all new tables (deny-by-default RLS, zero direct table grants)
alter table public.user_profiles enable row level security;
alter table public.staff_permissions enable row level security;
alter table public.track_catalog enable row level security;
alter table public.track_assignments enable row level security;
alter table public.session_assignment_history enable row level security;
alter table public.staff_invitations enable row level security;

revoke all on public.user_profiles from public, anon, authenticated;
revoke all on public.staff_permissions from public, anon, authenticated;
revoke all on public.track_catalog from public, anon, authenticated;
revoke all on public.track_assignments from public, anon, authenticated;
revoke all on public.session_assignment_history from public, anon, authenticated;
revoke all on public.staff_invitations from public, anon, authenticated;

revoke all on function public.my_hub_access() from public, anon;
grant execute on function public.my_hub_access() to authenticated;
