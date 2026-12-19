-- Migration 006: make runner reconciliation a first-class build state.
alter table public.builds drop constraint if exists builds_status_check;
alter table public.builds add constraint builds_status_check
  check (status in ('queued','installing','building','ready','failed','reconciliation_required'));
insert into public.schema_migrations(version) values ('006_build_reconciliation') on conflict do nothing;
