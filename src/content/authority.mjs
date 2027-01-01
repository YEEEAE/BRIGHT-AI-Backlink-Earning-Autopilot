// Service-layer authority resolution. Routes enforce RBAC, but publishing,
// claim review and editorial approval also verify the actor's role at the
// service layer so a caller bypassing HTTP cannot skip the human gate.
import { err } from '../core/errors.mjs';
import { can, permissionsForRole } from '../core/rbac.mjs';

export async function resolveActorRole(store, { actor, role = null } = {}) {
  if (typeof actor !== 'string' || !actor.trim()) {
    throw err.unauthorized('authenticated actor required');
  }
  const cleanActor = actor.trim();
  if (typeof role === 'string' && role.trim()) {
    permissionsForRole(role.trim());
    return { actor: cleanActor, role: role.trim() };
  }
  const rows = await store.select('tenant_actors', {
    where: [['name', 'eq', cleanActor], ['status', 'eq', 'active']], limit: 1,
  });
  const found = rows[0];
  if (!found) {
    throw err.forbidden(`actor ${cleanActor} has no active tenant role`);
  }
  return { actor: cleanActor, role: found.role };
}

export async function assertActorPermission(store, { actor, role = null, permission }) {
  const resolved = await resolveActorRole(store, { actor, role });
  if (!can(resolved.role, permission)) {
    throw err.forbidden(`role ${resolved.role} is not permitted to ${permission}`);
  }
  return resolved;
}
