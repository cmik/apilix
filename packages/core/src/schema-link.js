'use strict';

/**
 * Response-schema checks shared by the collection runner and by child requests
 * (`apx.executeRequest`). Pure: no I/O, the schemas and links are injected.
 */

const { validateWithTimeout } = require('./schema-guard');
const { xmlToObject, looksLikeXml } = require('./xml-object');

// Results of the database requests: their `status` is 2200 (success) or 2400 (cut at the size limit), not an HTTP code.
const DATABASE_PROTOCOLS = ['sql', 'redis', 'dynamodb', 'mongodb'];

/**
 * The status a schema link is matched against: the HTTP status, or 200 for a database request that succeeded.
 * null when there is nothing to check (failed request, other protocol, a database result cut at the size limit).
 */
function isTruncatedDatabaseResult(result) {
  return !!result && !result.error && DATABASE_PROTOCOLS.includes(result.protocol) && result.status === 2400;
}

function schemaStatus(result) {
  if (!result || result.error) return null;
  if (!result.protocol || result.protocol === 'http' || result.protocol === 'grpc') return Number.isInteger(result.status) ? result.status : null;
  if (DATABASE_PROTOCOLS.includes(result.protocol)) return result.status === 2200 ? 200 : null;
  return null;
}

const SCHEMA_MODES = ['off', 'warn', 'strict'];

/** Normalise a requested schema mode: unknown/absent -> 'warn'. */
function normalizeSchemaMode(mode) {
  return SCHEMA_MODES.includes(mode) ? mode : 'warn';
}

/** Effective mode of one link under the run-level ceiling. */
function effectiveSchemaMode(runMode, linkMode) {
  if (runMode === 'off' || linkMode === 'off') return 'off';
  const own = SCHEMA_MODES.includes(linkMode) ? linkMode : runMode;
  return runMode === 'warn' && own === 'strict' ? 'warn' : own;
}

/**
 * Pick the link for a response status: exact code ('404'), then class ('4xx'), then 'default'.
 */
function resolveSchemaLink(links, status) {
  if (!Array.isArray(links) || links.length === 0 || !Number.isInteger(status)) return null;
  const exact = String(status);
  const klass = `${Math.floor(status / 100)}xx`;
  const norm = l => String(l && l.match || '').toLowerCase();
  return links.find(l => norm(l) === exact)
    || links.find(l => norm(l) === klass)
    || links.find(l => norm(l) === 'default')
    || null;
}

/**
 * Build the synthetic `Schema: <status>` test for a response, or null when nothing is linked / mode is off.
 * Violation messages never contain response values (see schema-validator).
 *
 * `runMode` is a ceiling: 'off' disables everything, 'warn' downgrades strict links to warn, 'strict' lets each
 * link's own mode apply (a link mode of 'off' still disables that link; a link without a mode inherits the run mode).
 * `ctx` (optional, per run): `{ registry, timedOut: Map }` so the registry is built once and a schema that timed
 * out is not re-validated (and does not stall again) for every further request of the run.
 */
