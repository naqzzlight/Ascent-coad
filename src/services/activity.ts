import { supabaseAdmin } from '../lib/clients';

export interface Actor { type: 'user' | 'ai' | 'system'; label: string; connectorId?: string }

export async function logActivity(
  ownerId: string, projectId: string | null, actor: Actor, action: string, detail: Record<string, unknown> = {},
) {
  const { error } = await supabaseAdmin.from('activity').insert({
    owner_id: ownerId, project_id: projectId, connector_id: actor.connectorId ?? null,
    actor_type: actor.type, actor_label: actor.label, action, detail,
  });
  if (error) console.error('activity log failed', error.message);
  const { error: auditError } = await supabaseAdmin.from('audit_logs').insert({
    owner_id: ownerId, project_id: projectId, connector_id: actor.connectorId ?? null,
    actor_type: actor.type, actor_label: actor.label, action, detail,
  });
  if (auditError) console.error('audit log failed', auditError.message);
}
