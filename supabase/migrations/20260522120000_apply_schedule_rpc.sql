-- Atomic apply for auto-scheduled movements.
--
-- The bug being fixed: the client used to do the apply in two steps —
-- (1) bump cardBalances + push income/payment row, then (2) stamp
-- scheduled_movements.last_applied_period and flush to cloud. The flush
-- writes those tables in separate HTTP requests (separate "tiers"). If
-- the tab closed between tier A (scheduled_movements) and tier B
-- (card_balances) landing, the cloud ended up with the marker set but
-- no balance change. Re-opens then loaded that mismatched state and
-- the dedup check (last_applied_period >= current_period) blocked any
-- retry — leaving the schedule "applied" with no side effects.
--
-- Fix: do the whole apply server-side in one Postgres transaction,
-- gated on a unique (schedule_id, period_key) insert into a new
-- schedule_applies table. The gate makes the operation idempotent —
-- the side effects run at most once per period no matter how many
-- times the client retries or how many devices fire concurrently.

-- gen_random_uuid() is a builtin on PG 13+, but the function still needs
-- pgcrypto for older deployments. No-op on Supabase where it's preloaded.
create extension if not exists pgcrypto;

-- 1) Allow 'scheduled' as a balance_adjustments category so auto-apply
--    side effects flow through the same audit-trail table as the +/-
--    modal. Drops + recreates the existing check.
alter table public.balance_adjustments
  drop constraint if exists balance_adjustments_category_check;
alter table public.balance_adjustments
  add constraint balance_adjustments_category_check check (category in (
    'friend_payment',
    'loan_payment',
    'loan_disbursement',
    'refund',
    'reimbursement',
    'gift_received',
    'gift_given',
    'fee',
    'interest_earned',
    'cash_deposit',
    'cash_withdrawal',
    'scheduled',
    'other'
  ));

-- 2) Dedup table. One row per (schedule, period). The composite PK
--    enforces the exactly-once guarantee — re-applies hit a conflict
--    and the RPC short-circuits to 'already_applied'. ON DELETE CASCADE
--    cleans these up when a schedule is removed.
create table if not exists public.schedule_applies (
  schedule_id uuid not null references public.scheduled_movements(id) on delete cascade,
  period_key  text not null,
  user_id     uuid not null references auth.users(id) on delete cascade,
  applied_at  timestamptz not null default now(),
  primary key (schedule_id, period_key)
);

create index if not exists idx_schedule_applies_user
  on public.schedule_applies (user_id, applied_at desc);

alter table public.schedule_applies enable row level security;

create policy "schedule_applies_select_own"
  on public.schedule_applies for select using (auth.uid() = user_id);
create policy "schedule_applies_insert_own"
  on public.schedule_applies for insert with check (auth.uid() = user_id);
create policy "schedule_applies_delete_own"
  on public.schedule_applies for delete using (auth.uid() = user_id);

