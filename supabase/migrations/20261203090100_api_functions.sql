-- GDG Stamp Tracker · API functions
-- Every function checks the caller's staff role on the server. Browsers call these
-- through Supabase's /rest/v1/rpc endpoint; they have no direct table access.
-- Error hints used by the app: forbidden, not_found, invalid, not_eligible, conflict.

-- ───────────────────────── helpers (not exposed) ─────────────────────────

create function app_private.fail(p_message text, p_hint text default 'invalid', p_code text default 'P0001')
returns void language plpgsql set search_path = public, pg_temp as $$
begin
  raise exception using message = p_message, hint = p_hint, errcode = p_code;
end $$;

create function app_private.me(p_roles text[] default null) returns public.staff
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v public.staff;
begin
  select * into v from public.staff where user_id = auth.uid() and active;
  if not found then
    perform app_private.fail('Your account is not set up for the Stamp Tracker. Ask operations to add you.', 'forbidden', '42501');
  end if;
  if p_roles is not null and not (v.role = any (p_roles)) then
    perform app_private.fail('Only ' || array_to_string(p_roles, ' or ') || ' staff can do this.', 'forbidden', '42501');
  end if;
  return v;
end $$;

create function app_private.active_policy() returns public.policies
language sql stable security definer set search_path = public, pg_temp as $$
  select * from public.policies where status in ('approved', 'demo')
  order by (status = 'approved') desc, published_at desc limit 1
$$;

create function app_private.cairo_time(p_at timestamptz, p_format text default 'HH24:MI') returns text
language sql immutable set search_path = public, pg_temp as $$ select to_char(p_at at time zone 'Africa/Cairo', p_format) $$;

create function app_private.session_for(p_me public.staff, p_session_id uuid) returns public.sessions
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v public.sessions;
begin
  select * into v from public.sessions where id = p_session_id;
  if not found then perform app_private.fail('That session no longer exists.', 'not_found'); end if;
  if p_me.role <> 'operations' and not exists (
    select 1 from public.session_instructors where session_id = p_session_id and staff_id = p_me.user_id) then
    perform app_private.fail('You are not assigned to this session.', 'forbidden', '42501');
  end if;
  return v;
end $$;

create function app_private.student_total(p_student_id uuid) returns int
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(sum(stamps), 0)::int from public.ledger where student_id = p_student_id
$$;

create function app_private.session_earned(p_student_id uuid, p_session_id uuid) returns int
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(sum(stamps), 0)::int from public.ledger
  where student_id = p_student_id and session_id = p_session_id and kind in ('award', 'correction')
$$;

create function app_private.period_earned(p_student_id uuid, p_from date, p_to date) returns int
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(sum(l.stamps), 0)::int from public.ledger l join public.sessions s on s.id = l.session_id
  where l.student_id = p_student_id and l.kind in ('award', 'correction') and s.session_date between p_from and p_to
$$;

-- Returns null when the award is allowed, otherwise a plain-language reason.
create function app_private.ineligible_reason(
  p_student public.students, p_session public.sessions, p_type public.award_types, p_policy public.policies
) returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_dup record;
  v_used int;
  v_total int;
