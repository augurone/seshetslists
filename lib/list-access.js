import { requestError, uuidPattern } from './security.js';

export const requireId = (value = '') => {
    if (typeof value !== 'string' || !uuidPattern.test(value)) throw requestError(400, 'Invalid record ID.');

    return value;
};

export const selectedIds = (values = []) => {
    if (!Array.isArray(values) || !values.length) throw requestError(400, 'Select at least one record.');

    return [...new Set(values.map(requireId))];
};

export const requireOwner = (actor) => {
    if (!actor) throw requestError(403, 'This action requires an app owner.');

    const { role = '' } = actor;

    if (role !== 'owner') throw requestError(403, 'This action requires an app owner.');
};

export const listAccessFields = `a.admin_id, administrator.name AS admin_name,
  EXISTS(SELECT 1 FROM list_coadmins ca WHERE ca.list_id = l.id AND ca.admin_id = ?1) AS coadmin,
  EXISTS(SELECT 1 FROM private_list_rosters p WHERE p.list_id = l.id) AS roster_private`;

export const listAccessJoins = `LEFT JOIN list_administration a ON a.list_id = l.id
  LEFT JOIN admin_accounts administrator ON administrator.id = a.admin_id`;

export const pendingListAdmin = `a.removed_at IS NULL AND a.password_hash IS NULL AND (
  EXISTS (SELECT 1 FROM list_coadmins lc WHERE lc.list_id = r.list_id AND lc.admin_id = a.id)
  OR EXISTS (SELECT 1 FROM list_administration la WHERE la.list_id = r.list_id AND la.admin_id = a.id)
)`;

export const listAccess = (
    { coadmin = false, roster_private: rosterPrivate = false, ...list } = {},
    { role = '', id = '' } = {},
    { ownerName = '' } = {}
) => {
    const { admin_name: adminName = '', admin_id: adminId = '' } = list;
    const assigned = Boolean(id && (id === adminId || coadmin));

    return { ...list, admin_name: adminName ?? ownerName, can_manage: role === 'owner' || assigned, roster_private: Boolean(rosterPrivate) };
};

export const canViewRoster = ({ can_manage: manage = false, roster_private: privateRoster = false } = {}) => manage || !privateRoster;

export const accessibleList = async (database, id, actor, config, manage = false) => {
    if (!actor) throw requestError(401, 'Sign in again to continue.');

    const { id: actorId = '' } = actor;
    const { rows: [row = false] = [] } = await database.query(`SELECT l.*, ${listAccessFields} FROM lists l
        ${listAccessJoins} WHERE l.id = ?2`, [actorId, requireId(id)]);

    if (!row) throw requestError(404, 'Mailing list not found.');

    const list = listAccess(row, actor, config);
    const { can_manage: canManage = false } = list;

    if (manage && !canManage) throw requestError(403, 'This list can only be changed by an assigned admin, co-admin, or app owner.');

    return list;
};

// Jobs from the primary owner and public signups have no delegated administrator.
export const canManageQueuedList = async (client, config, {
    list_id: listId = '', admin_id: adminId = '', active_admin: active = '', coowner = false
} = {}) => {
    if (adminId === null) return true;

    if (!active || active !== adminId) return false;

    const actor = { id: adminId, role: coowner ? 'owner' : 'admin' };
    const { can_manage: manage = false } = await accessibleList(client, listId, actor, config);

    return manage;
};
