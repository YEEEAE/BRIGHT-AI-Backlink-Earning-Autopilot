// P09 governed message templates with immutable versions and checksums.
// Editing a template creates a new version; prior versions are never mutated.
import { createHash } from 'node:crypto';
import { err } from '../core/errors.mjs';
import { stableStringify } from '../core/outbox.mjs';

export const TEMPLATE_STATUSES = Object.freeze([
  'draft', 'pending_approval', 'active', 'approved', 'archived',
]);

export function renderTemplate(template, variables = {}) {
  const missing = [];
  const text = String(template).replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_, key) => {
    if (variables[key] === undefined || variables[key] === null || variables[key] === '') {
      missing.push(key); return '';
    }
    return String(variables[key]);
  });
  if (missing.length) throw err.validation(`template variables missing: ${[...new Set(missing)].join(', ')}`);
  return text;
}

export function extractTemplateVariables(...texts) {
  const keys = new Set();
  for (const text of texts) {
    for (const match of String(text || '').matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi)) {
      keys.add(match[1].toLowerCase());
    }
  }
  return [...keys].sort();
}

export function templateChecksum({ subject, body, language, variables, disclosures }) {
  return createHash('sha256').update(stableStringify({
    subject: String(subject),
    body: String(body),
    language: String(language || 'ar'),
    variables: Array.isArray(variables) ? variables : [],
    disclosures: Array.isArray(disclosures) ? disclosures : [],
  }), 'utf8').digest('hex');
}

