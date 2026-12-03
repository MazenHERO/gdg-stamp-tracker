-- GDG AASTMT Loyalty Card Rules, Activities, Reward Collections & Review Flags
-- Backward-compatible migration: preserves all existing students, sessions,
-- staff, session assignments, append-only ledger entries, and audit logs.

-- ───────────────────────── 1. TABLES & SCHEMA ─────────────────────────

create table if not exists public.chapter_cycles (
  id         uuid primary key default gen_random_uuid(),
  slug       text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  label      text not null check (length(btrim(label)) between 1 and 80),
  starts_on  date not null,
  ends_on    date not null check (ends_on >= starts_on),
  active     boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists chapter_cycles_one_active
  on public.chapter_cycles ((true)) where active;

insert into public.chapter_cycles (slug, label, starts_on, ends_on, active)
values ('2026-2027', '2026–2027 Chapter Cycle', '2026-09-01', '2027-08-31', true)
on conflict (slug) do nothing;

alter table public.sessions
  add column if not exists cycle_id uuid references public.chapter_cycles(id),
  add column if not exists track_slug text references public.track_catalog(slug),
  add column if not exists session_kind text not null default 'weekly';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'sessions_kind_check'
  ) then
    alter table public.sessions
      add constraint sessions_kind_check check (session_kind in ('weekly', 'special_event'));
  end if;
end $$;

update public.sessions
set cycle_id = (select id from public.chapter_cycles where active limit 1)
where cycle_id is null;

alter table public.students
  add column if not exists card_issued_on date;

create table if not exists public.activities (
  id               uuid primary key default gen_random_uuid(),
  cycle_id         uuid not null references public.chapter_cycles(id),
  category         text not null check (category in ('special_event', 'weekly_assignment', 'datacamp_challenge')),
  title            text not null check (length(btrim(title)) between 1 and 120),
  description      text,
  track_slug       text references public.track_catalog(slug),
  week_number      int check (week_number is null or week_number between 1 and 52),
  due_date         date,
  window_starts_on date,
  window_ends_on   date,
  challenge_slot   smallint check (challenge_slot is null or challenge_slot in (1, 2)),
  skipped          boolean not null default false,
  is_demo          boolean not null default false,
  active           boolean not null default true,
  created_by       uuid references public.staff(user_id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint activities_datacamp_slot_shape check (
    (category = 'datacamp_challenge' and challenge_slot in (1, 2) and track_slug is null)
    or (category <> 'datacamp_challenge' and challenge_slot is null)
  ),
  constraint activities_window_dates check (
    window_ends_on is null or window_starts_on is null or window_ends_on >= window_starts_on
  )
);

create unique index if not exists activities_datacamp_slot_uniq
  on public.activities (cycle_id, challenge_slot)
  where category = 'datacamp_challenge' and not is_demo;

create unique index if not exists activities_weekly_track_week_uniq
  on public.activities (cycle_id, track_slug, week_number)
  where category = 'weekly_assignment' and track_slug is not null and week_number is not null and not is_demo;

create index if not exists activities_cycle_cat_idx
  on public.activities (cycle_id, category, active);

create table if not exists public.activity_sessions (
  activity_id uuid not null references public.activities(id) on delete cascade,
  session_id  uuid not null references public.sessions(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (activity_id, session_id)
);
create index if not exists activity_sessions_session_idx on public.activity_sessions (session_id);

create table if not exists public.loyalty_cards (
  id          uuid primary key default gen_random_uuid(),
  student_id  uuid not null references public.students(id),
  card_number int not null check (card_number >= 1),
  cycle_id    uuid references public.chapter_cycles(id),
  issued_on   date,
  status      text not null default 'active' check (status in ('active', 'reward_collected', 'archived')),
  created_by  uuid references public.staff(user_id),
  created_at  timestamptz not null default now(),
  unique (student_id, card_number)
);
create unique index if not exists loyalty_cards_one_current_per_student
  on public.loyalty_cards (student_id) where status <> 'archived';

insert into public.loyalty_cards (student_id, card_number, cycle_id, issued_on, status)
select s.id, 1, (select id from public.chapter_cycles where active limit 1), s.card_issued_on, 'active'
from public.students s
where not exists (select 1 from public.loyalty_cards c where c.student_id = s.id);

create table if not exists public.reward_collections (
  id                   uuid primary key default gen_random_uuid(),
  request_id           uuid not null unique,
  card_id              uuid not null unique references public.loyalty_cards(id),
  student_id           uuid not null references public.students(id),
  reward_description   text not null check (length(btrim(reward_description)) between 1 and 200),
  stamps_at_collection int not null check (stamps_at_collection >= 6),
  collected_by         uuid not null references public.staff(user_id),
  collected_at         timestamptz not null default clock_timestamp()
);
create index if not exists reward_collections_student_idx on public.reward_collections (student_id, collected_at desc);

do $$
begin
  if not exists (select 1 from pg_trigger where tgname = 'reward_collections_no_update') then
    create trigger reward_collections_no_update before update or delete on public.reward_collections
      for each row execute function app_private.ledger_is_append_only();
  end if;
end $$;

create table if not exists public.migration_review_flags (
  id              uuid primary key default gen_random_uuid(),
  student_id      uuid not null references public.students(id),
  session_id      uuid references public.sessions(id),
  flag_type       text not null check (flag_type in ('balance_above_six', 'multiple_session_awards', 'full_card_unknown_collection')),
  details         jsonb not null default '{}'::jsonb,
  is_demo         boolean not null default false,
  resolved_at     timestamptz,
  resolved_by     uuid references public.staff(user_id),
  resolution_note text,
  created_at      timestamptz not null default now()
);
create unique index if not exists migration_review_flags_open_uniq
  on public.migration_review_flags (
    student_id,
    flag_type,
    coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid)
  )
  where resolved_at is null;

alter table public.ledger
  add column if not exists card_id uuid references public.loyalty_cards(id),
  add column if not exists activity_id uuid references public.activities(id),
  add column if not exists activity_category text check (
    activity_category is null or activity_category in ('special_event', 'weekly_assignment', 'datacamp_challenge')
  ),
  add column if not exists cycle_id uuid references public.chapter_cycles(id),
  add column if not exists is_late_entry boolean not null default false,
  add column if not exists replaces_entry_id uuid references public.ledger(id);

create index if not exists ledger_student_activity_idx
  on public.ledger (student_id, activity_id) where activity_id is not null;
create index if not exists ledger_student_card_idx
  on public.ledger (student_id, card_id) where card_id is not null;

-- ───────────────────────── 2. MIGRATION REVIEW SCANNER & APPROVED POLICY ─────────────────────────

create or replace function app_private.scan_migration_flags() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- Flag 1: balances above 6
  insert into public.migration_review_flags (student_id, session_id, flag_type, details, is_demo)
  select
    s.id,
    null,
    'balance_above_six',
    jsonb_build_object('student_code', s.student_code, 'full_name', s.full_name, 'total', coalesce(sum(l.stamps), 0)),
    s.is_demo
  from public.students s
  join public.ledger l on l.student_id = s.id
  group by s.id
  having coalesce(sum(l.stamps), 0) > 6
  on conflict (student_id, flag_type, coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid))
    where resolved_at is null
  do nothing;

  -- Flag 2: multiple active awards in the same session
  insert into public.migration_review_flags (student_id, session_id, flag_type, details, is_demo)
  select
    l.student_id,
    l.session_id,
    'multiple_session_awards',
    jsonb_build_object(
      'student_code', s.student_code,
      'full_name', s.full_name,
      'session_title', se.title,
      'active_award_count', count(*),
      'labels', jsonb_agg(l.label order by l.created_at)
    ),
    s.is_demo
  from public.ledger l
  join public.students s on s.id = l.student_id
  join public.sessions se on se.id = l.session_id
  where l.kind = 'award'
    and l.session_id is not null
    and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
  group by l.student_id, l.session_id, s.student_code, s.full_name, se.title, s.is_demo
  having count(*) > 1
  on conflict (student_id, flag_type, coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid))
    where resolved_at is null
  do nothing;

  -- Flag 3: full card (>= 6) with unknown collection status
  insert into public.migration_review_flags (student_id, session_id, flag_type, details, is_demo)
  select
    s.id,
    null,
    'full_card_unknown_collection',
    jsonb_build_object('student_code', s.student_code, 'full_name', s.full_name, 'total', coalesce(sum(l.stamps), 0)),
    s.is_demo
  from public.students s
  join public.loyalty_cards lc on lc.student_id = s.id and lc.status = 'active' and lc.card_number = 1
  join public.ledger l on l.student_id = s.id and (l.card_id = lc.id or l.card_id is null)
  where not exists (select 1 from public.reward_collections rc where rc.card_id = lc.id)
  group by s.id, lc.id
  having coalesce(sum(l.stamps), 0) >= 6
  on conflict (student_id, flag_type, coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid))
    where resolved_at is null
  do nothing;
end $$;

select app_private.scan_migration_flags();

-- Publish the GDG AASTMT Cairo approved 6-stamp loyalty-card policy if no approved policy exists yet.
do $$
declare
  v_policy_id uuid;
begin
  if not exists (select 1 from public.policies where status = 'approved') then
    insert into public.policies (
      status, title, card_wording,
      earns_answer, limit_answer, full_card_answer, duplicate_answer,
      card_size, full_card_blocks, session_cap,
      period_cap, period_label, period_starts_on, period_ends_on,
      approved_by, approved_on
    ) values (
      'approved',
      'GDG AASTMT Cairo · Loyalty Card (2026–2027)',
      E'GDG AASTMT CAIRO Loyalty Card — SIX STAMPS = ONE REWARD.\nEarn 1 stamp by completing an eligible activity: a Special Event Entry, a Weekly Assignment, or an official DataCamp Challenge (Challenge 1 or Challenge 2). Ordinary weekly attendance does not earn a stamp.',
      'Completing one eligible activity linked to a session earns 1 stamp: Special event entry, Weekly assignment, or DataCamp challenge (Challenge 1 or Challenge 2). Ordinary session attendance earns 0 stamps.',
      'At most 1 stamp per member per session (across any activity in that session), and each official DataCamp challenge slot (1 and 2) can be earned once per chapter cycle.',
      'Six stamps complete one Loyalty Card (6 of 6) and mark Reward ready. Only Operations can record reward collection, after which the card shows Reward collected.',
      'An activity is credited by its stable ID at most once; renaming or rescheduling an activity or republishing wording never makes an already-credited activity earnable again.',
      6, true, 1,
      null, '2026–2027 Chapter Cycle', '2026-09-01', '2027-08-31',
      'GDG AASTMT Cairo', '2026-12-03'
    )
    returning id into v_policy_id;

    insert into public.award_types (policy_id, label, description, stamps, duplicate_rule, sort_order)
    values
      (v_policy_id, 'Special event entry', 'Confirm the member entered the named special event.', 1, 'once_per_session', 1),
      (v_policy_id, 'Weekly assignment', 'Confirm the member completed the named weekly track assignment.', 1, 'once_per_session', 2),
      (v_policy_id, 'DataCamp challenge', 'Confirm the member completed official DataCamp Challenge 1 or Challenge 2.', 1, 'once_per_period', 3);
  end if;
end $$;

-- ───────────────────────── 3. CORE HELPER FUNCTIONS ─────────────────────────

create or replace function app_private.active_cycle() returns public.chapter_cycles
language sql stable security definer set search_path = public, pg_temp as $$
  select * from public.chapter_cycles where active = true order by starts_on desc limit 1
$$;

