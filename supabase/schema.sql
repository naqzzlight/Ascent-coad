-- Run once in Supabase SQL editor. The backend uses the service-role key only;
-- RLS is enabled with NO policies, so anon/authenticated keys can read nothing.
create extension if not exists pgcrypto;

create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  description text not null default '' check (char_length(description) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index if not exists projects_owner_idx on public.projects(owner_id) where deleted_at is null;

create table if not exists public.project_files (
  project_id uuid not null references public.projects(id) on delete cascade,
  path text not null,
  sha256 text not null,
  size_bytes integer not null,
  updated_at timestamptz not null default now(),
  primary key (project_id, path)
);

create table if not exists public.versions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  number integer not null,
  message text not null default '',
  author_type text not null check (author_type in ('user','ai','system')),
  author_label text not null default '',
  manifest jsonb not null,
  created_at timestamptz not null default now(),
  unique (project_id, number)
);

create table if not exists public.connectors (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  platform text not null check (platform in ('chatgpt','claude','gemini','manus')),
  label text not null default '',
  token_hash text not null unique,
  token_prefix text not null,
  scopes text[] not null default '{files:read,files:write}',
  project_ids uuid[] not null default '{}',
  auth_method text not null default 'token' check (auth_method in ('token','oauth')),
  oauth_client_id text,
  token_expires_at timestamptz,
  refresh_hash text unique,
  refresh_expires_at timestamptz,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists connectors_owner_idx on public.connectors(owner_id);

create table if not exists public.approvals (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  connector_id uuid references public.connectors(id) on delete set null,
  platform text not null,
  operation text not null check (operation in ('delete_file','write_file','run_command','install_dependency','build_preview')),
  payload jsonb not null,
  affected_paths text[] not null default '{}',
  risk text not null check (risk in ('low','medium','high')),
  summary text not null default '',
  risk_reason text not null default '',
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  execution_status text not null default 'none' check (execution_status in ('none','running','finalizing','done','failed','not_configured','recoverable','reconciliation_required')),
  execution_key text unique,
  execution_attempts integer not null default 0,
  execution_started_at timestamptz,
  execution_finished_at timestamptz,
  execution_last_error text,
  execution_result jsonb,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create index if not exists approvals_owner_status_idx on public.approvals(owner_id, status, created_at desc);

create table if not exists public.activity (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  connector_id uuid references public.connectors(id) on delete set null,
  actor_type text not null check (actor_type in ('user','ai','system')),
  actor_label text not null default '',
  action text not null,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists activity_project_idx on public.activity(project_id, created_at desc);
create index if not exists activity_owner_idx on public.activity(owner_id, created_at desc);

alter table public.projects enable row level security;
alter table public.project_files enable row level security;
alter table public.versions enable row level security;
alter table public.connectors enable row level security;
alter table public.approvals enable row level security;
alter table public.activity enable row level security;

revoke all on public.projects, public.project_files, public.versions,
  public.connectors, public.approvals, public.activity from anon, authenticated;

create table if not exists public.builds (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  runner_job_id text not null,
  execution_key text unique,
  version_number integer,
  status text not null default 'queued' check (status in ('queued','installing','building','ready','failed','reconciliation_required')),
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