function requireText(value, field, max) {
  if (typeof value !== 'string' || !value.trim()) throw err.validation(`${field} is required`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw err.validation(`${field} exceeds ${max} chars`);
  return trimmed;
}

function cleanTemplateInput(input) {
  const name = requireText(input?.name, 'name', 200);
  const subject = requireText(input?.subject, 'subject', 500);
  if (/[\r\n]/.test(subject)) throw err.validation('subject must not contain line breaks');
  const body = requireText(input?.body, 'body', 100000);
  const language = typeof input?.language === 'string' && input.language.trim()
    ? input.language.trim() : 'ar';
  if (!/^[a-z]{2}(-[A-Z]{2})?$/.test(language)) throw err.validation('language is invalid');
  const variables = [...new Set([
    ...extractTemplateVariables(subject, body),
    ...(Array.isArray(input?.required_variables) ? input.required_variables : []),
  ])].sort();
  for (const key of variables) {
    if (!/^[a-z0-9_]+$/.test(key)) throw err.validation(`invalid template variable ${key}`);
  }
  const disclosures = Array.isArray(input?.disclosures) ? input.disclosures.map(String) : [];
  const status = input?.status || 'active';
  if (!TEMPLATE_STATUSES.includes(status)) {
    throw err.validation(`status must be one of ${TEMPLATE_STATUSES.join(', ')}`);
  }
  if (status === 'approved') {
    throw err.validation('templates are created as draft/active/pending_approval and approved via a reviewer status transition');
  }
  return {
    name, subject, body, language, variables, disclosures, status,
    description: typeof input?.description === 'string' ? input.description.trim().slice(0, 2000) : null,
    category: typeof input?.category === 'string' ? input.category.trim().slice(0, 100) : null,
  };
}

export function createTemplateService({
  store, audit = async () => {}, onVersionCreated = async () => {},
}) {
  async function versionFields(templateId, version, clean, actor) {
    return {
      template_id: templateId,
      version,
      subject: clean.subject,
      body: clean.body,
      language: clean.language,
      variables: clean.variables,
      disclosures: clean.disclosures,
      checksum: templateChecksum(clean),
      created_by: actor,
    };
  }

  async function createTemplate(input, { actor } = {}) {
    if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
    const clean = cleanTemplateInput(input);
    const existing = (await store.select('outreach_templates', {
      where: [['name', 'eq', clean.name]], limit: 1,
    }))[0];
    if (existing) throw err.conflict('a template with this name already exists');
    const template = await store.insert('outreach_templates', {
      name: clean.name,
      subject: clean.subject,
      body: clean.body,
      language: clean.language,
      description: clean.description,
      category: clean.category,
      status: clean.status,
      current_version: 1,
      required_variables: clean.variables,
      disclosures: clean.disclosures,
      created_by: actor.trim(),
      updated_by: null,
      approved_by: null,
      approved_at: null,
    });
    const version = await store.insert('outreach_template_versions',
      await versionFields(template.id, 1, clean, actor.trim()));
    await audit('outreach_template', template.id, 'create', actor.trim(), 'ok', {
      version: 1, checksum: version.checksum, variables: clean.variables,
    });
    return { ...template, version, checksum: version.checksum };
  }

  async function createVersion(templateId, input = {}, { actor } = {}) {
    if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
    const template = await store.get('outreach_templates', templateId);
    if (!template) throw err.notFound('template');
    if (template.status === 'archived') throw err.conflict('archived template cannot receive new versions');
    const merged = {
      name: template.name,
      subject: input.subject ?? template.subject,
      body: input.body ?? template.body,
      language: input.language ?? template.language,
      description: input.description ?? template.description,
      category: input.category ?? template.category,
      required_variables: input.required_variables ?? template.required_variables,
      disclosures: input.disclosures ?? template.disclosures,
      status: input.status ?? 'active',
    };
    const clean = cleanTemplateInput(merged);
    const versionNo = Number(template.current_version) + 1;
    const fields = await versionFields(template.id, versionNo, clean, actor.trim());
    const version = await store.insert('outreach_template_versions', fields);
    const updated = await store.update('outreach_templates', template.id, {
      subject: clean.subject,
      body: clean.body,
      language: clean.language,
      description: clean.description,
      category: clean.category,
      status: clean.status,
      current_version: versionNo,
      required_variables: clean.variables,
      disclosures: clean.disclosures,
      updated_by: actor.trim(),
    });
    await audit('outreach_template', template.id, 'new_version', actor.trim(), 'ok', {
      version: versionNo, checksum: version.checksum,
    });
    await onVersionCreated(updated, version, actor.trim());
    return { ...updated, version, checksum: version.checksum };
  }

  async function setStatus(templateId, status, { actor, role = null, notes = null } = {}) {
    if (!TEMPLATE_STATUSES.includes(status)) {
      throw err.validation(`status must be one of ${TEMPLATE_STATUSES.join(', ')}`);
    }
    if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
    const template = await store.get('outreach_templates', templateId);
    if (!template) throw err.notFound('template');
    if (status === 'approved') {
      let isReviewer = false;
      if (typeof role === 'string' && role.trim()) {
        isReviewer = role.trim() === 'reviewer';
      } else {
        const found = (await store.select('tenant_actors', {
          where: [['name', 'eq', actor.trim()], ['status', 'eq', 'active']], limit: 1,
        }))[0];
        isReviewer = found?.role === 'reviewer';
      }
      if (!isReviewer) throw err.forbidden('only a reviewer can approve an outreach template');
    }
    const patch = { status, updated_by: actor.trim() };
    if (status === 'approved') {
      patch.approved_by = actor.trim();
      patch.approved_at = new Date().toISOString();
    }
    const updated = await store.update('outreach_templates', templateId, patch);
    await audit('outreach_template', templateId, `status_${status}`, actor.trim(), 'ok', { notes });
    return updated;
  }

  async function getVersion(templateId, version = null) {
    const template = await store.get('outreach_templates', templateId);
    if (!template) throw err.notFound('template');
    const wanted = version === null || version === undefined ? template.current_version : Number(version);
    const row = (await store.select('outreach_template_versions', {
      where: [['template_id', 'eq', templateId], ['version', 'eq', wanted]], limit: 1,
    }))[0];
    if (!row) throw err.notFound('template version');
    return row;
  }

  async function versions(templateId) {
    const template = await store.get('outreach_templates', templateId);
    if (!template) throw err.notFound('template');
    return store.select('outreach_template_versions', {
      where: [['template_id', 'eq', templateId]],
      orderBy: [['version', 'asc']],
    });
  }

  return {
    createTemplate,
    createVersion,
    setStatus,
    getVersion,
    versions,
    renderTemplate,
    list: () => store.select('outreach_templates', { orderBy: [['created_at', 'asc']] }),
    get: async (id) => {
      const template = await store.get('outreach_templates', id);
      if (!template) throw err.notFound('template');
      return template;
    },
  };
}