create or replace function app_private.ensure_current_card(p_student_id uuid) returns public.loyalty_cards
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_card public.loyalty_cards;
  v_student public.students;
  v_cycle public.chapter_cycles := app_private.active_cycle();
  v_next int;
begin
  select * into v_card
  from public.loyalty_cards
  where student_id = p_student_id and status <> 'archived'
  order by card_number desc
  limit 1;
  if found then
    return v_card;
  end if;

  select * into v_student from public.students where id = p_student_id;
  select coalesce(max(card_number), 0) + 1 into v_next from public.loyalty_cards where student_id = p_student_id;

  insert into public.loyalty_cards (student_id, card_number, cycle_id, issued_on, status)
  values (p_student_id, v_next, v_cycle.id, v_student.card_issued_on, 'active')
  returning * into v_card;
  return v_card;
end $$;

create or replace function app_private.card_total(p_student_id uuid, p_card_id uuid) returns int
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_card_num int;
  v_total int;
begin
  select card_number into v_card_num from public.loyalty_cards where id = p_card_id;
  select coalesce(sum(l.stamps), 0)::int into v_total
  from public.ledger l
  where l.student_id = p_student_id
    and (
      l.card_id = p_card_id
      or (coalesce(v_card_num, 1) = 1 and l.card_id is null)
    );
  return coalesce(v_total, 0);
end $$;

create or replace function app_private.student_total(p_student_id uuid) returns int
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_card public.loyalty_cards;
begin
  select * into v_card
  from public.loyalty_cards
  where student_id = p_student_id and status <> 'archived'
  order by card_number desc
  limit 1;
  if found then
    return app_private.card_total(p_student_id, v_card.id);
  end if;
  return coalesce((select sum(stamps)::int from public.ledger where student_id = p_student_id), 0);
end $$;

create or replace function app_private.award_type_for_category(p_policy_id uuid, p_category text) returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select id
  from public.award_types
  where policy_id = p_policy_id
    and (
      (p_category = 'special_event' and lower(label) like 'special event%')
      or (p_category = 'weekly_assignment' and lower(label) like 'weekly assignment%')
      or (p_category = 'datacamp_challenge' and lower(label) like 'datacamp%')
    )
  order by sort_order, label
  limit 1
$$;

create or replace function app_private.session_active_award(p_student_id uuid, p_session_id uuid) returns table (
  entry_id uuid,
  activity_id uuid,
  label text,
  recorded_by text,
  created_at timestamptz
)
language sql stable security definer set search_path = public, pg_temp as $$
  select l.id, l.activity_id, l.label, st.display_name, l.created_at
  from public.ledger l
  join public.staff st on st.user_id = l.created_by
  where l.kind = 'award'
    and l.student_id = p_student_id
    and l.session_id = p_session_id
    and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
  order by l.created_at desc, l.id desc
  limit 1
$$;

create or replace function app_private.activity_ineligible_reason(
  p_student public.students,
  p_session public.sessions,
  p_activity public.activities,
  p_card public.loyalty_cards,
  p_policy public.policies
) returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_dup record;
  v_card_total int;
  v_card_size int := coalesce(p_policy.card_size, 6);
  v_session_used int;
  v_session_cap int := coalesce(p_policy.session_cap, 1);
begin
  if p_policy.id is null or p_policy.status not in ('approved', 'demo') then
    return 'No active loyalty-card policy is configured.';
  end if;
  if p_policy.status = 'demo' and not (p_session.is_demo and p_student.is_demo) then
    return 'Live awards are off until the chapter''s approved rules are published.';
  end if;
  if p_student.is_demo <> p_session.is_demo then
    return case when p_session.is_demo
      then 'Demo sessions can only award demo members.'
      else 'Demo members cannot earn stamps in live sessions.'
    end;
  end if;
  if p_activity.is_demo <> p_session.is_demo then
    return 'This activity does not belong to this session mode.';
  end if;
  if p_session.status <> 'open' then
    return 'This session is closed.';
  end if;
  if not p_student.active then
    return 'This member is inactive on the roster.';
  end if;
  if not p_activity.active or p_activity.skipped then
    return 'This activity is inactive or marked skipped.';
  end if;
  if not exists (
    select 1 from public.activity_sessions aslink
    where aslink.activity_id = p_activity.id and aslink.session_id = p_session.id
  ) then
    return 'This activity is not linked to the selected session.';
  end if;

  if p_card.status = 'reward_collected' then
    return 'Reward already collected for this card. Operations can issue a new card.';
  elsif p_card.status <> 'active' then
    return 'This loyalty card is not active.';
  end if;

  -- Chapter-wide rule for stable activity ID (immune to rename / reschedule / policy republish)
  select l.created_at, st.display_name, s.title as session_title into v_dup
  from public.ledger l
  join public.staff st on st.user_id = l.created_by
  left join public.sessions s on s.id = l.session_id
  where l.kind = 'award'
    and l.student_id = p_student.id
    and l.activity_id = p_activity.id
    and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
  limit 1;
  if found then
    return format('Already credited "%s" (%s, recorded by %s).',
      p_activity.title, coalesce(v_dup.session_title, 'earlier'), v_dup.display_name);
  end if;

  -- DataCamp once-per-challenge-per-cycle across all tracks and sessions
  if p_activity.category = 'datacamp_challenge' then
    select l.created_at, st.display_name, s.title as session_title, a.title as act_title into v_dup
    from public.ledger l
    join public.activities a on a.id = l.activity_id
    join public.staff st on st.user_id = l.created_by
    left join public.sessions s on s.id = l.session_id
    where l.kind = 'award'
      and l.student_id = p_student.id
      and a.cycle_id = p_activity.cycle_id
      and a.category = 'datacamp_challenge'
      and a.challenge_slot = p_activity.challenge_slot
      and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
    limit 1;
    if found then
      return format('DataCamp Challenge %s already earned in %s (recorded by %s).',
        p_activity.challenge_slot, coalesce(v_dup.session_title, 'another session'), v_dup.display_name);
    end if;
  end if;

  -- Session cap: max 1 stamp per student per session (checked by earning session_id)
  select count(*)::int into v_session_used
  from public.ledger l
  where l.kind = 'award'
    and l.student_id = p_student.id
    and l.session_id = p_session.id
    and not exists (select 1 from public.ledger c where c.corrects_id = l.id);
  if v_session_used >= v_session_cap then
    select * into v_dup from app_private.session_active_award(p_student.id, p_session.id);
    if v_dup.entry_id is not null then
      return format('Already earned this session: %s (recorded by %s at %s).',
        v_dup.label, v_dup.recorded_by, app_private.cairo_time(v_dup.created_at));
    end if;
    return format('Session limit reached (%s stamp per session).', v_session_cap);
  end if;

  v_card_total := app_private.card_total(p_student.id, p_card.id);
  if v_card_total >= v_card_size then
    return format('Reward ready: card has %s of %s stamps.', v_card_total, v_card_size);
  end if;

  return null;
end $$;

create or replace function app_private.ineligible_reason(
  p_student public.students, p_session public.sessions, p_type public.award_types, p_policy public.policies
) returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_dup record;
  v_card public.loyalty_cards;
  v_used int;
  v_total int;
  v_card_size int := coalesce(p_policy.card_size, 6);
  v_session_cap int := coalesce(p_policy.session_cap, 1);
begin
  if p_policy.id is null or p_type.policy_id is distinct from p_policy.id then
    return 'This award is not part of the current rules.';
  end if;
  if p_policy.status = 'demo' and not (p_session.is_demo and p_student.is_demo) then
    return 'Live awards are off until the chapter''s approved rules are published.';
  end if;
  if p_student.is_demo <> p_session.is_demo then
    return case when p_session.is_demo
      then 'Demo sessions can only award demo members.'
      else 'Demo members cannot earn stamps in live sessions.'
    end;
  end if;
  if p_session.status <> 'open' then return 'This session is closed.'; end if;
  if not p_student.active then return 'This member is inactive on the roster.'; end if;

  select * into v_card
  from public.loyalty_cards
  where student_id = p_student.id and status <> 'archived'
  order by card_number desc limit 1;
  if found and v_card.status = 'reward_collected' then
    return 'Reward already collected for this card. Operations can issue a new card.';
  end if;

  select l.created_at, st.display_name, l.label into v_dup
  from public.ledger l join public.staff st on st.user_id = l.created_by
  where l.kind = 'award' and l.student_id = p_student.id and l.session_id = p_session.id
    and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
  limit 1;
  if found then
    return format('Already earned this session: %s (recorded by %s at %s).',
      v_dup.label, v_dup.display_name, app_private.cairo_time(v_dup.created_at));
  end if;

  v_used := app_private.session_earned(p_student.id, p_session.id);
  if v_used + p_type.stamps > v_session_cap then
    return format('Session limit reached: %s of %s stamps earned this session.', v_used, v_session_cap);
  end if;

  v_total := case when v_card.id is not null then app_private.card_total(p_student.id, v_card.id)
                  else app_private.student_total(p_student.id) end;
  if coalesce(p_policy.full_card_blocks, true) and v_total >= v_card_size then
    return format('Card is full: %s of %s stamps.', v_total, v_card_size);
  end if;
  return null;
end $$;

create or replace function app_private.entry_json(p_entry public.ledger, p_replayed boolean default false) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'request_id', p_entry.request_id,
    'entry_id', p_entry.id,
    'kind', p_entry.kind,
    'student_id', s.id,
    'student_code', s.student_code,
    'student_name', s.full_name,
    'session_id', p_entry.session_id,
    'card_id', p_entry.card_id,
    'activity_id', p_entry.activity_id,
    'activity_category', p_entry.activity_category,
    'cycle_id', p_entry.cycle_id,
    'is_late_entry', p_entry.is_late_entry,
    'replaces_entry_id', p_entry.replaces_entry_id,
    'label', p_entry.label,
    'stamps', p_entry.stamps,
    'before', p_entry.balance_after - p_entry.stamps,
    'after', p_entry.balance_after,
    'corrects_id', p_entry.corrects_id,
    'reason', p_entry.reason,
    'created_at', p_entry.created_at,
    'created_by_name', st.display_name,
    'replayed', p_replayed)
  from public.students s, public.staff st
  where s.id = p_entry.student_id and st.user_id = p_entry.created_by
$$;

create or replace function app_private.card_summary_json(p_student public.students, p_card public.loyalty_cards, p_card_size int) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'id', p_card.id,
    'card_number', p_card.card_number,
    'cycle_id', p_card.cycle_id,
    'issued_on', coalesce(p_card.issued_on, p_student.card_issued_on),
    'status', p_card.status,
    'card_size', coalesce(p_card_size, 6),
    'stamps_count', t.total,
    'reward_ready', (t.total >= coalesce(p_card_size, 6) and p_card.status = 'active'),
    'reward_collected', (p_card.status = 'reward_collected'),
    'collection', (
      select jsonb_build_object(
        'collection_id', rc.id,
        'reward_description', rc.reward_description,
        'stamps_at_collection', rc.stamps_at_collection,
        'collected_at', rc.collected_at,
        'collected_by_name', st.display_name
      )
      from public.reward_collections rc
      join public.staff st on st.user_id = rc.collected_by
      where rc.card_id = p_card.id
    )
  )
  from (select app_private.card_total(p_student.id, p_card.id) as total) t
$$;

-- ───────────────────────── 4. STAFF / INSTRUCTOR RPCS ─────────────────────────