begin
  if p_policy.id is null or p_type.policy_id is distinct from p_policy.id then
    return 'This award is not part of the current rules.';
  end if;
  if p_policy.status = 'demo' and not (p_session.is_demo and p_student.is_demo) then
    return 'Live awards are off until the chapter''s approved rules are published. Practise with demo students in a demo session.';
  end if;
  if p_session.status <> 'open' then return 'This session is closed.'; end if;
  if not p_student.active then return 'This student is inactive on the roster.'; end if;

  if p_type.duplicate_rule = 'once_per_session' then
    select l.created_at, st.display_name into v_dup
    from public.ledger l join public.staff st on st.user_id = l.created_by
    where l.kind = 'award' and l.student_id = p_student.id and l.session_id = p_session.id
      and l.award_type_id = p_type.id
      and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
    limit 1;
    if found then
      return format('Already earned this session (recorded by %s at %s).', v_dup.display_name, app_private.cairo_time(v_dup.created_at));
    end if;
  elsif p_type.duplicate_rule = 'once_per_period' then
    select s.session_date, st.display_name into v_dup
    from public.ledger l
    join public.sessions s on s.id = l.session_id
    join public.staff st on st.user_id = l.created_by
    where l.kind = 'award' and l.student_id = p_student.id and l.award_type_id = p_type.id
      and not exists (select 1 from public.ledger c where c.corrects_id = l.id)
      and (p_policy.period_starts_on is null or s.session_date between p_policy.period_starts_on and p_policy.period_ends_on)
    limit 1;
    if found then
      return format('Already earned %s (recorded on %s by %s).',
        coalesce('during ' || p_policy.period_label, 'before'), to_char(v_dup.session_date, 'DD Mon YYYY'), v_dup.display_name);
    end if;
  end if;

  if p_policy.session_cap is not null then
    v_used := app_private.session_earned(p_student.id, p_session.id);
    if v_used + p_type.stamps > p_policy.session_cap then
      return format('Session limit reached: %s of %s stamps earned this session.', v_used, p_policy.session_cap);
    end if;
  end if;

  if p_policy.period_cap is not null then
    if p_session.session_date not between p_policy.period_starts_on and p_policy.period_ends_on then
      return format('This session is outside %s.', p_policy.period_label);
    end if;
    v_used := app_private.period_earned(p_student.id, p_policy.period_starts_on, p_policy.period_ends_on);
    if v_used + p_type.stamps > p_policy.period_cap then
      return format('Limit for %s reached: %s of %s stamps.', p_policy.period_label, v_used, p_policy.period_cap);
    end if;
  end if;

  if p_policy.full_card_blocks then
    v_total := app_private.student_total(p_student.id);
    if v_total >= p_policy.card_size then
      return format('Card is full: %s of %s stamps.', v_total, p_policy.card_size);
    elsif v_total + p_type.stamps > p_policy.card_size then
      return format('Only %s stamp(s) left on the card.', p_policy.card_size - v_total);
    end if;
  end if;
  return null;
end $$;

create function app_private.entry_json(p_entry public.ledger, p_replayed boolean default false) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'request_id', p_entry.request_id,
    'entry_id', p_entry.id,
    'kind', p_entry.kind,
    'student_id', s.id,
    'student_code', s.student_code,
    'student_name', s.full_name,
    'session_id', p_entry.session_id,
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

create function app_private.lock_student(p_student_id uuid) returns void
language sql set search_path = public, pg_temp as $$ select pg_advisory_xact_lock(hashtextextended('student:' || p_student_id::text, 0)) $$;

create function app_private.audit(p_actor uuid, p_action text, p_details jsonb) returns void
language sql security definer set search_path = public, pg_temp as $$
  insert into public.audit_log (actor, action, details) values (p_actor, p_action, coalesce(p_details, '{}'::jsonb))
$$;

create function app_private.policy_json(p public.policies) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select case when p.id is null then null else jsonb_build_object(
    'id', p.id, 'status', p.status, 'title', p.title, 'card_wording', p.card_wording,
    'earns_answer', p.earns_answer, 'limit_answer', p.limit_answer,
    'full_card_answer', p.full_card_answer, 'duplicate_answer', p.duplicate_answer,
    'card_size', p.card_size, 'full_card_blocks', p.full_card_blocks,
    'session_cap', p.session_cap, 'period_cap', p.period_cap, 'period_label', p.period_label,
    'period_starts_on', p.period_starts_on, 'period_ends_on', p.period_ends_on,
    'approved_by', p.approved_by, 'approved_on', p.approved_on, 'published_at', p.published_at,
    'live_awards_enabled', p.status = 'approved',
    'award_types', coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'label', a.label, 'description', a.description,
        'stamps', a.stamps, 'duplicate_rule', a.duplicate_rule) order by a.sort_order, a.label)
      from public.award_types a where a.policy_id = p.id), '[]'::jsonb)) end
$$;

-- ───────────────────────── everyone on staff ─────────────────────────

create function public.whoami() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v public.staff := app_private.me();
begin
  return jsonb_build_object('user_id', v.user_id, 'email', v.email, 'display_name', v.display_name, 'role', v.role);
end $$;

create function public.get_policy() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me();
  return app_private.policy_json(app_private.active_policy());
end $$;

create function public.my_sessions() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v public.staff := app_private.me();
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', s.id, 'title', s.title, 'session_date', s.session_date,
      'is_demo', s.is_demo, 'status', s.status) order by s.session_date desc, s.title)
    from public.sessions s
    where s.status = 'open' and (v.role = 'operations' or exists (
      select 1 from public.session_instructors si where si.session_id = s.id and si.staff_id = v.user_id))
  ), '[]'::jsonb);
