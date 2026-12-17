import { RequestError, uuidPattern } from './security.js';

export function requireId(value) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) throw new RequestError(400, 'Invalid record ID.');
  return value;
}

export function selectedIds(values) {
  if (!Array.isArray(values) || !values.length) throw new RequestError(400, 'Select at least one record.');
  return [...new Set(values.map(requireId))];
}

export function requireOwner(actor) {
  if (actor?.role !== 'owner') throw new RequestError(403, 'This action requires an app owner.');
}

export const listAccessFields = `a.admin_id, administrator.name AS admin_name,
  EXISTS(SELECT 1 FROM list_coadmins ca WHERE ca.list_id = l.id AND ca.admin_id = ?1) AS coadmin`;

export const listAccessJoins = `LEFT JOIN list_administration a ON a.list_id = l.id
  LEFT JOIN admin_accounts administrator ON administrator.id = a.admin_id`;

export const pendingListAdmin = `a.removed_at IS NULL AND a.password_hash IS NULL AND (
  EXISTS (SELECT 1 FROM list_coadmins lc WHERE lc.list_id = r.list_id AND lc.admin_id = a.id)
  OR EXISTS (SELECT 1 FROM list_administration la WHERE la.list_id = r.list_id AND la.admin_id = a.id)
)`;

export function listAccess(row, actor, config) {
  const { coadmin, ...list } = row;
  return { ...list, admin_name: list.admin_name ?? config.ownerName,
    can_manage: actor.role === 'owner' || (actor.id !== null && (actor.id === list.admin_id || Boolean(coadmin))) };
}

export async function accessibleList(database, id, actor, config, manage = false) {
  if (!actor) throw new RequestError(401, 'Sign in again to continue.');
  const { rows: [row] } = await database.query(`SELECT l.*, ${listAccessFields} FROM lists l
    ${listAccessJoins} WHERE l.id = ?2`, [actor.id, requireId(id)]);
  if (!row) throw new RequestError(404, 'Mailing list not found.');
  const list = listAccess(row, actor, config);
  if (manage && !list.can_manage) throw new RequestError(403, 'This list can only be changed by an assigned admin, co-admin, or app owner.');
  return list;
}
