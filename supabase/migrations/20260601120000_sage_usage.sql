-- Per-user daily Sage usage counter. Written by the sage Edge Function
-- with the service role. Read by nothing in the client today; the table
-- exists so we can enforce a daily request + token cap server-side and
-- shut down runaway abuse without having to revoke a user's account.
--
-- One row per (user_id, day). Day is the user's local date in
-- America/Los_Angeles (matches the rest of the app's day-bucketing — see
-- the apply_schedule RPC and ptDateStr() in index.html).
--
-- This migration is REVIEW-ONLY. It is NOT applied to prod by this
-- pipeline; the Edge Function changes that depend on it (Commit 3 of
-- this batch) are written to degrade gracefully when the table is
-- absent, so the function is safe to deploy before the migration runs.
-- To ship: `supabase db query --linked --file supabase/migrations/20260601120000_sage_usage.sql`

create table if not exists public.sage_usage (
  user_id    uuid not null references auth.users(id) on delete cascade,
  day        date not null,
  requests   integer not null default 0,
  tokens_in  bigint  not null default 0,
  tokens_out bigint  not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, day)
);

create index if not exists idx_sage_usage_user_day
  on public.sage_usage (user_id, day desc);

alter table public.sage_usage enable row level security;

-- No client-visible policies — only the service role (Edge Function) writes
-- to this table. RLS-enabled + zero policies = deny-all for anon and
-- authenticated roles. The service-role key bypasses RLS by design, so
-- the function can still upsert.