end $$;

create function public.search_students(p_session_id uuid, p_query text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  q text := lower(btrim(coalesce(p_query, '')));
begin
  if p_session_id is not null then
    perform app_private.session_for(v, p_session_id);
  elsif v.role <> 'operations' then
    perform app_private.fail('Open one of your sessions first.', 'forbidden', '42501');
  end if;
  if length(q) < 1 then return '[]'::jsonb; end if;
  return coalesce((
    select jsonb_agg(r.j order by r.rank, r.name)
    from (
      select jsonb_build_object('id', s.id, 'student_code', s.student_code, 'full_name', s.full_name,
               'is_demo', s.is_demo, 'active', s.active,
               'total', app_private.student_total(s.id),
               'session_earned', case when p_session_id is null then null else app_private.session_earned(s.id, p_session_id) end) j,
             case when lower(s.student_code) = q then 0 when lower(s.student_code) like q || '%' then 1
                  when lower(s.full_name) like q || '%' then 2 else 3 end rank,
             lower(s.full_name) name
      from public.students s
      where (s.active or v.role = 'operations')
        and (lower(s.student_code) like '%' || q || '%' or lower(s.full_name) like '%' || q || '%')
      order by rank, name
      limit 25
    ) r
  ), '[]'::jsonb);
end $$;

create function public.student_card(p_session_id uuid, p_student_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_session public.sessions := app_private.session_for(v, p_session_id);
  v_student public.students;
  v_policy public.policies := app_private.active_policy();
begin
  select * into v_student from public.students where id = p_student_id;
  if not found then perform app_private.fail('That student is not on the roster.', 'not_found'); end if;
  return jsonb_build_object(
    'student', jsonb_build_object('id', v_student.id, 'student_code', v_student.student_code,
       'full_name', v_student.full_name, 'is_demo', v_student.is_demo, 'active', v_student.active),
    'session', jsonb_build_object('id', v_session.id, 'title', v_session.title, 'session_date', v_session.session_date,
       'is_demo', v_session.is_demo, 'status', v_session.status),
    'total', app_private.student_total(v_student.id),
    'session_earned', app_private.session_earned(v_student.id, v_session.id),
    'card_size', v_policy.card_size,
    'policy_status', v_policy.status,
    'awards', coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'label', a.label, 'description', a.description,
          'stamps', a.stamps, 'duplicate_rule', a.duplicate_rule,
          'blocked_reason', app_private.ineligible_reason(v_student, v_session, a, v_policy)) order by a.sort_order, a.label)
      from public.award_types a where a.policy_id = v_policy.id), '[]'::jsonb),
    'entries', coalesce((
      select jsonb_agg(app_private.entry_json(l) || jsonb_build_object(
          'corrected', exists (select 1 from public.ledger c where c.corrects_id = l.id),
          'can_undo', l.kind = 'award' and not exists (select 1 from public.ledger c where c.corrects_id = l.id))
        order by l.created_at desc, l.id desc)
      from public.ledger l where l.student_id = v_student.id and l.session_id = v_session.id), '[]'::jsonb));
end $$;

