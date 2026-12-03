# GDG AASTMT Loyalty-Card Policy

Before live stamp awards are enabled, the chapter's approved loyalty-card wording must be published so every instructor and operations staff member sees the exact same rules inside the app.

## Required Questions Answered by the Approved Wording

1. **What earns a stamp?**
   - Exact list of eligible actions, their descriptions, and the stamp value (`+N stamp(s)`) shown before staff tap.
2. **How many stamps can a student earn, and over what period?**
   - Any session limit (`session_cap`), term/period limit (`period_cap`, `period_label`, `period_starts_on`, `period_ends_on`), or an explicit note if none applies.
3. **What happens when the card is full?**
   - Card capacity (`card_size`), whether reaching full card stops further stamps (`full_card_blocks`), and what staff should tell the student.
4. **When do two awards count as duplicates?**
   - Per-action duplicate rule (`once_per_session`, `once_per_period`, or `unlimited`) enforced on the database server across all devices.

> **Note on bonuses, expiry, rewards, and redemption:** These are intentionally omitted unless explicitly stated in the chapter's approved loyalty-card wording.

---

## Demo Mode vs. Approved Mode

- **Demo mode (`status = 'demo'`)**: Seeded by `supabase/migrations/20261203090200_demo_policy.sql`. Every label and answer is prefixed with `DEMO`. The database **refuses all awards to real students or non-demo sessions** while in demo mode, allowing staff to practise safely with `DEMO-*` students in demo sessions.
- **Approved mode (`status = 'approved'`)**: Activated once operations publishes the chapter's approved wording. Live awards become available for open non-demo sessions.

---

## Publishing Approved Rules

### Option A: Operations UI (Recommended)

1. Sign in as an **operations** staff member.
2. Open the **Rules** tab.
3. Expand **Publish Approved Chapter Rules (Operations only)**.
4. Paste the verbatim approved card wording, fill in the answers to the four questions, set any caps/card size specified by the wording, add the approved award actions, check the confirmation box, and click **Publish approved rules**.

### Option B: SQL (via Supabase SQL Editor)

An operations user (or migration) can call `public.publish_policy(p_policy jsonb)` or insert an `approved` row into `public.policies` and `public.award_types` after retiring any previous `approved` policy:

```sql
update public.policies set status = 'retired' where status = 'approved';

with p as (
  insert into public.policies (
    status, title, card_wording,
    earns_answer, limit_answer, full_card_answer, duplicate_answer,
    card_size, full_card_blocks, session_cap,
    approved_by, approved_on
  ) values (
    'approved',
    'GDG AASTMT Cairo · Loyalty Card Policy',
    '<verbatim approved card wording>',
    '<answer 1>',
    '<answer 2>',
    '<answer 3>',
    '<answer 4>',
    10, true, 2,
    '<Chapter Lead Name>',
    '2026-12-03'
  ) returning id
)
insert into public.award_types (policy_id, label, description, stamps, duplicate_rule, sort_order)
select p.id, v.label, v.description, v.stamps, v.dup, v.ord
from p, (values
  ('<Award 1>', '<Short description>', 1, 'once_per_session', 1)
) as v(label, description, stamps, dup, ord);
```
