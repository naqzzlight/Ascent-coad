import { supabaseAdmin } from '../lib/clients';
import type { ConnectorRow } from '../middleware/auth';
import { logActivity } from './activity';
import { createApproval, refreshExecution } from './approvals';
import { latestBuild } from './builds';
import { runnerConfigured } from './runner';
import { changedLines, commit, deleteFile, listFiles, listVersions, readFile, searchFiles, writeFile } from './files';
import { safePath } from '../lib/paths';

export class ToolError extends Error {}

export const MAJOR_CHANGE_LINES = 100;
const str = (v: unknown, name: string) => {
  if (typeof v !== 'string' || !v) throw new ToolError(`${name} is required`);
  return v;
};

const projectIdProp = {
  project_id: { type: 'string', description: 'Project UUID. Optional if the connector has access to exactly one project.' },
};

export const TOOLS = [
  { name: 'list_projects', scope: 'files:read', description: 'List the projects this connector may access.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'list_files', scope: 'files:read', description: 'List all files in a project.',
    inputSchema: { type: 'object', properties: { ...projectIdProp } } },
  { name: 'read_file', scope: 'files:read', description: 'Read a text file from a project.',
    inputSchema: { type: 'object', properties: { ...projectIdProp, path: { type: 'string' } }, required: ['path'] } },
  { name: 'search_files', scope: 'files:read', description: 'Case-insensitive text search across project files.',
    inputSchema: { type: 'object', properties: { ...projectIdProp, query: { type: 'string' } }, required: ['query'] } },
  { name: 'list_versions', scope: 'files:read', description: 'List version history of a project.',
    inputSchema: { type: 'object', properties: { ...projectIdProp } } },
  { name: 'write_file', scope: 'files:write',
    description: `Create or overwrite a file. Changing more than ${MAJOR_CHANGE_LINES} lines of an existing file requires user approval; the result then reports a pending approval.`,
    inputSchema: { type: 'object', properties: { ...projectIdProp, path: { type: 'string' }, content: { type: 'string' },
      message: { type: 'string', description: 'Short version message' } }, required: ['path', 'content'] } },
  { name: 'delete_file', scope: 'files:delete', description: 'Request deletion of a file. Always requires user approval.',
    inputSchema: { type: 'object', properties: { ...projectIdProp, path: { type: 'string' } }, required: ['path'] } },
  { name: 'run_command', scope: 'commands:run', description: 'Request a shell command in the isolated runner. Always requires user approval.',
    inputSchema: { type: 'object', properties: { ...projectIdProp, command: { type: 'string' } }, required: ['command'] } },
  { name: 'install_dependency', scope: 'commands:run', description: 'Request installation of an npm package. Always requires user approval.',
    inputSchema: { type: 'object', properties: { ...projectIdProp, package: { type: 'string' } }, required: ['package'] } },
  { name: 'build_preview', scope: 'preview:build', description: 'Request a preview build of the project in the isolated runner. Requires user approval.',
    inputSchema: { type: 'object', properties: { ...projectIdProp } } },
  { name: 'get_preview_status', scope: 'files:read', description: 'Get the latest preview build status, build errors and log tail.',
    inputSchema: { type: 'object', properties: { ...projectIdProp } } },
  { name: 'get_approval_status', scope: 'files:read', description: 'Check the status of an approval request.',
    inputSchema: { type: 'object', properties: { approval_id: { type: 'string' } }, required: ['approval_id'] } },
] as const;

export const visibleTools = (c: ConnectorRow) =>
  TOOLS.filter((t) => c.scopes.includes(t.scope)).map(({ scope: _s, ...t }) => t);

async function resolveProject(c: ConnectorRow, args: Record<string, unknown>): Promise<string> {
  const id = (args.project_id as string | undefined) ?? (c.project_ids.length === 1 ? c.project_ids[0] : undefined);
  if (!id) throw new ToolError('project_id is required (connector has access to several projects). Use list_projects.');
  if (!c.project_ids.includes(id)) throw new ToolError('This connector does not have access to that project.');
  const { data } = await supabaseAdmin.from('projects').select('id')
    .eq('id', id).eq('owner_id', c.owner_id).is('deleted_at', null).maybeSingle();
  if (!data) throw new ToolError('Project not found.');
  return id;
}

const text = (t: string) => ({ content: [{ type: 'text', text: t }] });
const json = (v: unknown) => text(JSON.stringify(v, null, 2));
const looksLikeBadPackage = (p: string) =>
  p.length > 214 || !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9._^~<>=*-]+)?$/i.test(p);

