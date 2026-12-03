-- GDG Stamp Tracker · demo rules
-- PLACEHOLDER ONLY. These are not the chapter's loyalty-card rules. While this
-- demo policy is the active one, the server only accepts awards for demo students
-- in demo sessions. Publishing the approved rules (see docs/POLICY.md) turns on
-- live awards and replaces everything shown here.

with p as (
  insert into public.policies (status, title, card_wording, earns_answer, limit_answer, full_card_answer, duplicate_answer,
                               card_size, full_card_blocks, session_cap)
  values ('demo',
    'DEMO RULES · practice only, not chapter policy',
    'DEMO WORDING FOR TESTING ONLY. The chapter''s approved loyalty-card wording has not been supplied yet.',
    'Demo: attending a session earns 1 stamp. Completing the session''s hands-on task earns 1 more stamp.',
    'Demo: up to 2 stamps per student per session. The demo sets no term or yearly limit.',
    'Demo: the card holds 10 stamps. When it is full, no more stamps can be added. The demo has no rewards or redemption.',
    'Demo: each award can be earned once per student per session. A second tap from any device is refused.',
    10, true, 2)
  returning id
)
insert into public.award_types (policy_id, label, description, stamps, duplicate_rule, sort_order)
select p.id, v.label, v.description, v.stamps, 'once_per_session', v.ord from p,
  (values ('Attended the session (demo)', 'Demo award for being present at the session.', 1, 1),
          ('Completed the hands-on task (demo)', 'Demo award for finishing the session''s practical task.', 1, 2)) as v(label, description, stamps, ord);
