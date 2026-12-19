-- Migration 003: reliability, quotas, auditability and health state.
-- Safe to run more than once.
create table if not exists public.schema_migrations (
  version text primary key,
  applied_at timestamptz not null default now()
);

create table if not exists public.user_quotas (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  storage_bytes bigint not null default 1073741824 check (storage_bytes > 0),
  max_projects integer not null default 50 check (max_projects > 0),
  max_files_per_project integer not null default 2000 check (max_files_per_project > 0),
  max_concurrent_builds integer not null default 2 check (max_concurrent_builds > 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.project_backups (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  version_number integer,
  reason text not null default 'manual',
  manifest jsonb not null,
  file_count integer not null default 0,
  size_bytes bigint not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists project_backups_idx on public.project_backups(project_id, created_at desc);

create table if not exists public.preview_errors (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  build_id uuid references public.builds(id) on delete cascade,
  error_type text not null default 'runtime',
  message text not null,
  file text,
  line integer,
  column_number integer,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists preview_errors_idx on public.preview_errors(project_id, created_at desc);

create table if not exists public.runner_health (
  id boolean primary key default true,
  status text not null default 'unknown' check (status in ('healthy','degraded','down','unknown')),
  latency_ms integer,
  detail jsonb not null default '{}',
  checked_at timestamptz not null default now()
);
create table if not exists public.connector_health (
  connector_id uuid primary key references public.connectors(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'unknown' check (status in ('healthy','stale','revoked','unknown')),
  detail jsonb not null default '{}',
  checked_at timestamptz not null default now()
);

alter table public.schema_migrations enable row level security;
alter table public.user_quotas enable row level security;
alter table public.project_backups enable row level security;
alter table public.preview_errors enable row level security;
alter table public.runner_health enable row level security;
alter table public.connector_health enable row level security;
revoke all on public.schema_migrations, public.user_quotas, public.project_backups, public.preview_errors, public.runner_health, public.connector_health from anon, authenticated;

alter table public.builds add column if not exists attempt integer not null default 1;
alter table public.builds add column if not exists max_attempts integer not null default 3;
alter table public.builds add column if not exists last_error text;
create index if not exists builds_owner_active_idx on public.builds(owner_id, status) where status in ('queued','installing','building');

create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid references public.projects(id) on delete set null,
  connector_id uuid references public.connectors(id) on delete set null,
  actor_type text not null check (actor_type in ('user','ai','system')),
  actor_label text not null default '',
  action text not null,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists audit_logs_owner_idx on public.audit_logs(owner_id, created_at desc);
create index if not exists audit_logs_project_idx on public.audit_logs(project_id, created_at desc);
alter table public.audit_logs enable row level security;
revoke all on public.audit_logs from anon, authenticated;

-- Record success only after every preceding statement has completed.
insert into public.schema_migrations(version) values ('003_reliability_security') on conflict do nothing;
