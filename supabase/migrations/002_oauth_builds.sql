-- Migration 002: run this ONLY if you already ran the first schema.sql. Fresh installs use schema.sql alone.
alter table public.connectors add column if not exists auth_method text not null default 'token' check (auth_method in ('token','oauth'));
alter table public.connectors add column if not exists oauth_client_id text;
alter table public.connectors add column if not exists token_expires_at timestamptz;
alter table public.connectors add column if not exists refresh_hash text unique;
alter table public.connectors add column if not exists refresh_expires_at timestamptz;
alter table public.approvals add column if not exists risk_reason text not null default '';
alter table public.approvals drop constraint if exists approvals_operation_check;
alter table public.approvals add constraint approvals_operation_check
  check (operation in ('delete_file','write_file','run_command','install_dependency','build_preview'));
alter table public.approvals drop constraint if exists approvals_execution_status_check;
alter table public.approvals add constraint approvals_execution_status_check
  check (execution_status in ('none','running','done','failed','not_configured'));

create table if not exists public.builds (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  runner_job_id text not null,
  version_number integer,
  status text not null default 'queued' check (status in ('queued','installing','building','ready','failed')),
  preview_url text,
  error text,
  logs jsonb not null default '[]',
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists builds_project_idx on public.builds(project_id, created_at desc);

create table if not exists public.oauth_clients (
  client_id text primary key,
  client_name text not null,
  redirect_uris text[] not null,
  created_at timestamptz not null default now()
);

create table if not exists public.oauth_requests (
  id uuid primary key default gen_random_uuid(),
  client_id text not null references public.oauth_clients(client_id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  state text,
  scope text not null default '',
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  decided_at timestamptz,
  owner_id uuid references auth.users(id) on delete cascade,
  code_hash text unique,
  code_expires_at timestamptz,
  code_used boolean not null default false,
  chosen_scopes text[],
  chosen_project_ids uuid[],
  platform text
);

alter table public.builds enable row level security;
alter table public.oauth_clients enable row level security;
alter table public.oauth_requests enable row level security;
revoke all on public.builds, public.oauth_clients, public.oauth_requests from anon, authenticated;