create or replace function public.my_sessions() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v public.staff := app_private.me();
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', s.id,
      'title', s.title,
      'session_date', s.session_date,
      'is_demo', s.is_demo,
      'status', s.status,
      'track_slug', s.track_slug,
      'track_name', tc.name,
      'session_kind', s.session_kind,
      'cycle_id', s.cycle_id,
      'activity_count', (
        select count(*)::int
        from public.activity_sessions aslink
        join public.activities a on a.id = aslink.activity_id
        where aslink.session_id = s.id and a.active and not a.skipped
      )
    ) order by s.session_date desc, s.title)
    from public.sessions s
    left join public.track_catalog tc on tc.slug = s.track_slug
    where s.status = 'open'
      and (v.role = 'operations' or exists (
        select 1 from public.session_instructors si where si.session_id = s.id and si.staff_id = v.user_id
      ))
  ), '[]'::jsonb);
end $$;

create or replace function public.search_students(p_session_id uuid, p_query text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_session public.sessions;
  v_policy public.policies := app_private.active_policy();
  v_card_size int := coalesce(v_policy.card_size, 6);
  q text := lower(btrim(coalesce(p_query, '')));
begin
  if p_session_id is not null then
    v_session := app_private.session_for(v, p_session_id);
  elsif v.role <> 'operations' then
    perform app_private.fail('Open one of your sessions first.', 'forbidden', '42501');
  end if;
  if length(q) < 1 then return '[]'::jsonb; end if;
  return coalesce((
    select jsonb_agg(r.j order by r.rank, r.name)
    from (
      select
        jsonb_build_object(
          'id', s.id,
          'student_code', s.student_code,
          'full_name', s.full_name,
          'card_issued_on', s.card_issued_on,
          'is_demo', s.is_demo,
          'active', s.active,
          'total', app_private.student_total(s.id),
          'card_size', v_card_size,
          'card_status', coalesce(lc.status, 'active'),
          'reward_ready', (app_private.student_total(s.id) >= v_card_size and coalesce(lc.status, 'active') = 'active'),
          'reward_collected', (coalesce(lc.status, 'active') = 'reward_collected'),
          'session_earned', case when p_session_id is null then null else app_private.session_earned(s.id, p_session_id) end,
          'session_award', case when p_session_id is null then null else (
            select jsonb_build_object('label', sa.label, 'recorded_by', sa.recorded_by, 'created_at', sa.created_at)
            from app_private.session_active_award(s.id, p_session_id) sa
          ) end
        ) as j,
        case when lower(s.student_code) = q then 0
             when lower(s.student_code) like q || '%' then 1
             when lower(s.full_name) like q || '%' then 2 else 3 end as rank,
        lower(s.full_name) as name
      from public.students s
      left join public.loyalty_cards lc on lc.student_id = s.id and lc.status <> 'archived'
      where (s.active or v.role = 'operations')
        and (p_session_id is null or s.is_demo = v_session.is_demo)
        and (lower(s.student_code) like '%' || q || '%' or lower(s.full_name) like '%' || q || '%')
      order by rank, name
      limit 25
    ) r
  ), '[]'::jsonb);
end $$;

create or replace function public.student_card(p_session_id uuid, p_student_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_session public.sessions := app_private.session_for(v, p_session_id);
  v_student public.students;
  v_policy public.policies := app_private.active_policy();
  v_card public.loyalty_cards;
  v_card_size int := coalesce(v_policy.card_size, 6);
  v_total int;
  v_session_award record;
begin
  select * into v_student from public.students where id = p_student_id;
  if not found then perform app_private.fail('That member is not on the roster.', 'not_found'); end if;
  v_card := app_private.ensure_current_card(v_student.id);
  v_total := app_private.card_total(v_student.id, v_card.id);
  select * into v_session_award from app_private.session_active_award(v_student.id, v_session.id);

  return jsonb_build_object(
    'student', jsonb_build_object(
      'id', v_student.id,
      'student_code', v_student.student_code,
      'full_name', v_student.full_name,
      'card_issued_on', coalesce(v_card.issued_on, v_student.card_issued_on),
      'is_demo', v_student.is_demo,
      'active', v_student.active
    ),
    'card', app_private.card_summary_json(v_student, v_card, v_card_size),
    'session', jsonb_build_object(
      'id', v_session.id,
      'title', v_session.title,
      'session_date', v_session.session_date,
      'track_slug', v_session.track_slug,
      'session_kind', v_session.session_kind,
      'is_demo', v_session.is_demo,
      'status', v_session.status
    ),
    'total', v_total,
    'session_earned', app_private.session_earned(v_student.id, v_session.id),
    'session_award', case when v_session_award.entry_id is null then null else jsonb_build_object(
      'entry_id', v_session_award.entry_id,
      'activity_id', v_session_award.activity_id,
      'label', v_session_award.label,
      'recorded_by', v_session_award.recorded_by,
      'created_at', v_session_award.created_at
    ) end,
    'card_size', v_card_size,
    'policy_status', v_policy.status,
    'activities', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', a.id,
        'activity_id', a.id,
        'category', a.category,
        'label', a.title,
        'title', a.title,
        'description', a.description,
        'track_slug', a.track_slug,
        'week_number', a.week_number,
        'due_date', a.due_date,
        'challenge_slot', a.challenge_slot,
        'stamps', 1,
        'blocked_reason', app_private.activity_ineligible_reason(v_student, v_session, a, v_card, v_policy)
      ) order by
        case a.category when 'weekly_assignment' then 1 when 'datacamp_challenge' then 2 else 3 end,
        a.week_number nulls last, a.challenge_slot nulls last, a.title)
      from public.activity_sessions aslink
      join public.activities a on a.id = aslink.activity_id
      where aslink.session_id = v_session.id
        and a.active = true
        and a.skipped = false
        and a.is_demo = v_session.is_demo
    ), '[]'::jsonb),
    'awards', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', a.id,
        'label', a.label,
        'description', a.description,
        'stamps', a.stamps,
        'duplicate_rule', a.duplicate_rule,
        'blocked_reason', app_private.ineligible_reason(v_student, v_session, a, v_policy)
      ) order by a.sort_order, a.label)
      from public.award_types a where a.policy_id = v_policy.id
    ), '[]'::jsonb),
    'entries', coalesce((
      select jsonb_agg(app_private.entry_json(l) || jsonb_build_object(
        'corrected', exists (select 1 from public.ledger c where c.corrects_id = l.id),
        'can_undo', l.kind = 'award' and not exists (select 1 from public.ledger c where c.corrects_id = l.id),
        'can_correct', l.kind = 'award' and l.activity_id is not null and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
      ) order by l.created_at desc, l.id desc)
      from public.ledger l
      where l.student_id = v_student.id and l.session_id = v_session.id
    ), '[]'::jsonb)
  );
end $$;