-- 3) The RPC. Returns jsonb with status + effects payload.
--    Status 'applied' means side effects ran in this call; client
--    mirrors `effects` into local state. Status 'already_applied'
--    means another call (this device or another) already ran them;
--    client just caches last_applied_period locally for fast-skip.
create or replace function public.apply_schedule(
  p_schedule_id uuid,
  p_period_key  text,
  p_effective_date date
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_sched record;
  v_claimed integer;
  v_bal_adj_rows jsonb := '[]'::jsonb;
  v_income_row  jsonb := null;
  v_payment_row jsonb := null;
  v_card_bals   jsonb := '[]'::jsonb;
  v_today date := (now() at time zone 'America/Los_Angeles')::date;
  v_adj_id uuid;
  v_inc_id uuid;
  v_pay_id uuid;
begin
  if v_uid is null then
    raise exception 'not authenticated';
  end if;

  -- Lock the schedule row for the txn so concurrent applies serialise
  -- on the same id. Defence-in-depth — the PK on schedule_applies is
  -- the real gate, but this also protects the read of amount/account
  -- ids from a concurrent edit landing mid-apply.
  select * into v_sched
    from public.scheduled_movements
    where id = p_schedule_id and user_id = v_uid
    for update;
  if not found then
    raise exception 'schedule not found';
  end if;

  -- Claim the period. ON CONFLICT means it was already applied —
  -- short-circuit without re-running side effects.
  insert into public.schedule_applies (schedule_id, period_key, user_id)
    values (p_schedule_id, p_period_key, v_uid)
    on conflict (schedule_id, period_key) do nothing;
  get diagnostics v_claimed = row_count;
  if v_claimed = 0 then
    -- Sync the fast-skip cache so the client doesn't keep retrying.
    update public.scheduled_movements
      set last_applied_period = greatest(coalesce(last_applied_period, ''), p_period_key)
      where id = p_schedule_id and user_id = v_uid;
    return jsonb_build_object('status', 'already_applied', 'last_applied_period', p_period_key);
  end if;

  -- Side effects, branching on schedule kind.
  if v_sched.kind = 'income' then
    if v_sched.target_account_id is not null then
      v_adj_id := gen_random_uuid();
      insert into public.balance_adjustments
        (id, user_id, account_id, direction, amount, category, note, adjusted_at)
        values (v_adj_id, v_uid, v_sched.target_account_id, 'in', v_sched.amount,
                'scheduled', v_sched.label, p_effective_date);
      v_bal_adj_rows := v_bal_adj_rows || jsonb_build_array(jsonb_build_object(
        'id', v_adj_id, 'account_id', v_sched.target_account_id,
        'direction', 'in', 'amount', v_sched.amount, 'category', 'scheduled',
        'note', v_sched.label, 'adjusted_at', p_effective_date
      ));
      insert into public.card_balances (user_id, card_id, statement_balance, apr, min_pay, last_updated)
        values (v_uid, v_sched.target_account_id, v_sched.amount, 0, 0, v_today)
        on conflict (user_id, card_id) do update
          set statement_balance = public.card_balances.statement_balance + v_sched.amount,
              last_updated = v_today;
    end if;
    v_inc_id := gen_random_uuid();
    insert into public.income_entries
      (id, user_id, amount, source, income_date, note, frequency, recurring, pay_day, destination_account_id)
      values (v_inc_id, v_uid, v_sched.amount, 'salary', p_effective_date,
              v_sched.label, 'once', false, 0, v_sched.target_account_id);
    v_income_row := jsonb_build_object(
      'id', v_inc_id, 'amount', v_sched.amount, 'source', 'salary',
      'date', p_effective_date, 'note', v_sched.label, 'frequency', 'once',
      'recurring', false, 'pay_day', 0, 'destination_account_id', v_sched.target_account_id
    );

  elsif v_sched.kind = 'outflow' then
    if v_sched.source_account_id is not null then
      v_adj_id := gen_random_uuid();
      insert into public.balance_adjustments
        (id, user_id, account_id, direction, amount, category, note, adjusted_at)
        values (v_adj_id, v_uid, v_sched.source_account_id, 'out', v_sched.amount,
                'scheduled', v_sched.label, p_effective_date);
      v_bal_adj_rows := v_bal_adj_rows || jsonb_build_array(jsonb_build_object(
        'id', v_adj_id, 'account_id', v_sched.source_account_id,
        'direction', 'out', 'amount', v_sched.amount, 'category', 'scheduled',
        'note', v_sched.label, 'adjusted_at', p_effective_date
      ));
      insert into public.card_balances (user_id, card_id, statement_balance, apr, min_pay, last_updated)
        values (v_uid, v_sched.source_account_id, -v_sched.amount, 0, 0, v_today)
        on conflict (user_id, card_id) do update
          set statement_balance = public.card_balances.statement_balance - v_sched.amount,
              last_updated = v_today;
    end if;

  elsif v_sched.kind = 'transfer' then
    if v_sched.source_account_id is not null then
      v_adj_id := gen_random_uuid();
      insert into public.balance_adjustments
        (id, user_id, account_id, direction, amount, category, note, adjusted_at)
        values (v_adj_id, v_uid, v_sched.source_account_id, 'out', v_sched.amount,
                'scheduled', v_sched.label, p_effective_date);
      v_bal_adj_rows := v_bal_adj_rows || jsonb_build_array(jsonb_build_object(
        'id', v_adj_id, 'account_id', v_sched.source_account_id,
        'direction', 'out', 'amount', v_sched.amount, 'category', 'scheduled',
        'note', v_sched.label, 'adjusted_at', p_effective_date
      ));
      insert into public.card_balances (user_id, card_id, statement_balance, apr, min_pay, last_updated)
        values (v_uid, v_sched.source_account_id, -v_sched.amount, 0, 0, v_today)
        on conflict (user_id, card_id) do update
          set statement_balance = public.card_balances.statement_balance - v_sched.amount,
              last_updated = v_today;
    end if;
    if v_sched.target_account_id is not null then
      v_adj_id := gen_random_uuid();
      insert into public.balance_adjustments
        (id, user_id, account_id, direction, amount, category, note, adjusted_at)
        values (v_adj_id, v_uid, v_sched.target_account_id, 'in', v_sched.amount,
                'scheduled', v_sched.label, p_effective_date);
      v_bal_adj_rows := v_bal_adj_rows || jsonb_build_array(jsonb_build_object(
        'id', v_adj_id, 'account_id', v_sched.target_account_id,
        'direction', 'in', 'amount', v_sched.amount, 'category', 'scheduled',
        'note', v_sched.label, 'adjusted_at', p_effective_date
      ));
      insert into public.card_balances (user_id, card_id, statement_balance, apr, min_pay, last_updated)
        values (v_uid, v_sched.target_account_id, v_sched.amount, 0, 0, v_today)
        on conflict (user_id, card_id) do update
          set statement_balance = public.card_balances.statement_balance + v_sched.amount,
              last_updated = v_today;
    end if;

  elsif v_sched.kind = 'card_payment' then
    if v_sched.source_account_id is not null then
      v_adj_id := gen_random_uuid();
      insert into public.balance_adjustments
        (id, user_id, account_id, direction, amount, category, note, adjusted_at)
        values (v_adj_id, v_uid, v_sched.source_account_id, 'out', v_sched.amount,
                'scheduled', v_sched.label, p_effective_date);
      v_bal_adj_rows := v_bal_adj_rows || jsonb_build_array(jsonb_build_object(
        'id', v_adj_id, 'account_id', v_sched.source_account_id,
        'direction', 'out', 'amount', v_sched.amount, 'category', 'scheduled',
        'note', v_sched.label, 'adjusted_at', p_effective_date
      ));
      insert into public.card_balances (user_id, card_id, statement_balance, apr, min_pay, last_updated)
        values (v_uid, v_sched.source_account_id, -v_sched.amount, 0, 0, v_today)
        on conflict (user_id, card_id) do update
          set statement_balance = public.card_balances.statement_balance - v_sched.amount,
              last_updated = v_today;
    end if;
    -- Credit-card payment row. The credit card's statement_balance is
    -- NOT bumped here — the client's getEstimatedBalance() folds
    -- card_payments into the displayed balance, so a direct cache
    -- update would double-count.
    if v_sched.card_id is not null then
      v_pay_id := gen_random_uuid();
      insert into public.card_payments
        (id, user_id, card_id, payment_date, amount, source, note, source_account_id)
        values (v_pay_id, v_uid, v_sched.card_id, p_effective_date, v_sched.amount,
                'auto', v_sched.label, v_sched.source_account_id);
      v_payment_row := jsonb_build_object(
        'id', v_pay_id, 'card_id', v_sched.card_id, 'date', p_effective_date,
        'amount', v_sched.amount, 'source', 'auto', 'note', v_sched.label,
        'source_account_id', v_sched.source_account_id
      );
    end if;

  else
    raise exception 'unknown schedule kind: %', v_sched.kind;
  end if;

  -- Cache the period for the client's fast-skip path. The real source
  -- of truth is schedule_applies; this is just an optimisation.
  update public.scheduled_movements
    set last_applied_period = greatest(coalesce(last_applied_period, ''), p_period_key)
    where id = p_schedule_id and user_id = v_uid;

  -- Echo the post-apply card_balances state for affected accounts so
  -- the client can mirror without a separate refetch.
  select coalesce(jsonb_agg(jsonb_build_object(
    'card_id', card_id,
    'statement_balance', statement_balance,
    'last_updated', last_updated
  )), '[]'::jsonb)
    into v_card_bals
    from public.card_balances
    where user_id = v_uid
      and card_id = any (
        array_remove(array[v_sched.source_account_id, v_sched.target_account_id, v_sched.card_id], null)
      );

  return jsonb_build_object(
    'status', 'applied',
    'last_applied_period', p_period_key,
    'effects', jsonb_build_object(
      'balance_adjustments', v_bal_adj_rows,
      'income_entry', v_income_row,
      'card_payment', v_payment_row,
      'card_balances', v_card_bals
    )
  );
end;
$$;

grant execute on function public.apply_schedule(uuid, text, date) to authenticated;
