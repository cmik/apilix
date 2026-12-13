'use strict';

/**
 * POST /api/conformance  { spec, results }  ->  checkConformance() result
 *   spec:    the parsed OpenAPI / Swagger document (the client parses JSON or YAML)
 *   results: [{ requestId?, name, method, url, status, headers?, body? }] taken from a run
 * The validation lives on the server because it runs in a worker with a time limit (schema-guard). Everything is
 * untrusted: sizes are capped, and the whole check has a deadline because the validation is synchronous.
 */

const express = require('express');
const { checkConformance } = require('@apilix/core/openapi-conformance');

const BODY_LIMIT = '30mb';
const MAX_RESULTS = 500;
const MAX_BODY_CHARS = 1_000_000;
const DEADLINE_MS = 20000;
const TIMEOUT_MS = 1000;

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function cleanResults(results) {
  if (!Array.isArray(results) || results.length > MAX_RESULTS) return { error: `results must be an array of at most ${MAX_RESULTS} entries` };
  const out = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (!isPlainObject(r) || typeof r.method !== 'string' || typeof r.url !== 'string' || typeof r.status !== 'number') {
      return { error: `results[${i}] must have a method, a url and a numeric status` };
    }
    if (r.body !== undefined && (typeof r.body !== 'string' || r.body.length > MAX_BODY_CHARS)) {
      return { error: `results[${i}].body must be a string of at most ${MAX_BODY_CHARS} characters` };
    }
    out.push({
      ...(typeof r.requestId === 'string' ? { requestId: r.requestId } : {}),
      name: typeof r.name === 'string' ? r.name.slice(0, 300) : '',
      method: r.method, url: r.url, status: r.status,
      ...(isPlainObject(r.headers) ? { headers: r.headers } : {}),
      ...(typeof r.body === 'string' ? { body: r.body } : {}),
    });
  }
  return { value: out };
}

function createConformanceRouter() {
  const router = express.Router();
  router.use(express.json({ limit: BODY_LIMIT })); // no-op when the app-wide parser already read the body

  router.post('/', (req, res) => {
    const body = req.body;
    if (!isPlainObject(body)) return res.status(400).json({ error: 'JSON object body required' });
    if (!isPlainObject(body.spec) || (!body.spec.openapi && !body.spec.swagger)) {
      return res.status(400).json({ error: 'spec must be an OpenAPI 3.x or Swagger 2.0 document' });
    }
    const results = cleanResults(body.results);
    if (results.error) return res.status(400).json({ error: results.error });
    try {
      return res.json(checkConformance(body.spec, { iterations: [{ results: results.value }] }, { timeoutMs: TIMEOUT_MS, deadlineMs: DEADLINE_MS }));
    } catch (e) {
      // Thrown for a specification that cannot be used (too many operations, ...): a message about the input, not a crash.
      return res.status(422).json({ error: String(e && e.message || e).slice(0, 300) });
    }
  });

  router.use((err, _req, res, _next) => {
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body' });
    return res.status(500).json({ error: 'Conformance check failed' });
  });
  return router;
}

module.exports = { createConformanceRouter, MAX_RESULTS };
