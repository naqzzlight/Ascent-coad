-- Migration 004: durable approval execution and idempotency.
-- Safe to apply after 003; all changes are additive or constraint replacements.
alter table public.approvals add column if not exists request_key text;
alter table public.approvals add column if not exists execution_attempts integer not null default 0;
alter table public.approvals add column if not exists execution_started_at timestamptz;
alter table public.approvals add column if not exists execution_finished_at timestamptz;
alter table public.approvals add column if not exists execution_last_error text;

alter table public.approvals drop constraint if exists approvals_execution_status_check;
alter table public.approvals add constraint approvals_execution_status_check
  check (execution_status in ('none','running','finalizing','done','failed','not_configured','recoverable'));

create unique index if not exists approvals_pending_request_key_idx
  on public.approvals(owner_id, project_id, connector_id, operation, request_key)
  where status = 'pending' and request_key is not null;
create index if not exists approvals_recovery_idx
  on public.approvals(status, execution_status, execution_started_at)
  where status = 'approved' and execution_status in ('none','running','finalizing','recoverable');

insert into public.schema_migrations(version)
values ('004_durable_execution') on conflict do nothing;