create or replace function public.award_activity(
  p_request_id uuid,
  p_session_id uuid,
  p_student_id uuid,
  p_activity_id uuid
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_existing public.ledger;
  v_session public.sessions;
  v_student public.students;
  v_activity public.activities;
  v_policy public.policies;
  v_card public.loyalty_cards;
  v_award_type_id uuid;
  v_reason text;
  v_total int;
  v_late boolean;
  v_entry public.ledger;
begin
  if p_request_id is null then perform app_private.fail('Missing request id.'); end if;
  perform app_private.lock_student(p_student_id);

  select * into v_existing from public.ledger where request_id = p_request_id;
  if found then
    if v_existing.kind <> 'award' or v_existing.student_id <> p_student_id or v_existing.activity_id is distinct from p_activity_id then
      perform app_private.fail('This request id was already used for a different action.', 'conflict');
    end if;
    return app_private.entry_json(v_existing, true);
  end if;

  v_session := app_private.session_for(v, p_session_id);
  select * into v_student from public.students where id = p_student_id;
  if not found then perform app_private.fail('That member is not on the roster.', 'not_found'); end if;
  select * into v_activity from public.activities where id = p_activity_id;
  if not found then perform app_private.fail('That activity no longer exists.', 'not_found'); end if;

  v_policy := app_private.active_policy();
  v_card := app_private.ensure_current_card(p_student_id);
  v_reason := app_private.activity_ineligible_reason(v_student, v_session, v_activity, v_card, v_policy);
  if v_reason is not null then perform app_private.fail(v_reason, 'not_eligible'); end if;

  v_award_type_id := app_private.award_type_for_category(v_policy.id, v_activity.category);
  if v_award_type_id is null then
    select id into v_award_type_id from public.award_types where policy_id = v_policy.id order by sort_order limit 1;
  end if;

  v_total := app_private.card_total(p_student_id, v_card.id);
  v_late := ((now() at time zone 'Africa/Cairo')::date > v_session.session_date);

  insert into public.ledger (
    request_id, student_id, card_id, kind, stamps, balance_after,
    session_id, award_type_id, policy_id, activity_id, activity_category, cycle_id,
    is_late_entry, label, created_by
  ) values (
    p_request_id, p_student_id, v_card.id, 'award', 1, v_total + 1,
    p_session_id, v_award_type_id, v_policy.id, v_activity.id, v_activity.category, v_activity.cycle_id,
    v_late, v_activity.title, v.user_id
  )
  returning * into v_entry;

  return app_private.entry_json(v_entry, false);
end $$;

create or replace function public.award_stamp(p_request_id uuid, p_session_id uuid, p_student_id uuid, p_award_type_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_existing public.ledger;
  v_session public.sessions;
  v_student public.students;
  v_type public.award_types;
  v_policy public.policies;
  v_card public.loyalty_cards;
  v_reason text;
  v_total int;
  v_late boolean;
  v_entry public.ledger;
begin
  if p_request_id is null then perform app_private.fail('Missing request id.'); end if;
  perform app_private.lock_student(p_student_id);
  select * into v_existing from public.ledger where request_id = p_request_id;
  if found then
    if v_existing.kind <> 'award' or v_existing.student_id <> p_student_id or v_existing.award_type_id <> p_award_type_id then
      perform app_private.fail('This request id was already used for a different action.', 'conflict');
    end if;
    return app_private.entry_json(v_existing, true);
  end if;

  v_session := app_private.session_for(v, p_session_id);
  select * into v_student from public.students where id = p_student_id;
  if not found then perform app_private.fail('That member is not on the roster.', 'not_found'); end if;
  select * into v_type from public.award_types where id = p_award_type_id;
  if not found then perform app_private.fail('That award is not part of the current rules.', 'not_found'); end if;
  v_policy := app_private.active_policy();
  v_card := app_private.ensure_current_card(p_student_id);
  v_reason := app_private.ineligible_reason(v_student, v_session, v_type, v_policy);
  if v_reason is not null then perform app_private.fail(v_reason, 'not_eligible'); end if;

  v_total := app_private.card_total(p_student_id, v_card.id);
  v_late := ((now() at time zone 'Africa/Cairo')::date > v_session.session_date);

  insert into public.ledger (
    request_id, student_id, card_id, kind, stamps, balance_after,
    session_id, award_type_id, policy_id, cycle_id, is_late_entry, label, created_by
  ) values (
    p_request_id, p_student_id, v_card.id, 'award', v_type.stamps, v_total + v_type.stamps,
    p_session_id, v_type.id, v_policy.id, v_session.cycle_id, v_late, v_type.label, v.user_id
  )
  returning * into v_entry;
  return app_private.entry_json(v_entry, false);
end $$;

create or replace function public.undo_entry(p_request_id uuid, p_entry_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_target public.ledger;
  v_existing public.ledger;
  v_card public.loyalty_cards;
  v_total int;
  v_entry public.ledger;
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  select * into v_target from public.ledger where id = p_entry_id;
  if not found then perform app_private.fail('That history entry does not exist.', 'not_found'); end if;
  perform app_private.lock_student(v_target.student_id);
  select * into v_existing from public.ledger where request_id = p_request_id;
  if found then
    if v_existing.kind <> 'correction' or v_existing.corrects_id <> p_entry_id then
      perform app_private.fail('This request id was already used for a different action.', 'conflict');
    end if;
    return app_private.entry_json(v_existing, true);
  end if;
  if length(v_reason) = 0 then perform app_private.fail('Give a reason for the correction.'); end if;
  if v_target.kind = 'correction' then perform app_private.fail('A correction cannot be undone. Record a new award instead.'); end if;
  if v_target.kind = 'opening_balance' and v.role <> 'operations' then
    perform app_private.fail('Only operations staff can correct an opening balance.', 'forbidden', '42501');
  end if;
  if v_target.kind = 'award' then perform app_private.session_for(v, v_target.session_id); end if;
  if exists (select 1 from public.ledger where corrects_id = p_entry_id) then
    perform app_private.fail('This entry was already corrected.', 'conflict');
  end if;

  if v_target.card_id is not null then
    select * into v_card from public.loyalty_cards where id = v_target.card_id;
    if v_card.status = 'reward_collected' then
      perform app_private.fail('Cannot modify stamps on a card whose reward has already been collected.', 'conflict');
    end if;
    v_total := app_private.card_total(v_target.student_id, v_target.card_id);
  else
    v_total := app_private.student_total(v_target.student_id);
  end if;

  insert into public.ledger (
    request_id, student_id, card_id, kind, stamps, balance_after,
    session_id, policy_id, cycle_id, label, corrects_id, reason, created_by
  ) values (
    p_request_id, v_target.student_id, v_target.card_id, 'correction', -v_target.stamps, v_total - v_target.stamps,
    v_target.session_id, v_target.policy_id, v_target.cycle_id, 'Undo: ' || v_target.label, v_target.id, v_reason, v.user_id
  )
  returning * into v_entry;
  return app_private.entry_json(v_entry, false);
end $$;

create or replace function public.correct_award(
  p_request_id uuid,
  p_entry_id uuid,
  p_new_activity_id uuid,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_target public.ledger;
  v_existing public.ledger;
  v_session public.sessions;
  v_student public.students;
  v_card public.loyalty_cards;
  v_new_activity public.activities;
  v_policy public.policies;
  v_award_type_id uuid;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_dup record;
  v_total_before int;
  v_corr_id uuid := gen_random_uuid();
  v_corr_entry public.ledger;
  v_new_entry public.ledger;
  v_late boolean;
begin
  if p_request_id is null then perform app_private.fail('Missing request id.'); end if;
  select * into v_target from public.ledger where id = p_entry_id;
  if not found then perform app_private.fail('That stamp entry does not exist.', 'not_found'); end if;
  perform app_private.lock_student(v_target.student_id);

  -- Idempotency check on replacement request_id
  select * into v_existing from public.ledger where request_id = p_request_id;
  if found then
    if v_existing.replaces_entry_id is distinct from p_entry_id or v_existing.activity_id is distinct from p_new_activity_id then
      perform app_private.fail('This request id was already used for a different action.', 'conflict');
    end if;
    return app_private.entry_json(v_existing, true);
  end if;

  if length(v_reason) = 0 then perform app_private.fail('Enter a reason for changing the activity.'); end if;
  if v_target.kind <> 'award' then perform app_private.fail('Only stamp awards can be replaced.'); end if;
  v_session := app_private.session_for(v, v_target.session_id);
  if exists (select 1 from public.ledger where corrects_id = p_entry_id) then
    perform app_private.fail('This stamp entry was already corrected.', 'conflict');
  end if;
  if v_target.activity_id = p_new_activity_id then
    perform app_private.fail('Choose a different activity to replace the recorded one.');
  end if;

  select * into v_student from public.students where id = v_target.student_id;
  select * into v_new_activity from public.activities where id = p_new_activity_id;
  if not found then perform app_private.fail('The replacement activity no longer exists.', 'not_found'); end if;
  if not v_new_activity.active or v_new_activity.skipped or v_new_activity.is_demo <> v_session.is_demo then
    perform app_private.fail('The replacement activity is not available for this session.', 'not_eligible');
  end if;
  if not exists (select 1 from public.activity_sessions where activity_id = p_new_activity_id and session_id = v_session.id) then
    perform app_private.fail('The replacement activity is not linked to this session.', 'not_eligible');
  end if;

  v_card := app_private.ensure_current_card(v_student.id);
  if v_card.status <> 'active' then
    perform app_private.fail('Cannot modify a card whose reward has already been collected.', 'conflict');
  end if;

  -- Verify replacement activity wasn't already credited elsewhere or DataCamp slot duplicated
  if exists (
    select 1 from public.ledger l
    where l.kind = 'award' and l.student_id = v_student.id and l.activity_id = p_new_activity_id
      and l.id <> p_entry_id
      and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
  ) then
    perform app_private.fail(format('Already credited "%s".', v_new_activity.title), 'not_eligible');
  end if;

  if v_new_activity.category = 'datacamp_challenge' then
    select l.id, s.title as session_title into v_dup
    from public.ledger l
    join public.activities a on a.id = l.activity_id
    left join public.sessions s on s.id = l.session_id
    where l.kind = 'award' and l.student_id = v_student.id and l.id <> p_entry_id
      and a.cycle_id = v_new_activity.cycle_id and a.category = 'datacamp_challenge'
      and a.challenge_slot = v_new_activity.challenge_slot
      and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
    limit 1;
    if found then
      perform app_private.fail(format('DataCamp Challenge %s was already earned in %s.',
        v_new_activity.challenge_slot, coalesce(v_dup.session_title, 'another session')), 'not_eligible');
    end if;
  end if;

  v_policy := app_private.active_policy();
  v_award_type_id := app_private.award_type_for_category(v_policy.id, v_new_activity.category);
  if v_award_type_id is null then
    select id into v_award_type_id from public.award_types where policy_id = v_policy.id order by sort_order limit 1;
  end if;

  v_total_before := app_private.card_total(v_student.id, coalesce(v_target.card_id, v_card.id));
  v_late := ((now() at time zone 'Africa/Cairo')::date > v_session.session_date);

  -- 1) Reversal row preserving original award
  insert into public.ledger (
    request_id, student_id, card_id, kind, stamps, balance_after,
    session_id, policy_id, cycle_id, label, corrects_id, reason, created_by
  ) values (
    v_corr_id, v_student.id, coalesce(v_target.card_id, v_card.id), 'correction', -v_target.stamps, v_total_before - v_target.stamps,
    v_target.session_id, v_target.policy_id, v_target.cycle_id,
    'Corrected: ' || v_target.label, v_target.id, v_reason, v.user_id
  )
  returning * into v_corr_entry;

  -- 2) Replacement award row leaving correct net total
  insert into public.ledger (
    request_id, student_id, card_id, kind, stamps, balance_after,
    session_id, award_type_id, policy_id, activity_id, activity_category, cycle_id,
    is_late_entry, replaces_entry_id, label, reason, created_by
  ) values (
    p_request_id, v_student.id, coalesce(v_target.card_id, v_card.id), 'award', 1, (v_total_before - v_target.stamps) + 1,
    v_target.session_id, v_award_type_id, v_policy.id, v_new_activity.id, v_new_activity.category, v_new_activity.cycle_id,
    v_late, v_target.id, v_new_activity.title, v_reason, v.user_id
  )
  returning * into v_new_entry;

  perform app_private.audit(v.user_id, 'award.correct', jsonb_build_object(
    'student_id', v_student.id,
    'old_entry_id', v_target.id,
    'correction_entry_id', v_corr_entry.id,
    'new_entry_id', v_new_entry.id,
    'new_activity_id', v_new_activity.id
  ));

  return app_private.entry_json(v_new_entry, false);
end $$;

create or replace function public.request_status(p_request_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_entry public.ledger;
  v_coll record;
begin
  select * into v_entry from public.ledger where request_id = p_request_id;
  if found then
    if v_entry.created_by <> v.user_id and v.role <> 'operations' then
      perform app_private.fail('This request belongs to another staff member.', 'forbidden', '42501');
    end if;
    return app_private.entry_json(v_entry, true);
  end if;

  select rc.*, s.student_code, s.full_name, st.display_name as collected_by_name
    into v_coll
  from public.reward_collections rc
  join public.students s on s.id = rc.student_id
  join public.staff st on st.user_id = rc.collected_by
  where rc.request_id = p_request_id;
  if found then
    if v_coll.collected_by <> v.user_id and v.role <> 'operations' then
      perform app_private.fail('This request belongs to another staff member.', 'forbidden', '42501');
    end if;
    return jsonb_build_object(
      'request_id', v_coll.request_id,
      'collection_id', v_coll.id,
      'kind', 'reward_collection',
      'student_id', v_coll.student_id,
      'student_code', v_coll.student_code,
      'student_name', v_coll.full_name,
      'card_id', v_coll.card_id,
      'reward_description', v_coll.reward_description,
      'stamps_at_collection', v_coll.stamps_at_collection,
      'collected_at', v_coll.collected_at,
      'collected_by_name', v_coll.collected_by_name,
      'replayed', true
    );
  end if;
  return null;
end $$;

-- ───────────────────────── 5. OPERATIONS: MEMBERS, OPENING BALANCES, CARDS & REWARDS ─────────────────────────

create or replace function public.record_opening_balance_v2(
  p_request_id uuid,
  p_student_id uuid,
  p_stamps int,
  p_verified_on date,
  p_note text,
  p_card_issued_on date default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_existing public.ledger;
  v_card public.loyalty_cards;
  v_total int;
  v_entry public.ledger;
begin
  perform app_private.lock_student(p_student_id);
  select * into v_existing from public.ledger where request_id = p_request_id;
  if found then
    if v_existing.kind <> 'opening_balance' or v_existing.student_id <> p_student_id then
      perform app_private.fail('This request id was already used for a different action.', 'conflict');
    end if;
    return app_private.entry_json(v_existing, true);
  end if;
  if not exists (select 1 from public.students where id = p_student_id) then
    perform app_private.fail('That member is not on the roster.', 'not_found');
  end if;
  if p_stamps is null or p_stamps < 0 or p_stamps > 6 then
    perform app_private.fail('Verified stamps on a loyalty card must be between 0 and 6.');
  end if;
  if p_verified_on is null or p_verified_on > (now() at time zone 'Africa/Cairo')::date then
    perform app_private.fail('Enter the date the physical card was checked (not in the future).');
  end if;
  if p_card_issued_on is not null and p_card_issued_on > (now() at time zone 'Africa/Cairo')::date then
    perform app_private.fail('Original card issue date cannot be in the future.');
  end if;
  if length(btrim(coalesce(p_note, ''))) = 0 then
    perform app_private.fail('Add a note describing how the physical card was verified.');
  end if;

  select * into v_existing from public.ledger l
  where l.student_id = p_student_id and l.kind = 'opening_balance'
    and not exists (select 1 from public.ledger c where c.corrects_id = l.id);
  if found then
    perform app_private.fail(format('An opening balance of %s was already recorded on %s. Correct it first if it is wrong.',
      v_existing.stamps, to_char(v_existing.verified_on, 'DD Mon YYYY')), 'conflict');
  end if;

  if p_card_issued_on is not null then
    update public.students set card_issued_on = coalesce(card_issued_on, p_card_issued_on), updated_at = now()
    where id = p_student_id;
    update public.loyalty_cards set issued_on = coalesce(issued_on, p_card_issued_on)
    where student_id = p_student_id and card_number = 1;
  end if;

  v_card := app_private.ensure_current_card(p_student_id);
  v_total := app_private.card_total(p_student_id, v_card.id);

  insert into public.ledger (
    request_id, student_id, card_id, kind, stamps, balance_after, cycle_id,
    label, note, verified_on, created_by
  ) values (
    p_request_id, p_student_id, v_card.id, 'opening_balance', p_stamps, v_total + p_stamps, v_card.cycle_id,
    'Verified opening balance from physical card', btrim(p_note), p_verified_on, v.user_id
  )
  returning * into v_entry;

  return app_private.entry_json(v_entry, false);
end $$;

create or replace function public.record_opening_balance(
  p_request_id uuid, p_student_id uuid, p_stamps int, p_verified_on date, p_note text
) returns jsonb
language sql security definer set search_path = public, pg_temp as $$
  select public.record_opening_balance_v2(p_request_id, p_student_id, p_stamps, p_verified_on, p_note, null)
$$;

create or replace function public.save_student_v2(
  p_student_id uuid,
  p_student_code text,
  p_full_name text,
  p_active boolean,
  p_card_issued_on date default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_code text := btrim(coalesce(p_student_code, ''));
  v_name text := regexp_replace(btrim(coalesce(p_full_name, '')), '\s+', ' ', 'g');
  v_row public.students;
  v_card public.loyalty_cards;
begin
  if v_code !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$' or upper(v_code) like 'DEMO-%' then
    perform app_private.fail('Member IDs use letters, digits, dot, dash or slash (up to 40). DEMO- is reserved.');
  end if;
  if length(v_name) = 0 then perform app_private.fail('Enter the member''s name.'); end if;
  if p_card_issued_on is not null and p_card_issued_on > (now() at time zone 'Africa/Cairo')::date then
    perform app_private.fail('Card issue date cannot be in the future.');
  end if;
  if exists (select 1 from public.students where student_code = v_code and id is distinct from p_student_id) then
    perform app_private.fail('Another member already has ID ' || v_code || '.', 'conflict');
  end if;

  if p_student_id is null then
    insert into public.students (student_code, full_name, active, card_issued_on)
    values (v_code, v_name, coalesce(p_active, true), p_card_issued_on)
    returning * into v_row;
  else
    update public.students
    set student_code = v_code,
        full_name = v_name,
        active = coalesce(p_active, active),
        card_issued_on = coalesce(p_card_issued_on, card_issued_on),
        updated_at = now()
    where id = p_student_id
    returning * into v_row;
    if not found then perform app_private.fail('That member is not on the roster.', 'not_found'); end if;
    if p_card_issued_on is not null then
      update public.loyalty_cards set issued_on = p_card_issued_on
      where student_id = v_row.id and status = 'active';
    end if;
  end if;

  v_card := app_private.ensure_current_card(v_row.id);
  perform app_private.audit(v.user_id, case when p_student_id is null then 'student.add' else 'student.update' end,
    jsonb_build_object('student_id', v_row.id, 'student_code', v_row.student_code, 'active', v_row.active));
  return jsonb_build_object(
    'id', v_row.id,
    'student_code', v_row.student_code,
    'full_name', v_row.full_name,
    'active', v_row.active,
    'card_issued_on', coalesce(v_card.issued_on, v_row.card_issued_on),
    'card_id', v_card.id
  );
end $$;

create or replace function public.save_student(p_student_id uuid, p_student_code text, p_full_name text, p_active boolean) returns jsonb
language sql security definer set search_path = public, pg_temp as $$
  select public.save_student_v2(p_student_id, p_student_code, p_full_name, p_active, null)
$$;

create or replace function app_private.roster_rows_v2(p_rows jsonb) returns table (
  row_no int, student_code text, full_name text, card_issued_on date, status text, problem text, current_name text, existing_total int, has_opening_balance boolean
)
language sql stable security definer set search_path = public, pg_temp as $$
  with r as (
    select ord::int as row_no,
           btrim(coalesce(x ->> 'student_code', '')) as code,
           regexp_replace(btrim(coalesce(x ->> 'full_name', '')), '\s+', ' ', 'g') as name,
           case when btrim(coalesce(x ->> 'card_issued_on', '')) ~ '^\d{4}-\d{2}-\d{2}$'
                then (btrim(x ->> 'card_issued_on'))::date else null end as issued_on,
           btrim(coalesce(x ->> 'card_issued_on', '')) as raw_issued_on
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) with ordinality as t(x, ord)
  ), d as (select code, count(*) as n from r group by code)
  select r.row_no, r.code, r.name, r.issued_on,
    case when r.code = '' or r.name = '' or r.code !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$' or upper(r.code) like 'DEMO-%'
              or (r.raw_issued_on <> '' and r.issued_on is null) then 'invalid'
         when d.n > 1 then 'duplicate'
         when s.id is null then 'new'
         when s.full_name = r.name and s.active and (r.issued_on is null or s.card_issued_on is not distinct from r.issued_on) then 'unchanged'
         else 'update' end,
    case when r.code = '' then 'Missing member ID'
         when r.name = '' then 'Missing name'
         when upper(r.code) like 'DEMO-%' then 'DEMO- IDs are reserved for demo data'
         when r.code !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$' then 'ID has unsupported characters'
         when r.raw_issued_on <> '' and r.issued_on is null then 'Card issue date must be YYYY-MM-DD'
         when d.n > 1 then format('ID %s appears %s times in this file', r.code, d.n) end,
    s.full_name,
    case when s.id is null then null else app_private.student_total(s.id) end,
    coalesce(exists (select 1 from public.ledger l where l.student_id = s.id and l.kind = 'opening_balance'
                     and not exists (select 1 from public.ledger c where c.corrects_id = l.id)), false)
  from r join d on d.code = r.code left join public.students s on s.student_code = r.code
  order by r.row_no
$$;

create or replace function public.preview_roster(p_rows jsonb) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 5000 then
    perform app_private.fail('Send between 1 and 5000 roster rows.');
  end if;
  return coalesce((select jsonb_agg(to_jsonb(r) order by r.row_no) from app_private.roster_rows_v2(p_rows) r), '[]'::jsonb);
end $$;

create or replace function public.import_roster(p_rows jsonb, p_file_name text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_bad int;
  v_new int;
  v_updated int;
  v_unchanged int;
  v_rec record;
begin
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 or jsonb_array_length(p_rows) > 5000 then
    perform app_private.fail('Send between 1 and 5000 roster rows.');
  end if;
  create temp table _roster on commit drop as select * from app_private.roster_rows_v2(p_rows);
  select count(*) into v_bad from _roster where status in ('invalid', 'duplicate');
  if v_bad > 0 then
    perform app_private.fail(format('%s row(s) have duplicate or invalid IDs. Fix the file and preview again.', v_bad));
  end if;
  select count(*) filter (where status = 'new'), count(*) filter (where status = 'update'), count(*) filter (where status = 'unchanged')
    into v_new, v_updated, v_unchanged from _roster;

  insert into public.students (student_code, full_name, card_issued_on)
    select r.student_code, r.full_name, r.card_issued_on from _roster r where r.status = 'new';
  update public.students s
    set full_name = r.full_name,
        active = true,
        card_issued_on = coalesce(r.card_issued_on, s.card_issued_on),
        updated_at = now()
    from _roster r where r.status = 'update' and s.student_code = r.student_code;

  for v_rec in select s.id, r.card_issued_on from _roster r join public.students s on s.student_code = r.student_code loop
    perform app_private.ensure_current_card(v_rec.id);
    if v_rec.card_issued_on is not null then
      update public.loyalty_cards set issued_on = coalesce(issued_on, v_rec.card_issued_on)
      where student_id = v_rec.id and card_number = 1;
    end if;
  end loop;

  perform app_private.audit(v.user_id, 'roster.import', jsonb_build_object('file', p_file_name,
    'new', v_new, 'updated', v_updated, 'unchanged', v_unchanged));
  return jsonb_build_object('new', v_new, 'updated', v_updated, 'unchanged', v_unchanged);
end $$;

create or replace function public.list_students_v2(
  p_query text,
  p_include_inactive boolean,
  p_include_demo boolean default false
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  q text := lower(btrim(coalesce(p_query, '')));
  v_policy public.policies := app_private.active_policy();
  v_card_size int := coalesce(v_policy.card_size, 6);
begin
  perform app_private.me(array['operations']);
  return coalesce((
    select jsonb_agg(j order by n) from (
      select jsonb_build_object(
        'id', s.id,
        'student_code', s.student_code,
        'full_name', s.full_name,
        'card_issued_on', coalesce(lc.issued_on, s.card_issued_on),
        'is_demo', s.is_demo,
        'active', s.active,
        'card_id', lc.id,
        'card_number', coalesce(lc.card_number, 1),
        'card_status', coalesce(lc.status, 'active'),
        'card_size', v_card_size,
        'total', app_private.student_total(s.id),
        'reward_ready', (app_private.student_total(s.id) >= v_card_size and coalesce(lc.status, 'active') = 'active'),
        'reward_collected', (coalesce(lc.status, 'active') = 'reward_collected')
      ) as j, lower(s.full_name) as n
      from public.students s
      left join public.loyalty_cards lc on lc.student_id = s.id and lc.status <> 'archived'
      where (coalesce(p_include_inactive, false) or s.active)
        and (coalesce(p_include_demo, false) or not s.is_demo)
        and (q = '' or lower(s.student_code) like '%' || q || '%' or lower(s.full_name) like '%' || q || '%')
      order by lower(s.full_name)
      limit 250
    ) x
  ), '[]'::jsonb);
end $$;

create or replace function public.list_students(p_query text, p_include_inactive boolean) returns jsonb
language sql security definer set search_path = public, pg_temp as $$
  select public.list_students_v2(p_query, p_include_inactive, true)
$$;

create or replace function public.student_history(p_student_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_student public.students;
  v_card public.loyalty_cards;
  v_policy public.policies := app_private.active_policy();
  v_card_size int := coalesce(v_policy.card_size, 6);
  v_total int;
begin
  select * into v_student from public.students where id = p_student_id;
  if not found then perform app_private.fail('That member is not on the roster.', 'not_found'); end if;
  v_card := app_private.ensure_current_card(v_student.id);
  v_total := app_private.card_total(v_student.id, v_card.id);

  return jsonb_build_object(
    'student', jsonb_build_object(
      'id', v_student.id,
      'student_code', v_student.student_code,
      'full_name', v_student.full_name,
      'card_issued_on', coalesce(v_card.issued_on, v_student.card_issued_on),
      'is_demo', v_student.is_demo,
      'active', v_student.active
    ),
    'card', app_private.card_summary_json(v_student, v_card, v_card_size),
    'past_cards', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', lc.id,
        'card_number', lc.card_number,
        'issued_on', lc.issued_on,
        'status', lc.status,
        'collection', (
          select jsonb_build_object(
            'reward_description', rc.reward_description,
            'stamps_at_collection', rc.stamps_at_collection,
            'collected_at', rc.collected_at,
            'collected_by_name', st.display_name
          )
          from public.reward_collections rc
          join public.staff st on st.user_id = rc.collected_by
          where rc.card_id = lc.id
        )
      ) order by lc.card_number desc)
      from public.loyalty_cards lc
      where lc.student_id = v_student.id and lc.status = 'archived'
    ), '[]'::jsonb),
    'total', v_total,
    'lifetime_total', coalesce((select sum(stamps)::int from public.ledger where student_id = v_student.id), 0),
    'breakdown', (select jsonb_build_object(
      'opening_balance', coalesce(sum(stamps) filter (where kind = 'opening_balance'), 0),
      'awards', coalesce(sum(stamps) filter (where kind = 'award'), 0),
      'corrections', coalesce(sum(stamps) filter (where kind = 'correction'), 0))
      from public.ledger
      where student_id = v_student.id and (card_id = v_card.id or (v_card.card_number = 1 and card_id is null))
    ),
    'entries', coalesce((
      select jsonb_agg(app_private.entry_json(l) || jsonb_build_object(
        'session_title', s.title, 'session_date', s.session_date, 'note', l.note, 'verified_on', l.verified_on,
        'corrected', exists (select 1 from public.ledger c where c.corrects_id = l.id))
        order by l.created_at, l.id)
      from public.ledger l left join public.sessions s on s.id = l.session_id
      where l.student_id = v_student.id
    ), '[]'::jsonb)
  );
end $$;

create or replace function public.collect_reward(
  p_request_id uuid,
  p_student_id uuid,
  p_card_id uuid,
  p_reward_description text
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_existing record;
  v_student public.students;
  v_card public.loyalty_cards;
  v_total int;
  v_desc text := btrim(coalesce(p_reward_description, ''));
  v_coll public.reward_collections;
begin
  if p_request_id is null then perform app_private.fail('Missing request id.'); end if;
  perform app_private.lock_student(p_student_id);

  select rc.*, s.student_code, s.full_name, st.display_name as collected_by_name
    into v_existing
  from public.reward_collections rc
  join public.students s on s.id = rc.student_id
  join public.staff st on st.user_id = rc.collected_by
  where rc.request_id = p_request_id;
  if found then
    if v_existing.student_id <> p_student_id or (p_card_id is not null and v_existing.card_id <> p_card_id) then
      perform app_private.fail('This request id was already used for a different reward collection.', 'conflict');
    end if;
    return jsonb_build_object(
      'request_id', v_existing.request_id,
      'collection_id', v_existing.id,
      'student_id', v_existing.student_id,
      'student_code', v_existing.student_code,
      'student_name', v_existing.full_name,
      'card_id', v_existing.card_id,
      'reward_description', v_existing.reward_description,
      'stamps_at_collection', v_existing.stamps_at_collection,
      'collected_at', v_existing.collected_at,
      'collected_by_name', v_existing.collected_by_name,
      'replayed', true
    );
  end if;

  if length(v_desc) = 0 then perform app_private.fail('Describe the reward collected by the member.'); end if;
  select * into v_student from public.students where id = p_student_id;
  if not found then perform app_private.fail('That member is not on the roster.', 'not_found'); end if;

  if p_card_id is not null then
    select * into v_card from public.loyalty_cards where id = p_card_id and student_id = p_student_id;
  else
    v_card := app_private.ensure_current_card(p_student_id);
  end if;
  if not found or v_card.id is null then perform app_private.fail('Loyalty card not found.', 'not_found'); end if;

  if v_card.status = 'reward_collected' or exists (select 1 from public.reward_collections where card_id = v_card.id) then
    perform app_private.fail('Reward already collected for this card.', 'conflict');
  end if;
  if v_card.status <> 'active' then
    perform app_private.fail('Cannot collect reward on an archived card.', 'conflict');
  end if;

  v_total := app_private.card_total(p_student_id, v_card.id);
  if v_total < 6 then
    perform app_private.fail(format('Reward not ready yet: %s of 6 stamps earned.', v_total), 'not_eligible');
  end if;

  insert into public.reward_collections (request_id, card_id, student_id, reward_description, stamps_at_collection, collected_by)
  values (p_request_id, v_card.id, p_student_id, v_desc, v_total, v.user_id)
  returning * into v_coll;

  update public.loyalty_cards set status = 'reward_collected' where id = v_card.id;

  perform app_private.audit(v.user_id, 'reward.collect', jsonb_build_object(
    'collection_id', v_coll.id,
    'card_id', v_card.id,
    'student_id', p_student_id,
    'stamps_at_collection', v_total,
    'reward_description', v_desc
  ));

  return jsonb_build_object(
    'request_id', v_coll.request_id,
    'collection_id', v_coll.id,
    'student_id', p_student_id,
    'student_code', v_student.student_code,
    'student_name', v_student.full_name,
    'card_id', v_card.id,
    'reward_description', v_coll.reward_description,
    'stamps_at_collection', v_coll.stamps_at_collection,
    'collected_at', v_coll.collected_at,
    'collected_by_name', v.display_name,
    'replayed', false
  );
end $$;

create or replace function public.issue_new_card(p_student_id uuid, p_issued_on date default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_student public.students;
  v_prev public.loyalty_cards;
  v_cycle public.chapter_cycles := app_private.active_cycle();
  v_next_num int;
  v_new public.loyalty_cards;
  v_date date := coalesce(p_issued_on, (now() at time zone 'Africa/Cairo')::date);
begin
  perform app_private.lock_student(p_student_id);
  select * into v_student from public.students where id = p_student_id;
  if not found then perform app_private.fail('That member is not on the roster.', 'not_found'); end if;
  if v_date > (now() at time zone 'Africa/Cairo')::date then
    perform app_private.fail('Issue date cannot be in the future.');
  end if;

  select * into v_prev from public.loyalty_cards where student_id = p_student_id and status <> 'archived' order by card_number desc limit 1;
  if found and v_prev.status <> 'reward_collected' then
    perform app_private.fail('Record reward collection for the current card before issuing a new card.', 'conflict');
  end if;

  if found then
    update public.loyalty_cards set status = 'archived' where id = v_prev.id;
  end if;
  select coalesce(max(card_number), 0) + 1 into v_next_num from public.loyalty_cards where student_id = p_student_id;

  insert into public.loyalty_cards (student_id, card_number, cycle_id, issued_on, status, created_by)
  values (p_student_id, v_next_num, v_cycle.id, v_date, 'active', v.user_id)
  returning * into v_new;

  perform app_private.audit(v.user_id, 'card.issue', jsonb_build_object(
    'student_id', p_student_id, 'card_id', v_new.id, 'card_number', v_new.card_number, 'issued_on', v_new.issued_on
  ));

  return app_private.card_summary_json(v_student, v_new, 6);
end $$;

-- ───────────────────────── 6. OPERATIONS: ACTIVITIES, EVENTS, DATACAMP, FLAGS ─────────────────────────

create or replace function public.list_cycles() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', c.id, 'slug', c.slug, 'label', c.label,
      'starts_on', c.starts_on, 'ends_on', c.ends_on, 'active', c.active
    ) order by c.active desc, c.starts_on desc)
    from public.chapter_cycles c
  ), '[]'::jsonb);
end $$;

create or replace function public.list_activities(p_cycle_id uuid default null, p_include_demo boolean default false) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_cycle public.chapter_cycles := app_private.active_cycle();
  v_cid uuid := coalesce(p_cycle_id, v_cycle.id);
begin
  perform app_private.me(array['operations']);
  return jsonb_build_object(
    'cycle', to_jsonb(v_cycle),
    'tracks', coalesce((
      select jsonb_agg(jsonb_build_object('slug', slug, 'name', name, 'active', active) order by name)
      from public.track_catalog where active = true
    ), '[]'::jsonb),
    'sessions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', s.id, 'title', s.title, 'session_date', s.session_date,
        'track_slug', s.track_slug, 'session_kind', s.session_kind,
        'is_demo', s.is_demo, 'status', s.status
      ) order by s.session_date desc, s.title)
      from public.sessions s
      where coalesce(p_include_demo, false) or not s.is_demo
    ), '[]'::jsonb),
    'activities', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', a.id,
        'cycle_id', a.cycle_id,
        'category', a.category,
        'title', a.title,
        'description', a.description,
        'track_slug', a.track_slug,
        'track_name', tc.name,
        'week_number', a.week_number,
        'due_date', a.due_date,
        'window_starts_on', a.window_starts_on,
        'window_ends_on', a.window_ends_on,
        'challenge_slot', a.challenge_slot,
        'skipped', a.skipped,
        'is_demo', a.is_demo,
        'active', a.active,
        'sessions', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', s.id, 'title', s.title, 'session_date', s.session_date, 'track_slug', s.track_slug, 'status', s.status
          ) order by s.session_date, s.title)
          from public.activity_sessions aslink
          join public.sessions s on s.id = aslink.session_id
          where aslink.activity_id = a.id
        ), '[]'::jsonb),
        'awards_count', (
          select count(*)::int from public.ledger l
          where l.activity_id = a.id and l.kind = 'award'
            and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
        )
      ) order by a.category, a.track_slug nulls last, a.week_number nulls last, a.challenge_slot nulls last, a.title)
      from public.activities a
      left join public.track_catalog tc on tc.slug = a.track_slug
      where (v_cid is null or a.cycle_id = v_cid)
        and (coalesce(p_include_demo, false) or not a.is_demo)
    ), '[]'::jsonb)
  );
