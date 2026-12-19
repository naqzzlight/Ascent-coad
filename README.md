# Ascent backend

Express + TypeScript API for Ascent Studio and Ascent Bridge. Frontend -> this server -> Supabase + Blomp.
The frontend never talks to Supabase or Blomp directly, and no secret leaves this server.

## Setup
1. Supabase: create a project, run `supabase/schema.sql` in the SQL editor.
2. Supabase -> Authentication -> Email templates: use token-hash links so the frontend can pass the
   token to this API:
   - Confirm signup: `{{ .SiteURL }}/verify-email?token_hash={{ .TokenHash }}`
   - Reset password: `{{ .SiteURL }}/reset-password?token_hash={{ .TokenHash }}`
   Set Site URL to your frontend origin.
3. Fill `.env` (see `.env.example`). The server exits with a clear message if a required value is missing.
4. `npm install && npm run dev` (local) or deploy with `render.yaml`.
5. Already ran the first schema? Run `supabase/migrations/002_oauth_builds.sql` instead of re-running schema.sql.
6. Optional: deploy `runner/` (see `docs/RUNNER.md`) for previews, builds, commands and installs.
7. `npm test` runs the unit tests (paths, tokens, PKCE; runner signatures).

## API (all JSON; user routes need `Authorization: Bearer <accessToken>`)
| Area | Endpoints |
|---|---|
| Auth | POST /auth/signup, /login, /refresh, /logout, /verify-email {tokenHash}, /resend-verification, /forgot-password, /reset-password {tokenHash,newPassword}; GET /auth/me |
| Dashboard | GET /dashboard |
| Projects | GET/POST /projects; GET/PATCH/DELETE /projects/:id; GET /projects/:id/stats |
| Files | GET /projects/:id/files; GET/PUT/DELETE /projects/:id/files/content?path=; POST .../files/rename; GET /projects/:id/search?q= |
| History | GET /projects/:id/versions; GET .../versions/:n/diff?against=; POST .../versions/:n/restore; GET /projects/:id/history?path=; GET /projects/:id/activity |
| Export | GET /projects/:id/export (zip) |
| Preview | POST /projects/:id/preview/build; GET /projects/:id/preview (status, errors, logs, previewUrl); GET .../preview/builds |
| Approvals | GET /approvals?status=; GET /approvals/:id (diff, risk, live execution); POST /approvals/:id/approve, /reject |
| Connectors | GET /connectors/platforms; GET/POST /connectors; PATCH/DELETE /connectors/:id; POST /connectors/:id/rotate; GET /connectors/:id/activity |
| OAuth (for AI platforms) | GET /.well-known/oauth-protected-resource, /.well-known/oauth-authorization-server; POST /oauth/register; GET /oauth/authorize; POST /oauth/token |
| OAuth consent (frontend) | GET /oauth/requests/:id; POST /oauth/requests/:id/decision {approve, platform, scopes, projectIds} -> {redirectUrl} |
| AI endpoint | POST /mcp (MCP over HTTP, `Authorization: Bearer asc_...`) |

MCP tools: list_projects, list_files, read_file, search_files, list_versions, write_file, delete_file*, run_command*,
install_dependency*, build_preview*, get_preview_status, get_approval_status. (* always waits for user approval;
write_file also waits when it rewrites more than 100 lines of an existing file.)

Frontend consent flow: `/oauth/authorize` redirects to `${FRONTEND_ORIGIN}/oauth/consent?request_id=...`. That page (to be built
with the UI) must be behind login, call the two consent endpoints, then send the browser to `redirectUrl`.

## What is real vs. not yet
Written (needs your credentials/hosts to run): Supabase auth, projects, Blomp storage (content-addressed blobs), versions/diff/restore,
export, approvals with execute-on-approve, scoped revocable connector tokens, OAuth 2.1 + PKCE server, MCP server, audit trail,
build tracking, isolated Docker runner.

Tested here: unit tests only (path safety, token hashing, PKCE, runner signatures/package-name validation): they pass.

NOT tested (no network/Docker in my sandbox): npm install, the full typecheck, anything against real Supabase, Blomp or Docker,
and every AI platform connector. Expect small fixes on first run. `/connectors/platforms` reports `implemented_untested` for
ChatGPT, Claude, Gemini and Manus on purpose; change that only after a real end-to-end test.

Known limits:
- Frontend-only prompt items (Monaco editor, code formatting, error squiggles, syntax highlighting, diff viewer, 3D) are not backend work.
- AI-triggered *export* is not offered: a zip can't be handed to an AI over MCP. Users export from the UI.
- Text files only (1 MB each, 2000 files per project); orphaned blobs are not garbage-collected.
- Rollback is non-destructive: it creates a new version matching the old one.
- Install scripts are disabled in the runner, so some native packages will not install.

## Security notes
- Service-role and Blomp keys exist only in server env. RLS is on with no policies as a second wall.
- Connector and OAuth tokens: 256-bit random, only SHA-256 hashes stored, revocable, scoped to projects + permissions;
  OAuth access tokens last 1 h, refresh tokens rotate, auth codes are single-use for 60 s.
- Every user query is filtered by `owner_id`; every AI tool call re-checks scope and project access.
- Deletes, large rewrites, commands, installs and builds from AI wait for approval, with diff and risk shown.
