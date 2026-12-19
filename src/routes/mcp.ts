import { Router } from 'express';
import { requireConnector } from '../middleware/auth';
import { ToolError, runTool, visibleTools } from '../services/tools';

/**
 * Minimal MCP server over Streamable HTTP (stateless, JSON responses only).
 * Auth: `Authorization: Bearer asc_...` connector token.
 */
export const mcpRouter = Router();
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

mcpRouter.get('/', (_req, res) => res.status(405).set('Allow', 'POST').json({ error: 'Use POST' }));
mcpRouter.delete('/', (_req, res) => res.status(405).end());

mcpRouter.post('/', requireConnector, async (req, res) => {
  const c = req.connector!;
  const handle = async (msg: any) => {
    const id = msg?.id;
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid Request');
    if (id === undefined) return null; // notification

    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params?.protocolVersion;
        return reply({
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'ascent-bridge', version: '0.1.0' },
        });
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: visibleTools(c) });
      case 'tools/call': {
        try {
          const out = await runTool(c, msg.params?.name, (msg.params?.arguments ?? {}) as Record<string, unknown>);
          return reply(out);
        } catch (e) {
          const m = e instanceof ToolError ? e.message : 'Tool failed';
          return reply({ isError: true, content: [{ type: 'text', text: m }] });
        }
      }
      default: return fail(-32601, 'Method not found');
    }
  };

  const body = req.body;
  if (Array.isArray(body)) {
    const results = (await Promise.all(body.map(handle))).filter(Boolean);
    return results.length ? res.json(results) : res.status(202).end();
  }
  const out = await handle(body);
  return out ? res.json(out) : res.status(202).end();
});
