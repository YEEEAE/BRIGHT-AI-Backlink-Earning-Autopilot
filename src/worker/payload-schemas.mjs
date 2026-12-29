// Versioned job payload schemas (P05-03). Each job type validates its payload
// before a handler runs. Unknown types, unsupported schema versions and
// malformed fields fail as PAYLOAD_INVALID (permanent, dead-lettered).
import { PayloadInvalidError } from '../core/job-errors.mjs';

export const JOB_SCHEMA_VERSION = 1;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function requireString(obj, field, { max = 300, required = true } = {}) {
  const value = obj?.[field];
  if (value === undefined || value === null || value === '') {
    if (!required) return null;
    throw new PayloadInvalidError(`${field} is required`);
  }
  if (typeof value !== 'string') throw new PayloadInvalidError(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) throw new PayloadInvalidError(`${field} must not be blank`);
  if (trimmed.length > max) throw new PayloadInvalidError(`${field} exceeds ${max} chars`);
  return trimmed;
}

function assertOnly(obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new PayloadInvalidError(`unknown payload field ${key}`);
  }
}

function requireSourceObject(obj) {
  const source = obj?.source;
  if (!isPlainObject(source)) throw new PayloadInvalidError('source must be an object');
  const allowed = ['publisher', 'title', 'source_type', 'source_url', 'canonical_url', 'publication_date', 'feed_url'];
  assertOnly(source, allowed);
  for (const field of ['publisher', 'title', 'source_type', 'source_url']) {
    requireString(source, field, { max: 2000 });
  }
  if (source.publication_date !== undefined && source.publication_date !== null
    && (typeof source.publication_date !== 'string' || Number.isNaN(Date.parse(source.publication_date)))) {
    throw new PayloadInvalidError('source.publication_date must be a valid date');
  }
  return { ...source };
}

function assertPeriod(obj, { required = true } = {}) {
  const value = obj?.period;
  if (value === undefined || value === null) {
    if (!required) return null;
    throw new PayloadInvalidError('period is required (UTC YYYY-MM)');
  }
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    throw new PayloadInvalidError('period must be UTC YYYY-MM');
  }
  return value;
}

const defs = {
  discover: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'source'],
    validate(payload) {
      const source = requireSourceObject(payload);
      return {
        source,
        actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined,
      };
    },
  },
  ingest: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'source_id', 'topic_id'],
    validate(payload) {
      return {
        source_id: requireString(payload, 'source_id', { max: 200 }),
        topic_id: requireString(payload, 'topic_id', { max: 200 }),
        actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined,
      };
    },
  },
  extract: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'source_id', 'topic_id', 'source_text'],
    validate(payload) {
      let sourceText = null;
      if (payload.source_text !== undefined && payload.source_text !== null) {
        if (typeof payload.source_text !== 'string') {
          throw new PayloadInvalidError('source_text must be a string');
        }
        if (payload.source_text.length > 200_000) {
          throw new PayloadInvalidError('source_text exceeds 200000 chars');
        }
        sourceText = payload.source_text;
      }
      return {
        source_id: requireString(payload, 'source_id', { max: 200 }),
        topic_id: requireString(payload, 'topic_id', { max: 200 }),
        source_text: sourceText,
        actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined,
      };
    },
  },
  verify: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'statistic_id'],
    validate(payload) {
      return {
        statistic_id: requireString(payload, 'statistic_id', { max: 200 }),
        actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined,
      };
    },
  },
  generate_article: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'topic_id', 'slug'],
    validate(payload) {
      return {
        topic_id: requireString(payload, 'topic_id', { max: 200 }),
        slug: requireString(payload, 'slug', { required: false, max: 120 }) || null,
        actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined,
      };
    },
  },
  monthly_refresh: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'article_id', 'period'],
    validate(payload) {
      return {
        article_id: requireString(payload, 'article_id', { required: false, max: 200 }) || null,
        period: assertPeriod(payload, { required: false }),
        actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined,
      };
    },
  },
  source_revalidate: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'source_id', 'period'],
    validate(payload) {
      return {
        source_id: requireString(payload, 'source_id', { max: 200 }),
        period: payload.period === undefined || payload.period === null
          ? null : assertPeriod(payload),
        actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined,
      };
    },
  },
  backlink_check: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'backlink_id'],
    validate(payload) {
      return {
        backlink_id: requireString(payload, 'backlink_id', { max: 200 }),
        actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined,
      };
    },
  },
  trusted_source_revalidate: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'source_id'],
    validate(payload) { return { source_id: requireString(payload, 'source_id', { max: 200 }), actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined }; },
  },
  analytics_import: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'batch_id'],
    validate(payload) { return { batch_id: requireString(payload, 'batch_id', { max: 200 }), actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined }; },
  },
  candidate_normalize: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'candidate_id'],
    validate(payload) { return { candidate_id: requireString(payload, 'candidate_id', { max: 200 }), actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined }; },
  },
  provider_query: {
    version: JOB_SCHEMA_VERSION,
    fields: ['schema_version', 'actor', 'provider_id', 'request'],
    validate(payload) {
      const provider_id = requireString(payload, 'provider_id', { max: 100 });
      const request = payload.request === undefined ? {} : payload.request;
      if (!isPlainObject(request)) throw new PayloadInvalidError('request must be an object');
      return { provider_id, request, actor: requireString(payload, 'actor', { required: false, max: 200 }) || undefined };
    },
  },
};

export const JOB_PAYLOAD_SCHEMAS = Object.freeze(Object.fromEntries(
  Object.entries(defs).map(([type, def]) => [type, Object.freeze({
    version: def.version,
    fields: Object.freeze([...def.fields]),
    validate: def.validate,
  })]),
));

export function validateJobPayload(jobType, payload) {
  const schema = JOB_PAYLOAD_SCHEMAS[jobType];
  if (!schema) throw new PayloadInvalidError(`unknown job_type ${jobType}`);
  if (!isPlainObject(payload)) throw new PayloadInvalidError('job payload must be a JSON object');
  const version = payload.schema_version === undefined ? 1 : payload.schema_version;
  if (!Number.isInteger(version) || version <= 0) {
    throw new PayloadInvalidError('schema_version must be a positive integer');
  }
  if (version !== schema.version) {
    throw new PayloadInvalidError(`unsupported schema_version ${version} for ${jobType} (supported ${schema.version})`);
  }
  assertOnly(payload, schema.fields);
  const clean = schema.validate(payload);
  return { schema_version: version, ...clean };
}