end $$;

create or replace function app_private.sync_activity_sessions(p_activity_id uuid, p_session_ids uuid[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_ids uuid[] := coalesce(p_session_ids, array[]::uuid[]);
  v_sid uuid;
begin
  -- Remove unlinked sessions only if no active ledger award exists for them
  delete from public.activity_sessions aslink
  where aslink.activity_id = p_activity_id
    and not (aslink.session_id = any(v_ids))
    and not exists (
      select 1 from public.ledger l
      where l.activity_id = p_activity_id and l.session_id = aslink.session_id
    );

  foreach v_sid in array v_ids loop
    if not exists (select 1 from public.sessions where id = v_sid) then
      perform app_private.fail('Unknown session ID in linked sessions.', 'not_found');
    end if;
    insert into public.activity_sessions (activity_id, session_id)
    values (p_activity_id, v_sid)
    on conflict do nothing;
  end loop;
end $$;

create or replace function public.save_activity(
  p_activity_id uuid,
  p_cycle_id uuid,
  p_category text,
  p_title text,
  p_description text,
  p_track_slug text,
  p_week_number int,
  p_due_date date,
  p_window_starts_on date,
  p_window_ends_on date,
  p_challenge_slot smallint,
  p_skipped boolean,
  p_active boolean,
  p_is_demo boolean,
  p_session_ids uuid[]
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_cycle public.chapter_cycles := app_private.active_cycle();
  v_cid uuid := coalesce(p_cycle_id, v_cycle.id);
  v_title text := btrim(coalesce(p_title, ''));
  v_row public.activities;
begin
  if p_category not in ('special_event', 'weekly_assignment', 'datacamp_challenge') then
    perform app_private.fail('Invalid activity category.');
  end if;
  if length(v_title) = 0 then perform app_private.fail('Enter an activity title.'); end if;
  if p_category = 'datacamp_challenge' and (p_challenge_slot is null or p_challenge_slot not in (1, 2)) then
    perform app_private.fail('Only DataCamp Challenge 1 and Challenge 2 are allowed per chapter cycle.');
  end if;

  if p_activity_id is not null then
    update public.activities
    set title = v_title,
        description = nullif(btrim(coalesce(p_description, '')), ''),
        track_slug = case when p_category = 'datacamp_challenge' then null else nullif(btrim(coalesce(p_track_slug, '')), '') end,
        week_number = p_week_number,
        due_date = p_due_date,
        window_starts_on = p_window_starts_on,
        window_ends_on = p_window_ends_on,
        skipped = coalesce(p_skipped, skipped),
        active = coalesce(p_active, active),
        updated_at = now()
    where id = p_activity_id
    returning * into v_row;
    if not found then perform app_private.fail('Activity not found.', 'not_found'); end if;
  else
    insert into public.activities (
      cycle_id, category, title, description, track_slug, week_number, due_date,
      window_starts_on, window_ends_on, challenge_slot, skipped, is_demo, active, created_by
    ) values (
      v_cid, p_category, v_title, nullif(btrim(coalesce(p_description, '')), ''),
      case when p_category = 'datacamp_challenge' then null else nullif(btrim(coalesce(p_track_slug, '')), '') end,
      p_week_number, p_due_date, p_window_starts_on, p_window_ends_on,
      case when p_category = 'datacamp_challenge' then p_challenge_slot else null end,
      coalesce(p_skipped, false), coalesce(p_is_demo, false), coalesce(p_active, true), v.user_id
    )
    returning * into v_row;
  end if;

  if p_session_ids is not null then
    perform app_private.sync_activity_sessions(v_row.id, p_session_ids);
  end if;

  perform app_private.audit(v.user_id, 'activity.save', jsonb_build_object(
    'activity_id', v_row.id, 'category', v_row.category, 'title', v_row.title, 'skipped', v_row.skipped
  ));
  return to_jsonb(v_row);
end $$;

create or replace function public.generate_weekly_assignments(
  p_cycle_id uuid,
  p_track_slug text,
  p_weeks jsonb
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_cycle public.chapter_cycles := app_private.active_cycle();
  v_cid uuid := coalesce(p_cycle_id, v_cycle.id);
  v_track text := lower(btrim(coalesce(p_track_slug, '')));
  v_item jsonb;
  v_week int;
  v_title text;
  v_desc text;
  v_due date;
  v_skip boolean;
  v_act_id uuid;
  v_existing public.activities;
  v_sids uuid[];
  v_created int := 0;
  v_updated int := 0;
begin
  if not exists (select 1 from public.track_catalog where slug = v_track and active = true) then
    perform app_private.fail('Choose an active track first.', 'not_found');
  end if;
  if jsonb_typeof(p_weeks) <> 'array' or jsonb_array_length(p_weeks) = 0 then
    perform app_private.fail('Provide at least one week row.');
  end if;

  for v_item in select * from jsonb_array_elements(p_weeks) loop
    v_week := (v_item ->> 'week_number')::int;
    v_title := btrim(coalesce(v_item ->> 'title', ''));
    v_desc := nullif(btrim(coalesce(v_item ->> 'description', '')), '');
    v_due := case when btrim(coalesce(v_item ->> 'due_date', '')) ~ '^\d{4}-\d{2}-\d{2}$' then (v_item ->> 'due_date')::date else null end;
    v_skip := coalesce((v_item ->> 'skipped')::boolean, false);
    v_act_id := case when btrim(coalesce(v_item ->> 'activity_id', '')) ~ '^[0-9a-fA-F-]{36}$' then (v_item ->> 'activity_id')::uuid else null end;
    if v_week is null or v_week < 1 or v_week > 52 then perform app_private.fail('Week number must be between 1 and 52.'); end if;
    if length(v_title) = 0 then v_title := format('Week %s Assignment', v_week); end if;

    v_existing := null;
    if v_act_id is not null then
      select * into v_existing from public.activities where id = v_act_id and category = 'weekly_assignment';
    end if;
    if v_existing.id is null then
      select * into v_existing from public.activities
      where cycle_id = v_cid and track_slug = v_track and week_number = v_week
        and category = 'weekly_assignment' and not is_demo;
    end if;

    if v_existing.id is not null then
      update public.activities
      set title = v_title, description = v_desc, due_date = v_due, skipped = v_skip, updated_at = now()
      where id = v_existing.id
      returning * into v_existing;
      v_updated := v_updated + 1;
    else
      insert into public.activities (
        cycle_id, category, title, description, track_slug, week_number, due_date, skipped, is_demo, active, created_by
      ) values (
        v_cid, 'weekly_assignment', v_title, v_desc, v_track, v_week, v_due, v_skip, false, true, v.user_id
      )
      returning * into v_existing;
      v_created := v_created + 1;
    end if;

    if jsonb_typeof(v_item -> 'session_ids') = 'array' then
      select coalesce(array_agg((x)::uuid), array[]::uuid[]) into v_sids
      from jsonb_array_elements_text(v_item -> 'session_ids') x
      where x ~ '^[0-9a-fA-F-]{36}$';
      perform app_private.sync_activity_sessions(v_existing.id, v_sids);
    elsif btrim(coalesce(v_item ->> 'session_id', '')) ~ '^[0-9a-fA-F-]{36}$' then
      perform app_private.sync_activity_sessions(v_existing.id, array[(v_item ->> 'session_id')::uuid]);
    end if;
  end loop;

  perform app_private.audit(v.user_id, 'activities.generate_weekly', jsonb_build_object(
    'cycle_id', v_cid, 'track_slug', v_track, 'created', v_created, 'updated', v_updated
  ));
  return jsonb_build_object('created', v_created, 'updated', v_updated, 'cycle_id', v_cid, 'track_slug', v_track);
end $$;

create or replace function public.create_special_event(
  p_cycle_id uuid,
  p_title text,
  p_session_date date,
  p_description text default null,
  p_instructor_ids uuid[] default null,
  p_is_demo boolean default false
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_cycle public.chapter_cycles := app_private.active_cycle();
  v_cid uuid := coalesce(p_cycle_id, v_cycle.id);
  v_title text := btrim(coalesce(p_title, ''));
  v_session public.sessions;
  v_activity public.activities;
  v_uid uuid;
begin
  if length(v_title) = 0 or p_session_date is null then
    perform app_private.fail('Enter a special event title and date.');
  end if;

  insert into public.sessions (title, session_date, is_demo, created_by, cycle_id, session_kind)
  values (v_title, p_session_date, coalesce(p_is_demo, false), v.user_id, v_cid, 'special_event')
  returning * into v_session;

  insert into public.activities (
    cycle_id, category, title, description, is_demo, active, created_by
  ) values (
    v_cid, 'special_event', v_title, nullif(btrim(coalesce(p_description, '')), ''), coalesce(p_is_demo, false), true, v.user_id
  )
  returning * into v_activity;

  insert into public.activity_sessions (activity_id, session_id)
  values (v_activity.id, v_session.id);

  if p_instructor_ids is not null then
    foreach v_uid in array p_instructor_ids loop
      if exists (select 1 from public.staff where user_id = v_uid and active) then
        perform public.set_assignment(v_session.id, v_uid, true);
      end if;
    end loop;
  end if;

  perform app_private.audit(v.user_id, 'special_event.create', jsonb_build_object(
    'activity_id', v_activity.id, 'session_id', v_session.id, 'title', v_title
  ));

  return jsonb_build_object(
    'session', to_jsonb(v_session),
    'activity', to_jsonb(v_activity)
  );
end $$;

create or replace function public.save_datacamp_challenge(
  p_cycle_id uuid,
  p_challenge_slot smallint,
  p_title text,
  p_description text,
  p_window_starts_on date,
  p_window_ends_on date,
  p_session_ids uuid[]
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_cycle public.chapter_cycles := app_private.active_cycle();
  v_cid uuid := coalesce(p_cycle_id, v_cycle.id);
  v_title text := btrim(coalesce(p_title, ''));
  v_row public.activities;
  v_sid uuid;
begin
  if p_challenge_slot is null or p_challenge_slot not in (1, 2) then
    perform app_private.fail('Only DataCamp Challenge 1 and Challenge 2 exist per chapter cycle.');
  end if;
  if length(v_title) = 0 then perform app_private.fail('Enter a DataCamp challenge title.'); end if;
  if p_window_ends_on is not null and p_window_starts_on is not null and p_window_ends_on < p_window_starts_on then
    perform app_private.fail('Completion window end date cannot be before start date.');
  end if;

  if p_session_ids is not null then
    foreach v_sid in array p_session_ids loop
      if exists (select 1 from public.sessions where id = v_sid and is_demo = true) then
        perform app_private.fail('Official DataCamp challenges cannot link to demo sessions.');
      end if;
    end loop;
  end if;

  select * into v_row from public.activities
  where cycle_id = v_cid and category = 'datacamp_challenge' and challenge_slot = p_challenge_slot and not is_demo;

  if found then
    update public.activities
    set title = v_title,
        description = nullif(btrim(coalesce(p_description, '')), ''),
        window_starts_on = p_window_starts_on,
        window_ends_on = p_window_ends_on,
        updated_at = now()
    where id = v_row.id
    returning * into v_row;
  else
    insert into public.activities (
      cycle_id, category, title, description, window_starts_on, window_ends_on, challenge_slot, is_demo, active, created_by
    ) values (
      v_cid, 'datacamp_challenge', v_title, nullif(btrim(coalesce(p_description, '')), ''),
      p_window_starts_on, p_window_ends_on, p_challenge_slot, false, true, v.user_id
    )
    returning * into v_row;
  end if;

  if p_session_ids is not null then
    perform app_private.sync_activity_sessions(v_row.id, p_session_ids);
  end if;

  perform app_private.audit(v.user_id, 'datacamp.save', jsonb_build_object(
    'activity_id', v_row.id, 'cycle_id', v_cid, 'challenge_slot', p_challenge_slot, 'title', v_title
  ));
  return to_jsonb(v_row);
end $$;

create or replace function public.list_review_flags(p_include_resolved boolean default false) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', f.id,
      'student_id', f.student_id,
      'student_code', s.student_code,
      'full_name', s.full_name,
      'session_id', f.session_id,
      'session_title', se.title,
      'flag_type', f.flag_type,
      'details', f.details,
      'is_demo', f.is_demo,
      'created_at', f.created_at,
      'resolved_at', f.resolved_at,
      'resolved_by_name', st.display_name,
      'resolution_note', f.resolution_note
    ) order by (f.resolved_at is not null), f.is_demo, f.created_at desc)
    from public.migration_review_flags f
    join public.students s on s.id = f.student_id
    left join public.sessions se on se.id = f.session_id
    left join public.staff st on st.user_id = f.resolved_by
    where coalesce(p_include_resolved, false) or f.resolved_at is null
  ), '[]'::jsonb);
end $$;

create or replace function public.resolve_review_flag(p_flag_id uuid, p_note text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_note text := btrim(coalesce(p_note, ''));
  v_row public.migration_review_flags;
begin
  if length(v_note) = 0 then perform app_private.fail('Enter a resolution note.'); end if;
  update public.migration_review_flags
  set resolved_at = now(), resolved_by = v.user_id, resolution_note = v_note
  where id = p_flag_id and resolved_at is null
  returning * into v_row;
  if not found then perform app_private.fail('Flag not found or already resolved.', 'not_found'); end if;
  perform app_private.audit(v.user_id, 'migration_flag.resolve', jsonb_build_object('flag_id', p_flag_id, 'note', v_note));
  return to_jsonb(v_row);
end $$;

-- Update create_session_v2 / create_session to store cycle_id, track_slug, session_kind cleanly
create or replace function public.create_session_v2(
  p_title text,
  p_session_date date,
  p_is_demo boolean,
  p_track_slug text default null,
  p_session_kind text default 'weekly',
  p_cycle_id uuid default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_cycle public.chapter_cycles := app_private.active_cycle();
  v_cid uuid := coalesce(p_cycle_id, v_cycle.id);
  v_track text := nullif(lower(btrim(coalesce(p_track_slug, ''))), '');
  v_kind text := coalesce(nullif(btrim(p_session_kind), ''), 'weekly');
  v_row public.sessions;
begin
  if length(btrim(coalesce(p_title, ''))) = 0 or p_session_date is null then
    perform app_private.fail('Enter a session title and date.');
  end if;
  if v_kind not in ('weekly', 'special_event') then
    perform app_private.fail('Session kind must be weekly or special_event.');
  end if;
  if v_track is not null and not exists (select 1 from public.track_catalog where slug = v_track) then
    perform app_private.fail('Unknown track "' || v_track || '".');
  end if;
  insert into public.sessions (title, session_date, is_demo, created_by, cycle_id, track_slug, session_kind)
  values (btrim(p_title), p_session_date, coalesce(p_is_demo, false), v.user_id, v_cid, v_track, v_kind)
  returning * into v_row;
  perform app_private.audit(v.user_id, 'session.create', jsonb_build_object(
    'session_id', v_row.id, 'title', v_row.title, 'is_demo', v_row.is_demo, 'track_slug', v_row.track_slug, 'session_kind', v_row.session_kind
  ));
  return jsonb_build_object(
    'id', v_row.id, 'title', v_row.title, 'session_date', v_row.session_date,
    'is_demo', v_row.is_demo, 'status', v_row.status, 'track_slug', v_row.track_slug, 'session_kind', v_row.session_kind
  );
end $$;

create or replace function public.create_session(p_title text, p_session_date date, p_is_demo boolean) returns jsonb
language sql security definer set search_path = public, pg_temp as $$
  select public.create_session_v2(p_title, p_session_date, p_is_demo, null, 'weekly', null)
$$;

create or replace function public.list_sessions(p_include_closed boolean) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', s.id, 'title', s.title, 'session_date', s.session_date,
      'is_demo', s.is_demo, 'status', s.status,
      'track_slug', s.track_slug, 'track_name', tc.name, 'session_kind', s.session_kind, 'cycle_id', s.cycle_id,
      'instructors', coalesce((
        select jsonb_agg(jsonb_build_object('user_id', st.user_id, 'display_name', st.display_name) order by st.display_name)
        from public.session_instructors si join public.staff st on st.user_id = si.staff_id
        where si.session_id = s.id), '[]'::jsonb),
      'activities_count', (select count(*)::int from public.activity_sessions aslink where aslink.session_id = s.id),
      'awards', (select count(*) from public.ledger l where l.session_id = s.id and l.kind = 'award'),
      'stamps', (select coalesce(sum(l.stamps), 0) from public.ledger l where l.session_id = s.id)
    ) order by s.session_date desc, s.title)
    from public.sessions s
    left join public.track_catalog tc on tc.slug = s.track_slug
    where coalesce(p_include_closed, false) or s.status = 'open'
  ), '[]'::jsonb);
