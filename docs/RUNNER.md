# Isolated execution runner

Code for the runner is in `runner/`. The API server never executes project code; builds, previews,
`run_command` and `install_dependency` all go to this separate service (`PREVIEW_RUNNER_URL` + `PREVIEW_RUNNER_SECRET`).
Without it, those endpoints return `not_configured`.

## Deploy (needs a host with Docker: a VPS or similar, NOT a Render web service)
1. `cd runner && npm install && npm run build`
2. `docker build -f Dockerfile.sandbox -t ascent-sandbox:latest .`
3. Attach a persistent disk and mount it at `/var/lib/ascent-runner` (do not use ephemeral container storage). Create `/var/lib/ascent-runner/work`, set `PERSISTENCE_ROOT`, `WORK_DIR`, and `STATE_FILE` as shown in `runner/.env.example`, then copy `.env.example` to `.env` and run `npm start` under systemd/pm2. Production startup refuses `/tmp` storage or paths outside `PERSISTENCE_ROOT`.
4. DNS: wildcard `*.preview.yourdomain.com` -> runner host, with wildcard TLS (e.g. Caddy/Cloudflare).
   Each preview gets its own origin: `https://<random-jobId>.preview.yourdomain.com/`.
5. On the API server set `PREVIEW_RUNNER_URL` (runner's API URL) and the same `PREVIEW_RUNNER_SECRET`.
6. Put the runner API behind HTTPS; requests are HMAC-signed with a 60 s replay window.

## How a job runs
- One fresh container per step: all capabilities dropped, no-new-privileges, non-root user, read-only root FS,
  1 GB RAM, 1 CPU, 256 PIDs, file-size ulimit, 180 s timeout, optional gVisor (`DOCKER_RUNTIME=runsc`).
- `build`: `npm install --ignore-scripts` (network on, scripts off) -> `npm run build` (network OFF) -> static output
  (`dist/`, `build/` or `out/`) is served. Plain `index.html` projects are served as-is. Project server code is never run.
- `install`: same install step; the changed `package.json` / lockfile are returned and saved to the project by the API.
- `command`: runs inside a container with no network; only logs are returned.
- Previews are static files on a per-job origin with `frame-ancestors <your frontend>`; a small injected script posts
  runtime errors and console warnings to the frontend (`postMessage`, `source: "ascent-preview"`).
- Jobs and files are deleted after `JOB_TTL_MINUTES`. The journal is structurally validated, atomically replaced, and corrupt journals are quarantined instead of silently treated as empty.
- `build`/`install` jobs may be retried after restart; arbitrary `command` jobs enter `reconciliation_required` after interruption and are never blindly replayed.
- Runner job creation is durably journaled before HTTP 202 is returned. `executionKey` makes repeated submissions return the existing job.
- If journal persistence fails, `/health` returns HTTP 503 with `ok: false` and `persistence.status: "degraded"`; the next persistence attempt is allowed to recover the runner.

## Limits you should know
- The runner process talks to Docker, which is root-equivalent on that host: run it on a dedicated machine with nothing else on it.
- `--ignore-scripts` breaks packages that need install scripts (some native modules).
- Only Node/static web projects are supported. Not tested here: no Docker in my sandbox.


## Persistent storage acceptance checks

Apply Supabase migration `006_build_reconciliation.sql` after `005_execution_reconciliation.sql`; it permits the explicit `reconciliation_required` build state. Build retries use attempt-specific runner keys while retaining one logical database build identity.

Before production traffic, verify the mounted disk survives a process/container restart: create a sentinel file under `PERSISTENCE_ROOT`, restart the runner, and confirm it remains. Also verify the runner can create and atomically replace `STATE_FILE`; a failed journal write must return HTTP 503 for new jobs. These checks cannot be performed by this repository's unit tests without the real Docker host and mounted disk.
