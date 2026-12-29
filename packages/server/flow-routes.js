'use strict';

const { prepareFlowRun, executePreparedFlowRun, InputError } = require('@apilix/core');

const SCHEMA_MODES = ['off', 'warn', 'strict'];

/**
 * POST /api/flow/run: run a flow, its steps streamed as server-sent events (run-id, step-start, step-end, flow-end, error).
 * Pause, resume and stop are those of the Runner: POST /api/run/:runId/pause|resume|stop.
 * @param {{ runStates: Map<string, { paused: boolean, stopped: boolean }>, databaseFns: (databases: object[], vars: object) => object }} deps
 */
function registerFlowRoutes(app, { runStates, databaseFns, heartbeatMs = 15000 }) {
  app.post('/api/flow/run', async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    if (body.schemaMode !== undefined && !SCHEMA_MODES.includes(body.schemaMode)) {
      return res.status(400).json({ error: "schemaMode must be 'off', 'warn' or 'strict'" });
    }
    for (const key of ['collections', 'schemas', 'databases']) {
      if (body[key] !== undefined && !Array.isArray(body[key])) return res.status(400).json({ error: `${key} must be an array` });
    }
    // one list for the flow, or one per collection; anything else must not be read as "nothing to protect"
    const texts = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
    const lists = (v, none) => texts(v) || (!!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((l) => texts(l) || (none && l === null)));
    if (body.secretKeys !== undefined && !lists(body.secretKeys, false)) return res.status(400).json({ error: 'secretKeys must be an array of names, or one per collection id' });
    if (body.allowedDomains !== undefined && body.allowedDomains !== null && !lists(body.allowedDomains, true)) return res.status(400).json({ error: 'allowedDomains must be an array of domains, or an array or null per collection id' });
    let prepared;
    try {
      const databases = body.databases || [];
      prepared = prepareFlowRun({
        ...body,
        databases,
        mongoConnections: body.mongoConnections || {},
        // no variables here: each query brings those of the moment, and one a script removed must stay removed
        ...databaseFns(databases, {}),
      });
    } catch (err) {
      if (err instanceof InputError) return res.status(400).json({ error: err.message, issues: err.issues || [] });
      console.error('Flow error:', err);
      return res.status(500).json({ error: err.message });
    }

    const { runId } = prepared;
    const runState = { paused: false, stopped: false };
    runStates.set(runId, runState);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    // the page was closed or reloaded: nobody is left to stop the flow
    res.on('close', () => { runState.stopped = true; });
    const send = (event, data) => { if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    // a wait or a pause sends nothing: a proxy in between would close the connection, and stop the flow
    const heartbeat = setInterval(() => { if (!res.destroyed) res.write(': heartbeat\n\n'); }, heartbeatMs);
    try {
      await executePreparedFlowRun(prepared, { runState, onEvent: send, collectSteps: false });
    } catch (err) {
      console.error('Flow error:', err);
      send('error', { error: err.message });
    } finally {
      clearInterval(heartbeat);
      runStates.delete(runId);
      res.end();
    }
  });
}

module.exports = { registerFlowRoutes };