create function public.award_stamp(p_request_id uuid, p_session_id uuid, p_student_id uuid, p_award_type_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_existing public.ledger;
  v_session public.sessions;
  v_student public.students;
  v_type public.award_types;
  v_policy public.policies;
  v_reason text;
  v_total int;
  v_entry public.ledger;
begin
  if p_request_id is null then perform app_private.fail('Missing request id.'); end if;
  perform app_private.lock_student(p_student_id);
  -- A retry of a request the server already saved returns the saved result, never a second award.
  select * into v_existing from public.ledger where request_id = p_request_id;
  if found then
    if v_existing.kind <> 'award' or v_existing.student_id <> p_student_id or v_existing.award_type_id <> p_award_type_id then
      perform app_private.fail('This request id was already used for a different action.', 'conflict');
    end if;
    return app_private.entry_json(v_existing, true);
  end if;

  v_session := app_private.session_for(v, p_session_id);
  select * into v_student from public.students where id = p_student_id;
  if not found then perform app_private.fail('That student is not on the roster.', 'not_found'); end if;
  select * into v_type from public.award_types where id = p_award_type_id;
  if not found then perform app_private.fail('That award is not part of the current rules.', 'not_found'); end if;
  v_policy := app_private.active_policy();
  v_reason := app_private.ineligible_reason(v_student, v_session, v_type, v_policy);
  if v_reason is not null then perform app_private.fail(v_reason, 'not_eligible'); end if;

  v_total := app_private.student_total(p_student_id);
  insert into public.ledger (request_id, student_id, kind, stamps, balance_after, session_id, award_type_id, policy_id, label, created_by)
  values (p_request_id, p_student_id, 'award', v_type.stamps, v_total + v_type.stamps, p_session_id, v_type.id, v_policy.id, v_type.label, v.user_id)
  returning * into v_entry;
  return app_private.entry_json(v_entry, false);
end $$;

create function public.undo_entry(p_request_id uuid, p_entry_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_target public.ledger;
  v_existing public.ledger;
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

  v_total := app_private.student_total(v_target.student_id);
  insert into public.ledger (request_id, student_id, kind, stamps, balance_after, session_id, policy_id, label, corrects_id, reason, created_by)
  values (p_request_id, v_target.student_id, 'correction', -v_target.stamps, v_total - v_target.stamps,
          v_target.session_id, v_target.policy_id, 'Undo: ' || v_target.label, v_target.id, v_reason, v.user_id)
  returning * into v_entry;
  return app_private.entry_json(v_entry, false);
end $$;

-- Lets a device that lost its connection find out whether the server saved its request.
create function public.request_status(p_request_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me();
  v_entry public.ledger;
begin
  select * into v_entry from public.ledger where request_id = p_request_id;
  if not found then return null; end if;
  if v_entry.created_by <> v.user_id and v.role <> 'operations' then
    perform app_private.fail('This request belongs to another staff member.', 'forbidden', '42501');
  end if;
  return app_private.entry_json(v_entry, true);
end $$;

-- ───────────────────────── operations only ─────────────────────────

create function public.record_opening_balance(p_request_id uuid, p_student_id uuid, p_stamps int, p_verified_on date, p_note text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_existing public.ledger;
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
    perform app_private.fail('That student is not on the roster.', 'not_found');
  end if;
  if p_stamps is null or p_stamps < 0 or p_stamps > 500 then perform app_private.fail('Enter the number of stamps on the physical card (0–500).'); end if;
  if p_verified_on is null or p_verified_on > (now() at time zone 'Africa/Cairo')::date then
    perform app_private.fail('Enter the date the physical card was checked (not in the future).');
  end if;
  if length(btrim(coalesce(p_note, ''))) = 0 then perform app_private.fail('Add a note describing how the card was verified.'); end if;
  select * into v_existing from public.ledger l
  where l.student_id = p_student_id and l.kind = 'opening_balance'
    and not exists (select 1 from public.ledger c where c.corrects_id = l.id);
  if found then
    perform app_private.fail(format('An opening balance of %s was already recorded on %s. Correct it first if it is wrong.',
      v_existing.stamps, to_char(v_existing.verified_on, 'DD Mon YYYY')), 'conflict');
  end if;
  v_total := app_private.student_total(p_student_id);
  insert into public.ledger (request_id, student_id, kind, stamps, balance_after, label, note, verified_on, created_by)
  values (p_request_id, p_student_id, 'opening_balance', p_stamps, v_total + p_stamps,
          'Opening balance from physical card', btrim(p_note), p_verified_on, v.user_id)
  returning * into v_entry;
  return app_private.entry_json(v_entry, false);
end $$;

create function public.student_history(p_student_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_student public.students;
begin
  select * into v_student from public.students where id = p_student_id;
  if not found then perform app_private.fail('That student is not on the roster.', 'not_found'); end if;
  return jsonb_build_object(
    'student', jsonb_build_object('id', v_student.id, 'student_code', v_student.student_code, 'full_name', v_student.full_name,
                                  'is_demo', v_student.is_demo, 'active', v_student.active),
    'total', app_private.student_total(v_student.id),
    'breakdown', (select jsonb_build_object(
        'opening_balance', coalesce(sum(stamps) filter (where kind = 'opening_balance'), 0),
        'awards', coalesce(sum(stamps) filter (where kind = 'award'), 0),
        'corrections', coalesce(sum(stamps) filter (where kind = 'correction'), 0))
      from public.ledger where student_id = v_student.id),
    'entries', coalesce((
      select jsonb_agg(app_private.entry_json(l) || jsonb_build_object(
          'session_title', s.title, 'session_date', s.session_date, 'note', l.note, 'verified_on', l.verified_on,
          'corrected', exists (select 1 from public.ledger c where c.corrects_id = l.id))
        order by l.created_at, l.id)
      from public.ledger l left join public.sessions s on s.id = l.session_id
      where l.student_id = v_student.id), '[]'::jsonb));
end $$;

create function public.save_student(p_student_id uuid, p_student_code text, p_full_name text, p_active boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_code text := btrim(coalesce(p_student_code, ''));
  v_name text := regexp_replace(btrim(coalesce(p_full_name, '')), '\s+', ' ', 'g');
  v_row public.students;
begin
  if v_code !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$' or upper(v_code) like 'DEMO-%' then
    perform app_private.fail('Student IDs use letters, digits, dot, dash or slash (up to 40). DEMO- is reserved.');
  end if;
  if length(v_name) = 0 then perform app_private.fail('Enter the student''s name.'); end if;
  if exists (select 1 from public.students where student_code = v_code and id is distinct from p_student_id) then
    perform app_private.fail('Another student already has ID ' || v_code || '.', 'conflict');
  end if;
  if p_student_id is null then
    insert into public.students (student_code, full_name, active) values (v_code, v_name, coalesce(p_active, true)) returning * into v_row;
  else
    update public.students set student_code = v_code, full_name = v_name, active = coalesce(p_active, active), updated_at = now()
    where id = p_student_id returning * into v_row;
    if not found then perform app_private.fail('That student is not on the roster.', 'not_found'); end if;
  end if;
  perform app_private.audit(v.user_id, case when p_student_id is null then 'student.add' else 'student.update' end,
    jsonb_build_object('student_id', v_row.id, 'student_code', v_row.student_code, 'active', v_row.active));
  return jsonb_build_object('id', v_row.id, 'student_code', v_row.student_code, 'full_name', v_row.full_name, 'active', v_row.active);
end $$;

create function app_private.roster_rows(p_rows jsonb) returns table (
  row_no int, student_code text, full_name text, status text, problem text, current_name text, existing_total int, has_opening_balance boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  with r as (
    select ord::int as row_no,
           btrim(coalesce(x ->> 'student_code', '')) as code,
           regexp_replace(btrim(coalesce(x ->> 'full_name', '')), '\s+', ' ', 'g') as name
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) with ordinality as t(x, ord)
  ), d as (select code, count(*) as n from r group by code)
  select r.row_no, r.code, r.name,
    case when r.code = '' or r.name = '' or r.code !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$' or upper(r.code) like 'DEMO-%' then 'invalid'
         when d.n > 1 then 'duplicate'
         when s.id is null then 'new'
         when s.full_name = r.name and s.active then 'unchanged'
         else 'update' end,
    case when r.code = '' then 'Missing student ID'
         when r.name = '' then 'Missing name'
         when upper(r.code) like 'DEMO-%' then 'DEMO- IDs are reserved for demo data'
         when r.code !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$' then 'ID has unsupported characters'
         when d.n > 1 then format('ID %s appears %s times in this file', r.code, d.n) end,
    s.full_name,
    case when s.id is null then null else app_private.student_total(s.id) end,
    coalesce(exists (select 1 from public.ledger l where l.student_id = s.id and l.kind = 'opening_balance'
                     and not exists (select 1 from public.ledger c where c.corrects_id = l.id)), false)
  from r join d on d.code = r.code left join public.students s on s.student_code = r.code
  order by r.row_no
$$;

create function public.preview_roster(p_rows jsonb) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 5000 then
    perform app_private.fail('Send between 1 and 5000 roster rows.');
  end if;
  return coalesce((select jsonb_agg(to_jsonb(r) order by r.row_no) from app_private.roster_rows(p_rows) r), '[]'::jsonb);
end $$;

-- Adds new students and updates names. Never touches stamp history, so opening
-- balances and awards survive any number of re-imports.
create function public.import_roster(p_rows jsonb, p_file_name text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_bad int;
  v_new int;
  v_updated int;
  v_unchanged int;
begin
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 or jsonb_array_length(p_rows) > 5000 then
    perform app_private.fail('Send between 1 and 5000 roster rows.');
  end if;
  create temp table _roster on commit drop as select * from app_private.roster_rows(p_rows);
  select count(*) into v_bad from _roster where status in ('invalid', 'duplicate');
  if v_bad > 0 then
    perform app_private.fail(format('%s row(s) have duplicate or invalid IDs. Fix the file and preview again.', v_bad));
  end if;
  select count(*) filter (where status = 'new'), count(*) filter (where status = 'update'), count(*) filter (where status = 'unchanged')
    into v_new, v_updated, v_unchanged from _roster;
  insert into public.students (student_code, full_name)
    select r.student_code, r.full_name from _roster r where r.status = 'new';
  update public.students s set full_name = r.full_name, active = true, updated_at = now()
    from _roster r where r.status = 'update' and s.student_code = r.student_code;
  perform app_private.audit(v.user_id, 'roster.import', jsonb_build_object('file', p_file_name,
    'new', v_new, 'updated', v_updated, 'unchanged', v_unchanged));
  return jsonb_build_object('new', v_new, 'updated', v_updated, 'unchanged', v_unchanged);
end $$;

create function public.list_students(p_query text, p_include_inactive boolean) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare q text := lower(btrim(coalesce(p_query, '')));
begin
  perform app_private.me(array['operations']);
  return coalesce((
    select jsonb_agg(j order by n) from (
      select jsonb_build_object('id', s.id, 'student_code', s.student_code, 'full_name', s.full_name,
        'is_demo', s.is_demo, 'active', s.active, 'total', app_private.student_total(s.id)) j, lower(s.full_name) n
      from public.students s
      where (coalesce(p_include_inactive, false) or s.active)
        and (q = '' or lower(s.student_code) like '%' || q || '%' or lower(s.full_name) like '%' || q || '%')
      order by lower(s.full_name) limit 200) x), '[]'::jsonb);
end $$;

create function public.list_sessions(p_include_closed boolean) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', s.id, 'title', s.title, 'session_date', s.session_date,
      'is_demo', s.is_demo, 'status', s.status,
      'instructors', coalesce((select jsonb_agg(jsonb_build_object('user_id', st.user_id, 'display_name', st.display_name) order by st.display_name)
                               from public.session_instructors si join public.staff st on st.user_id = si.staff_id
                               where si.session_id = s.id), '[]'::jsonb),
      'awards', (select count(*) from public.ledger l where l.session_id = s.id and l.kind = 'award'),
      'stamps', (select coalesce(sum(l.stamps), 0) from public.ledger l where l.session_id = s.id))
      order by s.session_date desc, s.title)
    from public.sessions s where coalesce(p_include_closed, false) or s.status = 'open'), '[]'::jsonb);
end $$;

create function public.create_session(p_title text, p_session_date date, p_is_demo boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_row public.sessions;
begin
  if length(btrim(coalesce(p_title, ''))) = 0 or p_session_date is null then
    perform app_private.fail('Enter a session title and date.');
  end if;
  insert into public.sessions (title, session_date, is_demo, created_by)
  values (btrim(p_title), p_session_date, coalesce(p_is_demo, false), v.user_id) returning * into v_row;
  perform app_private.audit(v.user_id, 'session.create', jsonb_build_object('session_id', v_row.id, 'title', v_row.title, 'is_demo', v_row.is_demo));
  return jsonb_build_object('id', v_row.id, 'title', v_row.title, 'session_date', v_row.session_date, 'is_demo', v_row.is_demo, 'status', v_row.status);
end $$;

create function public.set_session_status(p_session_id uuid, p_status text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v public.staff := app_private.me(array['operations']);
begin
  if p_status not in ('open', 'closed') then perform app_private.fail('Status must be open or closed.'); end if;
  update public.sessions set status = p_status where id = p_session_id;
  if not found then perform app_private.fail('That session no longer exists.', 'not_found'); end if;
  perform app_private.audit(v.user_id, 'session.' || p_status, jsonb_build_object('session_id', p_session_id));
end $$;

create function public.set_assignment(p_session_id uuid, p_staff_id uuid, p_assigned boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v public.staff := app_private.me(array['operations']);
begin
  if not exists (select 1 from public.sessions where id = p_session_id) then perform app_private.fail('That session no longer exists.', 'not_found'); end if;
  if not exists (select 1 from public.staff where user_id = p_staff_id and active) then perform app_private.fail('That staff member is not active.', 'not_found'); end if;
  if p_assigned then
    insert into public.session_instructors (session_id, staff_id, assigned_by) values (p_session_id, p_staff_id, v.user_id)
    on conflict do nothing;
  else
    delete from public.session_instructors where session_id = p_session_id and staff_id = p_staff_id;
  end if;
  perform app_private.audit(v.user_id, case when p_assigned then 'session.assign' else 'session.unassign' end,
    jsonb_build_object('session_id', p_session_id, 'staff_id', p_staff_id));
end $$;

create function public.list_staff() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  return coalesce((select jsonb_agg(jsonb_build_object('user_id', user_id, 'email', email, 'display_name', display_name,
    'role', role, 'active', active) order by active desc, display_name) from public.staff), '[]'::jsonb);
end $$;

-- The login itself is created in Supabase Auth (invite by email). This grants it a role.
create function public.save_staff(p_email text, p_display_name text, p_role text, p_active boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_user uuid;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_row public.staff;
begin
  if p_role not in ('instructor', 'operations') then perform app_private.fail('Role must be instructor or operations.'); end if;
  if length(btrim(coalesce(p_display_name, ''))) = 0 then perform app_private.fail('Enter the staff member''s name.'); end if;
  select id into v_user from auth.users where lower(email) = v_email;
  if v_user is null then
    perform app_private.fail('No login exists for ' || v_email || '. Invite them in Supabase Auth first.', 'not_found');
  end if;
  if v_user = v.user_id and (p_role <> 'operations' or not coalesce(p_active, true)) then
    perform app_private.fail('You cannot remove your own operations access.', 'forbidden', '42501');
  end if;
  insert into public.staff (user_id, email, display_name, role, active)
  values (v_user, v_email, btrim(p_display_name), p_role, coalesce(p_active, true))
  on conflict (user_id) do update set display_name = excluded.display_name, role = excluded.role,
    active = excluded.active, email = excluded.email, updated_at = now()
  returning * into v_row;
  perform app_private.audit(v.user_id, 'staff.save', jsonb_build_object('user_id', v_user, 'role', p_role, 'active', v_row.active));
  return jsonb_build_object('user_id', v_row.user_id, 'email', v_row.email, 'display_name', v_row.display_name, 'role', v_row.role, 'active', v_row.active);
end $$;

create function public.export_totals() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  return coalesce((
    select jsonb_agg(t.j order by t.n) from (
      select lower(s.full_name) as n, jsonb_build_object('student_code', s.student_code, 'full_name', s.full_name,
        'demo', s.is_demo, 'active', s.active,
        'opening_balance', coalesce(sum(l.stamps) filter (where l.kind = 'opening_balance'), 0),
        'awards', coalesce(sum(l.stamps) filter (where l.kind = 'award'), 0),
        'corrections', coalesce(sum(l.stamps) filter (where l.kind = 'correction'), 0),
        'total', coalesce(sum(l.stamps), 0),
        'last_change', max(l.created_at)) as j
      from public.students s left join public.ledger l on l.student_id = s.id
      group by s.id) t), '[]'::jsonb);
end $$;

create function public.export_session_activity(p_session_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app_private.me(array['operations']);
  return coalesce((
    select jsonb_agg(jsonb_build_object('recorded_at', l.created_at, 'session', se.title, 'session_date', se.session_date,
      'student_code', s.student_code, 'full_name', s.full_name, 'kind', l.kind, 'label', l.label, 'stamps', l.stamps,
      'balance_after', l.balance_after, 'staff', st.display_name, 'reason', l.reason, 'entry_id', l.id, 'corrects_id', l.corrects_id)
      order by l.created_at, l.id)
    from public.ledger l
    join public.sessions se on se.id = l.session_id
    join public.students s on s.id = l.student_id
    join public.staff st on st.user_id = l.created_by
    where p_session_id is null or l.session_id = p_session_id), '[]'::jsonb);
end $$;

-- Publishes the chapter's approved loyalty-card rules and turns on live awards.
create function public.publish_policy(p_policy jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_policy public.policies;
  v_type jsonb;
  v_ord int := 0;
begin
  if jsonb_typeof(p_policy -> 'award_types') <> 'array' or jsonb_array_length(p_policy -> 'award_types') = 0 then
    perform app_private.fail('Approved rules need at least one award.');
  end if;
  update public.policies set status = 'retired' where status = 'approved';
  insert into public.policies (status, title, card_wording, earns_answer, limit_answer, full_card_answer, duplicate_answer,
      card_size, full_card_blocks, session_cap, period_cap, period_label, period_starts_on, period_ends_on,
      approved_by, approved_on, published_by)
  values ('approved', p_policy ->> 'title', p_policy ->> 'card_wording', p_policy ->> 'earns_answer', p_policy ->> 'limit_answer',
      p_policy ->> 'full_card_answer', p_policy ->> 'duplicate_answer',
      (p_policy ->> 'card_size')::int, coalesce((p_policy ->> 'full_card_blocks')::boolean, false),
      (p_policy ->> 'session_cap')::int, (p_policy ->> 'period_cap')::int, p_policy ->> 'period_label',
      (p_policy ->> 'period_starts_on')::date, (p_policy ->> 'period_ends_on')::date,
      p_policy ->> 'approved_by', (p_policy ->> 'approved_on')::date, v.user_id)
  returning * into v_policy;
  for v_type in select * from jsonb_array_elements(p_policy -> 'award_types') loop
    v_ord := v_ord + 1;
    insert into public.award_types (policy_id, label, description, stamps, duplicate_rule, sort_order)
    values (v_policy.id, v_type ->> 'label', v_type ->> 'description', (v_type ->> 'stamps')::int,
            coalesce(v_type ->> 'duplicate_rule', 'once_per_session'), v_ord);
  end loop;
  perform app_private.audit(v.user_id, 'policy.publish', jsonb_build_object('policy_id', v_policy.id, 'title', v_policy.title));
  return app_private.policy_json(v_policy);
end $$;

-- Clearly labelled practice data so the team can rehearse before the rules are approved.
create function public.load_demo_data() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v public.staff := app_private.me(array['operations']);
  v_session public.sessions;
begin
  insert into public.students (student_code, full_name, is_demo) values
    ('DEMO-0001', 'Mariam Adel (demo)', true),
    ('DEMO-0002', 'Mariam Ashraf (demo)', true),
    ('DEMO-0003', 'Omar Khaled (demo)', true),
    ('DEMO-0004', 'Youssef Nabil (demo)', true),
    ('DEMO-0005', 'Salma Tarek (demo)', true),
    ('DEMO-0006', 'Nour Hany (demo)', true)
  on conflict (student_code) do nothing;
  select * into v_session from public.sessions where is_demo and status = 'open' order by created_at desc limit 1;
  if not found then
    insert into public.sessions (title, session_date, is_demo, created_by)
    values ('Demo session · practice only', (now() at time zone 'Africa/Cairo')::date, true, v.user_id) returning * into v_session;
  end if;
  insert into public.session_instructors (session_id, staff_id, assigned_by) values (v_session.id, v.user_id, v.user_id)
  on conflict do nothing;
  perform app_private.audit(v.user_id, 'demo.load', jsonb_build_object('session_id', v_session.id));
  return jsonb_build_object('session_id', v_session.id);
end $$;

-- ───────────────────────── privileges ─────────────────────────

revoke all on all functions in schema public from public, anon, authenticated;
revoke all on all functions in schema app_private from public, anon, authenticated;
grant usage on schema public to authenticated;
grant execute on function
  public.whoami(), public.get_policy(), public.my_sessions(), public.search_students(uuid, text),
  public.student_card(uuid, uuid), public.award_stamp(uuid, uuid, uuid, uuid), public.undo_entry(uuid, uuid, text),
  public.request_status(uuid), public.record_opening_balance(uuid, uuid, int, date, text), public.student_history(uuid),
  public.save_student(uuid, text, text, boolean), public.preview_roster(jsonb), public.import_roster(jsonb, text),
  public.list_students(text, boolean), public.list_sessions(boolean), public.create_session(text, date, boolean),
  public.set_session_status(uuid, text), public.set_assignment(uuid, uuid, boolean), public.list_staff(),
  public.save_staff(text, text, text, boolean), public.export_totals(), public.export_session_activity(uuid),
  public.publish_policy(jsonb), public.load_demo_data()
to authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;
alter default privileges in schema public revoke all on tables from public, anon, authenticated;
