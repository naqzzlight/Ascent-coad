-- Migration 008: cover foreign keys used by deletes, ownership checks and joins.
create index if not exists activity_connector_idx on public.activity(connector_id);
create index if not exists approvals_connector_idx on public.approvals(connector_id);
create index if not exists approvals_project_idx on public.approvals(project_id);
create index if not exists audit_logs_connector_idx on public.audit_logs(connector_id);
create index if not exists connector_health_owner_idx on public.connector_health(owner_id);
create index if not exists oauth_requests_client_idx on public.oauth_requests(client_id);
create index if not exists oauth_requests_owner_idx on public.oauth_requests(owner_id);
create index if not exists preview_errors_build_idx on public.preview_errors(build_id);
create index if not exists preview_errors_owner_idx on public.preview_errors(owner_id);
create index if not exists project_backups_owner_idx on public.project_backups(owner_id);
insert into public.schema_migrations(version) values ('008_foreign_key_indexes') on conflict do nothing;