function buildSchemaTest(result, links, schemas, runMode, ctx) {
  if (runMode === 'off') return null;
  // A database result cut at the size limit has no valid JSON to check: it is matched as a 200 and reported as skipped.
  const truncated = isTruncatedDatabaseResult(result);
  const status = truncated ? 200 : schemaStatus(result);
  if (status === null) return null;
  const link = resolveSchemaLink(links, status);
  if (!link) return null;
  const mode = effectiveSchemaMode(runMode, link.mode);
  if (mode === 'off') return null;
  if (truncated) return { name: `Schema: ${status}`, passed: null, error: 'result cut at the size limit, not checked', synthetic: true, skipped: true };

  const name = `Schema: ${status}`;
  const severity = mode === 'strict' ? 'fail' : 'warn';
  const violation = (message) => ({
    name, passed: severity === 'fail' ? false : true, error: message, synthetic: true, schemaSeverity: severity,
  });

  const entry = (Array.isArray(schemas) ? schemas : []).find(s => s && s.id === link.schemaId);
  if (!entry) return violation(`Linked schema "${String(link.schemaId).slice(0, 80)}" was not found`);

  const body = typeof result.body === 'string' ? result.body : '';
  if (body.trim() === '') {
    // Nothing to validate (204 / empty body): a skipped, passing synthetic test rather than a violation.
    return { name, passed: null, error: 'empty body, nothing to validate', synthetic: true, skipped: true };
  }
  let data;
  try {
    data = JSON.parse(body);
  } catch (_) {
    if (!looksLikeXml(body)) return violation('Response body is not valid JSON');
    // An XML response is checked as the object it converts to (see xml-object).
    const xml = xmlToObject(body);
    if (!xml.ok) return violation(`Response body is neither JSON nor valid XML (${xml.error})`);
    data = xml.data;
  }

  const cacheKey = String(link.schemaId);
  const timedOutCache = ctx && ctx.timedOut instanceof Map ? ctx.timedOut : null;
  if (timedOutCache && timedOutCache.has(cacheKey)) return violation(timedOutCache.get(cacheKey));

  const registry = ctx && Array.isArray(ctx.registry)
    ? ctx.registry
    : schemas.filter(s => s && typeof s.name === 'string' && s.schema).map(s => ({ name: s.name, schema: s.schema }));
  const res = validateWithTimeout(entry.schema, data, { schemas: registry, allErrors: true });
  if (res.timedOut || res.unsafePattern) {
    const msg = `Schema "${entry.name}" could not be checked: ${res.errors[0].message}`;
    if (res.timedOut && timedOutCache) timedOutCache.set(cacheKey, `${msg} (skipped for the rest of this run)`);
    return violation(msg);
  }
  if (res.schemaError) return violation(`Schema "${entry.name}" is invalid: ${res.schemaError}`);
  if (res.valid) return { name, passed: true, error: null, synthetic: true };
  const shown = res.errors.slice(0, 5).map(e => `${e.path || '(root)'} ${e.message}`);
  const more = res.errors.length > 5 || res.truncated ? ` (+${res.truncated ? 'more than ' : ''}${res.errors.length - 5} more)` : '';
  return violation(`Does not match schema "${entry.name}": ${shown.join('; ')}${more}`);
}

/**
 * Build the per-run checker used for requests a script launches with `apx.executeRequest()`.
 * Returns `(item, result) => test | null`: the same synthetic `Schema: <status>` test the runner adds to its own
 * requests, looked up from the run's links (by request id) or from the item's own `schemaLinks`.
 * Returns null when checks are off, so callers can skip the work.
 *
 * @param {{ schemas?: any[], links?: Record<string, any[]>, mode?: string, ctx?: { registry?: any[], timedOut?: Map<any,any> } }} opts
 */
function createSchemaChecker({ schemas, links, mode, ctx } = {}) {
  const runMode = normalizeSchemaMode(mode);
  if (runMode === 'off') return null;
  const list = Array.isArray(schemas) ? schemas : [];
  const byId = (links && typeof links === 'object' && !Array.isArray(links)) ? links : {};
  const shared = ctx || {
    registry: list.filter(s => s && typeof s.name === 'string' && s.schema).map(s => ({ name: s.name, schema: s.schema })),
    timedOut: new Map(),
  };
  return function check(item, result) {
    if (!item || !result) return null;
    const own = item.id && Array.isArray(byId[item.id]) ? byId[item.id] : item.request?.apilix?.schemaLinks;
    return buildSchemaTest(result, own, list, runMode, shared);
  };
}

module.exports = {
  SCHEMA_MODES, normalizeSchemaMode, effectiveSchemaMode, resolveSchemaLink, buildSchemaTest, createSchemaChecker, schemaStatus, isTruncatedDatabaseResult,
};
