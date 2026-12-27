'use strict';

/**
 * Load test routes (the app's version of `apilix load`):
 *   POST /api/load             multipart { data: JSON, csvFile? } -> text/event-stream
 *                              events: load-id { loadId, hosts, profile }, progress {...}, report { report }, error { error }
 *                              a refusal comes as JSON before the stream: 400 bad input, 409 { code: 'limits' | 'hosts' | 'busy', details }
 *   POST /api/load/:id/stop    ends the run early; the report of what was measured still comes on the stream
 *
 * `data` is a collection-run payload plus { profile, thresholds?, abortErrorRatePct?, noScripts?, confirm?: { large, hosts } }.
 * One load test at a time. HTTP requests only. Not exposed over MCP.
 */

const crypto = require('node:crypto');
const { runLoad, LoadInputError, LoadGuardError } = require('@apilix/core/load-runner');

const MAX_JSON_ROWS = 100000;

function pickPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new LoadInputError('"data" must be a JSON object');
  if (raw.collection === undefined || typeof raw.collection !== 'object' || raw.collection === null) throw new LoadInputError('Missing collection in body');
  if (raw.allCollectionItems !== undefined && !Array.isArray(raw.allCollectionItems)) throw new LoadInputError('allCollectionItems must be an array');
  if (raw.schemas !== undefined && !Array.isArray(raw.schemas)) throw new LoadInputError('schemas must be an array');
  if (raw.links !== undefined && (typeof raw.links !== 'object' || raw.links === null || Array.isArray(raw.links))) throw new LoadInputError('links must be an object keyed by request id');
  if (raw.schemaMode !== undefined && !['off', 'warn', 'strict'].includes(raw.schemaMode)) throw new LoadInputError("schemaMode must be 'off', 'warn' or 'strict'");
  // Only what a load test uses is passed on: no database connection, no function.
  const out = {};
  for (const key of ['collection', 'allCollectionItems', 'environment', 'collectionVariables', 'globals', 'cookies', 'delay', 'executeChildRequests', 'conditionalExecution',
    'schemaMode', 'schemas', 'links', 'mockBase', 'profile', 'thresholds', 'abortErrorRatePct', 'noScripts', 'secretKeys', 'allowedDomains']) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  return out;
}

/** Reads the `csvFile` upload; one that is too large, or malformed, is a JSON 400, not a server error. */
const takeDataFile = (upload) => (req, res, next) => upload.single('csvFile')(req, res, (err) => {
  if (!err) return next();
  const tooLarge = { LIMIT_FILE_SIZE: 'The data file is too large', LIMIT_FIELD_VALUE: 'The collection to run is too large' };
  return res.status(400).json({ error: tooLarge[err.code] || `Invalid upload: ${err.message}` });
});

function registerLoadRoutes(app, { upload }) {
  const loads = new Map(); // id -> AbortController (at most one)

  app.post('/api/load/:loadId/stop', (req, res) => {
    const controller = loads.get(req.params.loadId);
    if (controller) controller.abort();
    res.json({ ok: true });
  });

  // A busy server refuses before buffering an upload; a bad upload (too large) is a JSON 400, not the default error page.
  const busy = (_req, res, next) => (loads.size > 0 ? res.status(409).json({ error: 'A load test is already running', code: 'busy' }) : next());
  const takeFile = takeDataFile(upload);

  app.post('/api/load', busy, takeFile, async (req, res) => {
    if (loads.size > 0) return res.status(409).json({ error: 'A load test is already running', code: 'busy' }); // another one slipped in during the upload
    const loadId = crypto.randomBytes(8).toString('hex');
    const controller = new AbortController();
    loads.set(loadId, controller);
    let streaming = false;
    const send = (event, data) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    try {
      let raw;
      try { raw = JSON.parse((req.body && req.body.data) || '{}'); } catch (_) { throw new LoadInputError('"data" is not valid JSON'); }
      const confirm = raw && typeof raw.confirm === 'object' && raw.confirm ? raw.confirm : {};
      const payload = pickPayload(raw);
      let csvText = null;
      let jsonRows = null;
      if (req.file) {
        const content = req.file.buffer.toString('utf-8').trim();
        if (content.startsWith('[')) {
          try { jsonRows = JSON.parse(content); } catch (_) { throw new LoadInputError('The JSON data file is not valid JSON'); }
          if (!Array.isArray(jsonRows) || jsonRows.length > MAX_JSON_ROWS) throw new LoadInputError(`The JSON data file must be an array of at most ${MAX_JSON_ROWS} rows`);
        } else {
          csvText = content;
        }
      }

      res.on('close', () => controller.abort()); // the client left: stop the load
      const report = await runLoad(payload, {
        confirmLarge: confirm.large === true,
        confirmHosts: confirm.hosts === true,
        signal: controller.signal,
        csvText,
        jsonRows,
        onReady: (info) => {
          streaming = true;
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
          send('load-id', { loadId, ...info });
        },
        onProgress: (snapshot) => send('progress', snapshot),
      });
      send('report', { report });
      res.end();
    } catch (err) {
      if (streaming) {
        send('error', { error: err.message });
        return res.end();
      }
      if (err instanceof LoadGuardError) return res.status(409).json({ error: err.message, code: err.code, details: err.details });
      if (err instanceof LoadInputError) return res.status(400).json({ error: err.message });
      console.error('Load test error:', err);
      return res.status(500).json({ error: err.message });
    } finally {
      loads.delete(loadId);
    }
  });
}

module.exports = { registerLoadRoutes, takeDataFile, pickPayload };