end $$;

create or replace function public.export_totals() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  return coalesce((
    select jsonb_agg(t.j order by t.n) from (
      select lower(s.full_name) as n, jsonb_build_object(
        'student_code', s.student_code,
        'full_name', s.full_name,
        'card_issued_on', coalesce(lc.issued_on, s.card_issued_on),
        'card_number', coalesce(lc.card_number, 1),
        'card_status', coalesce(lc.status, 'active'),
        'demo', s.is_demo,
        'active', s.active,
        'opening_balance', coalesce(sum(l.stamps) filter (where l.kind = 'opening_balance'), 0),
        'awards', coalesce(sum(l.stamps) filter (where l.kind = 'award'), 0),
        'corrections', coalesce(sum(l.stamps) filter (where l.kind = 'correction'), 0),
        'total', coalesce(sum(l.stamps), 0),
        'reward_description', rc.reward_description,
        'collected_at', rc.collected_at,
        'last_change', max(l.created_at)
      ) as j
      from public.students s
      left join public.loyalty_cards lc on lc.student_id = s.id and lc.status <> 'archived'
      left join public.reward_collections rc on rc.card_id = lc.id
      left join public.ledger l on l.student_id = s.id and (l.card_id = lc.id or (coalesce(lc.card_number, 1) = 1 and l.card_id is null))
      group by s.id, lc.id, rc.id
    ) t
  ), '[]'::jsonb);
