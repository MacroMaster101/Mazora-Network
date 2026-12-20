-- Bookkeeping that lets interrupted work be noticed and finished.
--
-- 1. security_alerts: an alert was marked sent before anything was sent, so a
--    failed email or a worker that died lost it. Sending is now leased
--    (claim_token, claimed_until), each channel records its own success
--    (notified_at, emailed_at) and sent_at is written only at the end.
--
-- 2. orders: the row is now written before Discord hears about the order.
--    delivery_state says whether the staff message got there, submission_key
--    makes a repeated submit the same order, and ticket_claim_* stops two
--    Confirm presses from opening two ticket channels. The default is
--    'delivered' because every existing order was saved after Discord took it.
--
-- 3. role_change_intents: a role lives in Supabase Auth and in profiles, and
--    the two cannot be changed in one transaction. One row per account says a
--    change is in progress; it is removed once both agree. While it exists the
--    site gives the account the lower of the two roles.
--
-- Additive only: the site as deployed before this migration keeps working with
-- it applied. The site after it NEEDS it, so apply this first.
--
-- None of it is readable through the Data API. orders has column-level select
-- grants (076), which new columns are not part of; security_alerts has no
-- grants (079); role_change_intents gets RLS, both gates and no grants.
--
-- Safe to re-run.

begin;

-- Give up rather than queue checkouts and sign-ins behind a busy table.
set local lock_timeout = '5s';

-- 1. Security alerts -------------------------------------------------------
alter table public.security_alerts
  add column if not exists claim_token uuid,
  add column if not exists claimed_until timestamptz,
  add column if not exists attempts integer not null default 0,
  add column if not exists next_attempt_at timestamptz not null default now(),
  add column if not exists notified_at timestamptz,
  add column if not exists emailed_at timestamptz,
  -- Set when the attempts ran out, so the row stops being retried but is
  -- still there, and still counted, rather than looking sent.
  add column if not exists gave_up_at timestamptz;

-- 2. Orders ----------------------------------------------------------------
alter table public.orders
  add column if not exists delivery_state text not null default 'delivered',
  add column if not exists submission_key uuid,
  add column if not exists discord_message_id text,
  add column if not exists ticket_claim_token uuid,
  add column if not exists ticket_claimed_until timestamptz;

alter table public.orders drop constraint if exists orders_delivery_state_check;
alter table public.orders
  add constraint orders_delivery_state_check
  check (delivery_state in ('pending', 'delivered', 'failed', 'uncertain'));

create unique index if not exists orders_submission_key_idx
  on public.orders (user_id, submission_key) where submission_key is not null;

-- 3. Role changes in progress ----------------------------------------------
create table if not exists public.role_change_intents (
  user_id uuid primary key references auth.users(id) on delete cascade,
  -- Proves the change finishing the row is the one that opened it.
  token uuid not null,
  from_role text not null,
  to_role text not null,
  actor_id uuid,
  state text not null default 'pending',
  started_at timestamptz not null default now(),
  constraint role_change_intents_state_check check (state in ('pending', 'uncertain'))
);

alter table public.role_change_intents enable row level security;
revoke all on public.role_change_intents from anon, authenticated;

drop policy if exists "require two-step when enabled" on public.role_change_intents;
create policy "require two-step when enabled" on public.role_change_intents as restrictive for all to authenticated
  using ((select private.mfa_satisfied())) with check ((select private.mfa_satisfied()));

drop policy if exists "suspended accounts are closed" on public.role_change_intents;
create policy "suspended accounts are closed" on public.role_change_intents as restrictive for all to authenticated
  using ((select private.account_usable())) with check ((select private.account_usable()));

commit;
