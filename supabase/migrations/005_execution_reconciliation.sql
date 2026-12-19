-- Migration 005: explicit reconciliation state and durable runner identity.
alter table public.approvals add column if not exists execution_key text;
alter table public.approvals drop constraint if exists approvals_execution_status_check;
alter table public.approvals add constraint approvals_execution_status_check
  check (execution_status in ('none','running','finalizing','done','failed','not_configured','recoverable','reconciliation_required'));
create unique index if not exists approvals_execution_key_idx on public.approvals(execution_key) where execution_key is not null;
alter table public.builds add column if not exists execution_key text;
create unique index if not exists builds_execution_key_idx on public.builds(execution_key) where execution_key is not null;
insert into public.schema_migrations(version) values ('005_execution_reconciliation') on conflict do nothing;

drop index if exists public.approvals_recovery_idx;
create index if not exists approvals_recovery_idx_v2
  on public.approvals(status, execution_status, execution_started_at)
  where status = 'approved' and execution_status in ('none','running','finalizing','recoverable','reconciliation_required');