end $$;

create or replace function public.export_session_activity(p_session_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'recorded_at', l.created_at, 'session', se.title, 'session_date', se.session_date,
      'student_code', s.student_code, 'full_name', s.full_name, 'kind', l.kind, 'label', l.label,
      'activity_category', l.activity_category, 'is_late_entry', l.is_late_entry,
      'stamps', l.stamps, 'balance_after', l.balance_after, 'staff', st.display_name,
      'reason', l.reason, 'entry_id', l.id, 'corrects_id', l.corrects_id, 'replaces_entry_id', l.replaces_entry_id
    ) order by l.created_at, l.id)
    from public.ledger l
    join public.sessions se on se.id = l.session_id
    join public.students s on s.id = l.student_id
    join public.staff st on st.user_id = l.created_by
    where p_session_id is null or l.session_id = p_session_id
  ), '[]'::jsonb);
end $$;

create or replace function public.load_demo_data() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_cycle public.chapter_cycles := app_private.active_cycle();
  v_session public.sessions;
  v_stu record;
  v_act1 uuid;
  v_act2 uuid;
begin
  insert into public.students (student_code, full_name, is_demo) values
    ('DEMO-0001', 'Mariam Adel (demo)', true),
    ('DEMO-0002', 'Mariam Ashraf (demo)', true),
    ('DEMO-0003', 'Omar Khaled (demo)', true),
    ('DEMO-0004', 'Youssef Nabil (demo)', true),
    ('DEMO-0005', 'Salma Tarek (demo)', true),
    ('DEMO-0006', 'Nour Hany (demo)', true)
  on conflict (student_code) do nothing;

  for v_stu in select id from public.students where is_demo loop
    perform app_private.ensure_current_card(v_stu.id);
  end loop;

  select * into v_session from public.sessions where is_demo and status = 'open' order by created_at desc limit 1;
  if not found then
    insert into public.sessions (title, session_date, is_demo, created_by, cycle_id, session_kind)
    values ('Demo session · practice only', (now() at time zone 'Africa/Cairo')::date, true, v.user_id, v_cycle.id, 'weekly')
    returning * into v_session;
  end if;

  insert into public.session_instructors (session_id, staff_id, assigned_by)
  values (v_session.id, v.user_id, v.user_id)
  on conflict do nothing;

  -- Ensure practice activities exist for demo sessions
  select id into v_act1 from public.activities where is_demo and category = 'weekly_assignment' limit 1;
  if not found then
    insert into public.activities (cycle_id, category, title, description, is_demo, created_by)
    values (v_cycle.id, 'weekly_assignment', 'Weekly Assignment (demo)', 'Demo practice activity — earns 1 stamp.', true, v.user_id)
    returning id into v_act1;
  end if;
  select id into v_act2 from public.activities where is_demo and category = 'datacamp_challenge' limit 1;
  if not found then
    insert into public.activities (cycle_id, category, title, description, challenge_slot, is_demo, created_by)
    values (v_cycle.id, 'datacamp_challenge', 'DataCamp Challenge 1 (demo)', 'Demo challenge activity — earns 1 stamp.', 1, true, v.user_id)
    returning id into v_act2;
  end if;

  insert into public.activity_sessions (activity_id, session_id)
  values (v_act1, v_session.id), (v_act2, v_session.id)
  on conflict do nothing;

  perform app_private.audit(v.user_id, 'demo.load', jsonb_build_object('session_id', v_session.id));
  return jsonb_build_object('session_id', v_session.id);