export async function runTool(c: ConnectorRow, name: string, args: Record<string, unknown>) {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) throw new ToolError(`Unknown tool: ${name}`);
  if (!c.scopes.includes(def.scope)) throw new ToolError(`This connector lacks the "${def.scope}" permission.`);
  const actor = { type: 'ai' as const, label: c.platform, connectorId: c.id };

  try {
    switch (name) {
      case 'list_projects': {
        const { data } = await supabaseAdmin.from('projects').select('id, name, description')
          .in('id', c.project_ids).eq('owner_id', c.owner_id).is('deleted_at', null);
        return json(data ?? []);
      }
      case 'list_files': {
        const pid = await resolveProject(c, args);
        return json((await listFiles(pid)).map((f) => ({ path: f.path, size: f.size_bytes })));
      }
      case 'read_file': {
        const pid = await resolveProject(c, args);
        const content = await readFile(pid, str(args.path, 'path'));
        await logActivity(c.owner_id, pid, actor, 'file.read', { path: args.path });
        return text(content);
      }
      case 'search_files': {
        const pid = await resolveProject(c, args);
        return json(await searchFiles(pid, str(args.query, 'query')));
      }
      case 'list_versions': {
        const pid = await resolveProject(c, args);
        return json(await listVersions(pid));
      }
      case 'write_file': {
        const pid = await resolveProject(c, args);
        const path = safePath(args.path);
        const content = typeof args.content === 'string' ? args.content : (() => { throw new ToolError('content is required'); })();
        const message = typeof args.message === 'string' && args.message ? args.message : `Update ${path}`;
        let before: string | null = null;
        try { before = await readFile(pid, path); } catch { before = null; }
        if (before !== null && changedLines(before, content) > MAJOR_CHANGE_LINES) {
          const ap = await createApproval({
            ownerId: c.owner_id, projectId: pid, connectorId: c.id, platform: c.platform, operation: 'write_file',
            payload: { path, content, message }, affectedPaths: [path], risk: 'medium', riskReason: 'Overwrites a large part of an existing file.',
            summary: `Major rewrite of ${path} (${changedLines(before, content)} lines changed)`,
          });
          return text(`PENDING_APPROVAL: this change is large and needs the user's approval. approval_id=${ap.id}. Nothing was written yet.`);
        }
        await writeFile(pid, path, content);
        const v = await commit(pid, message, actor);
        await logActivity(c.owner_id, pid, actor, 'file.write', { path, version: v.number });
        return text(`Saved ${path} (version ${v.number}).`);
      }
      case 'delete_file': {
        const pid = await resolveProject(c, args);
        const path = safePath(args.path);
        await readFile(pid, path); // 404 if it doesn't exist
        const ap = await createApproval({
          ownerId: c.owner_id, projectId: pid, connectorId: c.id, platform: c.platform, operation: 'delete_file',
          payload: { path }, affectedPaths: [path], risk: 'high', riskReason: 'Permanently removes a file from the current project state (restorable from version history).', summary: `Delete ${path}`,
        });
        return text(`PENDING_APPROVAL: deleting files needs the user's approval. approval_id=${ap.id}.`);
      }
      case 'run_command': {
        const pid = await resolveProject(c, args);
        const command = str(args.command, 'command').slice(0, 500);
        const ap = await createApproval({
          ownerId: c.owner_id, projectId: pid, connectorId: c.id, platform: c.platform, operation: 'run_command',
          payload: { command }, affectedPaths: [], risk: 'high', riskReason: 'Runs arbitrary shell commands (in the isolated runner, without network).', summary: `Run: ${command}`,
        });
        return text(`PENDING_APPROVAL: running commands needs the user's approval. approval_id=${ap.id}.`);
      }
      case 'install_dependency': {
        const pid = await resolveProject(c, args);
        const pkg = str(args.package, 'package');
        if (looksLikeBadPackage(pkg)) throw new ToolError('Invalid package name.');
        const ap = await createApproval({
          ownerId: c.owner_id, projectId: pid, connectorId: c.id, platform: c.platform, operation: 'install_dependency',
          payload: { package: pkg }, affectedPaths: ['package.json'], risk: 'medium', riskReason: 'Third-party packages can contain malicious code; install scripts are disabled.', summary: `Install ${pkg}`,
        });
        return text(`PENDING_APPROVAL: installing dependencies needs the user's approval. approval_id=${ap.id}.`);
      }
      case 'build_preview': {
        const pid = await resolveProject(c, args);
        const ap = await createApproval({
          ownerId: c.owner_id, projectId: pid, connectorId: c.id, platform: c.platform, operation: 'build_preview',
          payload: {}, affectedPaths: [], risk: 'low', riskReason: 'Builds project code inside the isolated runner; installs dependencies with scripts disabled.',
          summary: 'Build a preview of the project',
        });
        return text(`PENDING_APPROVAL: building a preview needs the user's approval. approval_id=${ap.id}.`);
      }
      case 'get_preview_status': {
        const pid = await resolveProject(c, args);
        if (!runnerConfigured()) return text('Preview runner is not configured on this server.');
        const b = await latestBuild(pid);
        if (!b) return text('No preview build has been run yet.');
        return json({ status: b.status, error: b.error, version: b.version_number, logTail: (b.logs as string[]).slice(-40) });
      }
      case 'get_approval_status': {
        const id = str(args.approval_id, 'approval_id');
        const { data } = await supabaseAdmin.from('approvals').select('id').eq('id', id).eq('connector_id', c.id).maybeSingle();
        if (!data) throw new ToolError('Approval not found.');
        const ap = runnerConfigured() ? await refreshExecution(c.owner_id, id).catch(() => null) : null;
        const { data: row } = await supabaseAdmin.from('approvals')
          .select('id, status, execution_status, operation, decided_at, execution_result').eq('id', id).single();
        return json(ap ? { ...row, execution_result: ap.execution_result } : row);
      }
    }
  } catch (e: any) {
    if (e instanceof ToolError) throw e;
    throw new ToolError(e?.message ?? 'Tool failed');
  }
  throw new ToolError('Unhandled tool');
}
