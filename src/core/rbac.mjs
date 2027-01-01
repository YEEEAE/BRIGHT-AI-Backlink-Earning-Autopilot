// RBAC (P04-04): tenant-bound actor roles and permission matrix. API keys are
// random high-entropy secrets; only their SHA-256 hash is stored, and the key
// itself is returned once at issuance and never logged or persisted.
import { createHash, randomBytes } from 'node:crypto';
import { err } from './errors.mjs';

export const ROLES = ['operator', 'reviewer'];

const OPERATOR = [
  'tenant:read',
  'research:read', 'research:write', 'research:ingest', 'research:verify',
  'research:generate_article',
  'evidence:read', 'evidence:create',
  'opportunity:read', 'opportunity:create', 'opportunity:update', 'opportunity:score', 'opportunity:scores:read',
  'outreach:read', 'outreach:write', 'outreach:draft', 'outreach:submit',
  'outreach:send', 'outreach:queue', 'outreach:update',
  // P09 outreach governance: operators manage contacts/campaigns/templates,
  // suppression intake and delivery, but cannot approve or reject messages.
  'outreach:contact:read', 'outreach:contact:create', 'outreach:contact:update',
  'outreach:suppression:read', 'outreach:suppression:create',
  'outreach:campaign:read', 'outreach:campaign:create', 'outreach:campaign:update',
  'outreach:template:read', 'outreach:template:create', 'outreach:template:update',
  'outreach:analytics:read', 'outreach:relationship:read',
  'outreach:approval:read', 'outreach:delivery:read',
  'backlink:read', 'backlink:register', 'backlink:check',
  'jobs:read', 'jobs:manage',
  'outbox:read', 'outbox:enqueue',
  'sources:read', 'sources:register', 'providers:read', 'providers:manage',
  'analytics:read', 'analytics:import', 'discovery:read', 'discovery:create',
  'aeo:read', 'aeo:create',
  // P08 content intelligence: operators draft briefs, generate, validate and
  // request evidence; they cannot approve claims, briefs or publications.
  'content_brief:read', 'content_brief:create', 'content_brief:submit_review',
  'claim:read', 'claim:create', 'claim:request_evidence',
  'editorial:validate', 'editorial:read',
  'article:generate_from_brief',
  'article_approval:read',
];

const REVIEWER = [
  'tenant:read',
  'research:read', 'research:approve_statistic', 'research:reject_statistic',
  'article:approve_publication', 'article:reject_publication',
  'evidence:read', 'evidence:review',
  // P08: reviewers approve briefs/claims and run validation, never publish
  // without a passing validation bound to the exact content snapshot.
  'content_brief:read', 'content_brief:review',
  'claim:read', 'claim:review',
  'editorial:validate', 'editorial:read',
  'article_approval:read',
  'sources:read', 'sources:review', 'providers:read', 'analytics:read',
  'discovery:read', 'discovery:review', 'aeo:read',
  'opportunity:read', 'opportunity:approve', 'opportunity:reject', 'opportunity:scores:read',
  'outreach:read', 'outreach:approve', 'outreach:reject',
  'outreach:contact:read', 'outreach:suppression:read',
  'outreach:campaign:read', 'outreach:template:read', 'outreach:template:approve',
  'outreach:analytics:read', 'outreach:relationship:read',
  'outreach:approval:read', 'outreach:delivery:read',
  'outreach:invalidate',
  'backlink:read', 'jobs:read', 'outbox:read',
];

export const ROLE_PERMISSIONS = Object.freeze({
  operator: Object.freeze([...new Set(OPERATOR)]),
  reviewer: Object.freeze([...new Set(REVIEWER)]),
});

export function permissionsForRole(role) {
  const list = ROLE_PERMISSIONS[role];
  if (!list) throw err.validation(`unknown role ${role}`);
  return new Set(list);
}

export function can(role, permission) {
  return Boolean(ROLE_PERMISSIONS[role]?.includes(permission));
}

export function assertCan(role, permission) {
  if (!can(role, permission)) {
    throw err.forbidden(`role ${role} is not permitted to ${permission}`);
  }
}

export function hashApiKey(rawKey) {
  return createHash('sha256').update(String(rawKey), 'utf8').digest('hex');
}

export function generateApiKey() {
  const key = `apk_${randomBytes(32).toString('base64url')}`;
  return { key, hash: hashApiKey(key), hint: key.slice(0, 10) };
}

export function validateActorInput(input) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name) throw err.validation('actor name is required');
  if (name.length > 200) throw err.validation('actor name exceeds 200 chars');
  if (!ROLES.includes(input?.role)) throw err.validation(`role must be one of ${ROLES.join(', ')}`);
  return { name, role: input.role };
}