end $$;

-- Link demo activities to any existing open demo sessions immediately
do $$
declare
  v_cycle public.chapter_cycles := app_private.active_cycle();
  v_s record;
  v_a1 uuid;
  v_a2 uuid;
begin
  for v_s in select id, created_by from public.sessions where is_demo and status = 'open' loop
    select id into v_a1 from public.activities where is_demo and category = 'weekly_assignment' limit 1;
    if v_a1 is null then
      insert into public.activities (cycle_id, category, title, description, is_demo, created_by)
      values (v_cycle.id, 'weekly_assignment', 'Weekly Assignment (demo)', 'Demo practice activity — earns 1 stamp.', true, v_s.created_by)
      returning id into v_a1;
    end if;
    select id into v_a2 from public.activities where is_demo and category = 'datacamp_challenge' limit 1;
    if v_a2 is null then
      insert into public.activities (cycle_id, category, title, description, challenge_slot, is_demo, created_by)
      values (v_cycle.id, 'datacamp_challenge', 'DataCamp Challenge 1 (demo)', 'Demo challenge activity — earns 1 stamp.', 1, true, v_s.created_by)
      returning id into v_a2;
    end if;
    insert into public.activity_sessions (activity_id, session_id)
    values (v_a1, v_s.id), (v_a2, v_s.id)
    on conflict do nothing;
  end loop;
end $$;

-- ───────────────────────── 7. LOCK DOWN TABLES & GRANT RPCs ─────────────────────────

alter table public.chapter_cycles enable row level security;
alter table public.activities enable row level security;
alter table public.activity_sessions enable row level security;
alter table public.loyalty_cards enable row level security;
alter table public.reward_collections enable row level security;
alter table public.migration_review_flags enable row level security;

revoke all on public.chapter_cycles from public, anon, authenticated;
revoke all on public.activities from public, anon, authenticated;
revoke all on public.activity_sessions from public, anon, authenticated;
revoke all on public.loyalty_cards from public, anon, authenticated;
revoke all on public.reward_collections from public, anon, authenticated;
revoke all on public.migration_review_flags from public, anon, authenticated;

revoke all on all functions in schema public from public, anon;
grant execute on function
  public.whoami(),
  public.my_hub_access(),
  public.get_policy(),
  public.my_sessions(),
  public.search_students(uuid, text),
  public.student_card(uuid, uuid),
  public.award_activity(uuid, uuid, uuid, uuid),
  public.award_stamp(uuid, uuid, uuid, uuid),
  public.undo_entry(uuid, uuid, text),
  public.correct_award(uuid, uuid, uuid, text),
  public.request_status(uuid),
  public.record_opening_balance(uuid, uuid, int, date, text),
  public.record_opening_balance_v2(uuid, uuid, int, date, text, date),
  public.student_history(uuid),
  public.save_student(uuid, text, text, boolean),
  public.save_student_v2(uuid, text, text, boolean, date),
  public.preview_roster(jsonb),
  public.import_roster(jsonb, text),
  public.list_students(text, boolean),
  public.list_students_v2(text, boolean, boolean),
  public.list_sessions(boolean),
  public.create_session(text, date, boolean),
  public.create_session_v2(text, date, boolean, text, text, uuid),
  public.set_session_status(uuid, text),
  public.set_assignment(uuid, uuid, boolean),
  public.list_staff(),
  public.save_staff(text, text, text, boolean),
  public.export_totals(),
  public.export_session_activity(uuid),
  public.publish_policy(jsonb),
  public.load_demo_data(),
  public.collect_reward(uuid, uuid, uuid, text),
  public.issue_new_card(uuid, date),
  public.list_cycles(),
  public.list_activities(uuid, boolean),
  public.save_activity(uuid, uuid, text, text, text, text, int, date, date, date, smallint, boolean, boolean, boolean, uuid[]),
  public.generate_weekly_assignments(uuid, text, jsonb),
  public.create_special_event(uuid, text, date, text, uuid[], boolean),
  public.save_datacamp_challenge(uuid, smallint, text, text, date, date, uuid[]),
  public.list_review_flags(boolean),
  public.resolve_review_flag(uuid, text)
to authenticated;
