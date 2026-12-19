import { supabaseAdmin } from '../lib/clients';
import { HttpError } from '../lib/errors';

export async function getOwnedProject(ownerId: string, projectId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(projectId)) throw new HttpError(404, 'Project not found');
  const { data, error } = await supabaseAdmin
    .from('projects').select('*').eq('id', projectId).eq('owner_id', ownerId).is('deleted_at', null).maybeSingle();
  if (error) throw new HttpError(500, 'Project lookup failed');
  if (!data) throw new HttpError(404, 'Project not found');
  return data;
}
