# Ascent backend

Express + TypeScript API for Ascent Studio and Ascent Bridge. Frontend -> this server -> Supabase + Blomp.
The frontend never talks to Supabase or Blomp directly, and no secret leaves this server.

## Setup
1. Supabase: create a project, run `supabase/schema.sql` in the SQL editor.
2. Supabase -> Authentication -> Email templates: Supabase sends the emails through its configured custom SMTP.
   Auth uses **6-digit codes**, so each template must print `{{ .Token }}` (not a link), e.g. `Your code is {{ .Token }}`:
   Confirm signup, Reset password, and Change email address.
   Passwords need at least 5 characters: also set Authentication -> Providers -> Email -> Minimum password length to 5 (if the dashboard allows it),
   and set OTP length to 6. Legacy link templates (`?token_hash={{ .TokenHash }}`) still work with `/auth/verify-email {tokenHash}`.
3. Fill `.env` (see `.env.example`). The server exits with a clear message if a required value is missing.
4. `npm install && npm run dev` (local) or deploy with `render.yaml`.
5. Already ran the first schema? Run `supabase/migrations/002_oauth_builds.sql` instead of re-running schema.sql.
6. Run `supabase/migrations/003_reliability_security.sql` after migration 002, then `supabase/migrations/004_durable_execution.sql`. The dependency health endpoint verifies migration 003; migration 004 adds durable approval execution.
7. Optional: deploy `runner/` (see `docs/RUNNER.md`) for previews, builds, commands and installs.
8. `npm test` runs API unit/integration smoke tests plus runner security tests.

## API (all JSON; user routes need `Authorization: Bearer <accessToken>`)
| Area | Endpoints |
|---|---|
| Auth | POST /auth/signup {email,password>=5}, /login, /refresh, /logout, /verify-email {email,otp(6 digits)} (or legacy {tokenHash}), /resend-verification, /forgot-password, /reset-password {email,otp,newPassword} (or legacy {tokenHash,newPassword}), /change-email {newEmail}, /verify-email-change {newEmail,otp}; GET /auth/me |
| Dashboard | GET /dashboard |
| Projects | GET/POST /projects; GET/PATCH/DELETE /projects/:id; GET /projects/:id/stats |
| Files | GET /projects/:id/files; GET/PUT/DELETE /projects/:id/files/content?path=; POST .../files/rename; GET /projects/:id/search?q= |
| History | GET /projects/:id/versions; GET .../versions/:n/diff?against=; POST .../versions/:n/restore; GET /projects/:id/history?path=; GET /projects/:id/activity |
| Reliability | GET/POST /projects/:id/backups; POST .../backups/:backupId/restore; POST /projects/:id/files/rollback {path,version}; GET/POST /projects/:id/preview/errors |
| Monitoring | GET /health/dependencies; GET /connectors/:id/health; GET /dashboard/audit |
| Export | GET /projects/:id/export (zip) |
| Preview | POST /projects/:id/preview/build; GET /projects/:id/preview (status, errors, logs, previewUrl); GET .../preview/builds |
| Approvals | GET /approvals?status=; GET /approvals/:id (diff, risk, live execution); POST /approvals/:id/approve, /reject |
| Connectors | GET /connectors/platforms; GET/POST /connectors; PATCH/DELETE /connectors/:id; POST /connectors/:id/rotate; GET /connectors/:id/activity |
| OAuth (for AI platforms) | GET /.well-known/oauth-protected-resource, /.well-known/oauth-authorization-server; POST /oauth/register; GET /oauth/authorize; POST /oauth/token |
| OAuth consent (frontend) | GET /oauth/requests/:id; POST /oauth/requests/:id/decision {approve, platform, scopes, projectIds} -> {redirectUrl} |
| AI endpoint | POST /mcp (MCP over HTTP, `Authorization: Bearer asc_...`) |

All routes are also available under `/api/v1` for versioned clients. The unversioned routes remain supported for backward compatibility.

MCP tools: list_projects, list_files, read_file, search_files, list_versions, write_file, delete_file*, run_command*,
install_dependency*, build_preview*, get_preview_status, get_approval_status. (* always waits for user approval;
write_file also waits when it rewrites more than 100 lines of an existing file.)

Frontend consent flow: `/oauth/authorize` redirects to `${FRONTEND_ORIGIN}/oauth/consent?request_id=...`. That page (to be built
with the UI) must be behind login, call the two consent endpoints, then send the browser to `redirectUrl`.

## What is real vs. not yet
Written (needs your credentials/hosts to run): Supabase auth, projects, Blomp storage (content-addressed blobs), versions/diff/restore,
project backups, file-level rollback, quotas, crash-recoverable approvals with idempotency, scoped revocable connector tokens, OAuth 2.1 + PKCE server,
MCP server, append-only audit trail, build tracking with bounded automatic retries, live preview error ingestion, dependency health checks,
and an isolated Docker runner.

Tested here: 24 API tests (including password-length, 6-digit OTP and Supabase verification-type checks against a fake Supabase Auth server) plus 11 runner tests; all pass locally (one runner test, `concurrent preparation failure settles reservation...`, is intermittently flaky). No real email delivery was tested.

NOT tested here: real Supabase/Blomp/Docker infrastructure, provider connector handshakes, and production load/failover behavior.
`/connectors/platforms` reports `implemented_untested` for
ChatGPT, Claude, Gemini and Manus on purpose; change that only after a real end-to-end test.

Known limits:
- Frontend-only prompt items (Monaco editor, code formatting, error squiggles, syntax highlighting, diff viewer, 3D) are not backend work.
- AI-triggered *export* is not offered: a zip can't be handed to an AI over MCP. Users export from the UI.
- Text files only (1 MB each, 2000 files per project); orphaned blobs are not garbage-collected.
- Rollback is non-destructive: it creates a new version matching the old one.
- Install scripts are disabled in the runner, so some native packages will not install.
- Quotas use migration-003 defaults until a row in `user_quotas` is provisioned for a user; provision explicit rows for paid plans.
- Backups snapshot the content-addressed manifest and are reliable while referenced storage blobs are retained.
- Approval and runner recovery state requires migration 004; the runner persists its journal at `STATE_FILE` (default: `$WORK_DIR/jobs.json`).

## Security notes
- Service-role and Blomp keys exist only in server env. RLS is on with no policies as a second wall.
- Connector and OAuth tokens: 256-bit random, only SHA-256 hashes stored, revocable, scoped to projects + permissions;
  OAuth access tokens last 1 h, refresh tokens rotate, auth codes are single-use for 60 s.
- Every user query is filtered by `owner_id`; every AI tool call re-checks scope and project access.
- Deletes, large rewrites, commands, installs and builds from AI wait for approval, with diff and risk shown.
