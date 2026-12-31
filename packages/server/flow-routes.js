'use strict';

const { prepareFlowRun, executePreparedFlowRun, executeFlowDataRun, InputError } = require('@apilix/core');
const { checkFlowData } = require('@apilix/core/flow-data');

const SCHEMA_MODES = ['off', 'warn', 'strict'];

/** What is wrong in the shape of a payload, or null. Also for the flows of the schedules. */
function flowPayloadProblem(body) {
  if (body.schemaMode !== undefined && !SCHEMA_MODES.includes(body.schemaMode)) return "schemaMode must be 'off', 'warn' or 'strict'";
  for (const key of ['collections', 'flows', 'schemas', 'databases']) if (body[key] !== undefined && !Array.isArray(body[key])) return `${key} must be an array`;
  // one list for the flow, or one per collection; anything else must not be read as "nothing to protect"
  const texts = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  const lists = (v, none) => texts(v) || (!!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((l) => texts(l) || (none && l === null)));
  if (body.secretKeys !== undefined && !lists(body.secretKeys, false)) return 'secretKeys must be an array of names, or one per collection id';
  if (body.hiddenKeys !== undefined && !texts(body.hiddenKeys)) return 'hiddenKeys must be an array of names';
  if (body.allowedDomains !== undefined && body.allowedDomains !== null && !lists(body.allowedDomains, true)) return 'allowedDomains must be an array of domains, or an array or null per collection id';
  if (body.only !== undefined && !(Array.isArray(body.only) && body.only.every(Number.isInteger))) return 'only must be the numbers of the rows to run';
  if (body.breakpoints !== undefined && !lists(body.breakpoints, false)) return 'breakpoints must be the ids of blocks per flow id';
  return null;
}

/**
 * `prepareFlowRun` with the databases of the payload.
 * @param {{ aiFn?: Function, aiUnavailable?: string }} ai  What the AI blocks may do: never what the payload says.
 */
function prepareFlow(body, databaseFns, ai = {}) {
  const databases = body.databases || [];
  return prepareFlowRun({
    ...body,
    databases,
    mongoConnections: body.mongoConnections || {},
    // no variables here: each query brings those of the moment, and one a script removed must stay removed
    ...databaseFns(databases, {}),
    aiFn: ai.aiFn,
    aiUnavailable: ai.aiUnavailable,
  });
}

/**
 * POST /api/flow/run: run a flow, its steps streamed as server-sent events (run-id, step-start, step-end, flow-end, error).
 * With `data` (`{ columns, rows }`), once per row: `only` (numbers of rows) and `bail` are those of `executeFlowDataRun`, and so are the events.
 * Pause, resume and stop are those of the Runner: POST /api/run/:runId/pause|resume|stop. Of a flow only: `step` does one
 * block then pauses again, `breakpoints` replaces those of the run (`{ [flowId]: [nodeId] }`).
 * @param {{ runStates: Map<string, { paused: boolean, stopped: boolean }>, databaseFns: (databases: object[], vars: object) => object, flowAi: (req: object) => object }} deps
 *   `flowAi`: what the AI blocks may do for this request (see ai-routes.js). `previewAi`: what one would send.
 */
function registerFlowRoutes(app, { runStates, databaseFns, flowAi = () => ({}), previewAi, heartbeatMs = 15000 }) {
  /** The state of a run of a flow (those of the Runner have no steps), or a 404. */
  const flowState = (req, res) => { const state = runStates.get(req.params.runId); if (state && 'step' in state) return state; res.status(404).json({ error: 'This flow is not running' }); return null; };
  app.post('/api/run/:runId/step', (req, res) => {
    const state = flowState(req, res);
    if (!state) return;
    state.step = 'asked';
    state.paused = false;
    res.json({ ok: true });
  });
  app.post('/api/run/:runId/breakpoints', (req, res) => {
    const breakpoints = req.body && req.body.breakpoints;
    if (breakpoints === undefined || flowPayloadProblem({ breakpoints })) return res.status(400).json({ error: 'breakpoints must be the ids of blocks per flow id' });
    const state = flowState(req, res);
    if (!state) return undefined;
    state.breakpoints = breakpoints;
    return res.json({ ok: true });
  });

  /**
   * What an AI block would send, without calling the AI nor anything else: the flow of the payload is a Start and that block.
   * `variables`: those of the flow at that point, `aiAnswers`: those an AI block had answered, `lastResponse`: what it attaches, `aiSettings`: the limits of the AI settings.
   */
  app.post('/api/flow/ai-preview', async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const problem = flowPayloadProblem(body);
    if (problem) return res.status(400).json({ error: problem });
    const nodes = body.flow && Array.isArray(body.flow.nodes) ? body.flow.nodes : [];
    if (nodes.length !== 2 || nodes[0]?.type !== 'start' || nodes[1]?.type !== 'ai' || nodes[1].data?.mode === 'saved') return res.status(400).json({ error: 'the flow of a preview is a Start block and an AI block' });
    const { lastResponse, aiAnswers } = body;
    if (aiAnswers !== undefined && !(Array.isArray(aiAnswers) && aiAnswers.every((x) => typeof x === 'string'))) return res.status(400).json({ error: 'aiAnswers must be names of variables' });
    if (lastResponse !== undefined && (!lastResponse || typeof lastResponse !== 'object' || Array.isArray(lastResponse))) return res.status(400).json({ error: 'lastResponse must be an object' });
    let built = null;
    let step = null;
    const aiFn = async (input) => {
      built = previewAi(input, body.aiSettings);
      throw Object.assign(new Error('preview'), { notSent: true });
    };
    try {
      const prepared = prepareFlow({ ...body, flows: [], collections: [], databases: [] }, databaseFns, { aiFn });
      await executePreparedFlowRun(prepared, { lastResponse, aiAnswers, collectSteps: false, tellVariables: true, onEvent: (event, data) => { if (event === 'step-end' && data.type === 'ai') step = data; } });
    } catch (err) {
      if (err instanceof InputError) return res.status(400).json({ error: err.message, issues: err.issues || [] });
      console.error('Flow error:', err);
      return res.status(500).json({ error: 'The preview could not be made' });
    }
    if (!built) return res.status(400).json({ error: (step && step.message) || 'The preview could not be made' });
    return res.json({ ...built, notes: [...((step && step.notes) || []), ...built.notes] });
  });

  app.post('/api/flow/run', async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const problem = flowPayloadProblem(body);
    if (problem) return res.status(400).json({ error: problem });
    let prepared;
    try {
      if (body.data !== undefined) checkFlowData(body.data);
      prepared = prepareFlow(body, databaseFns, flowAi(req));
    } catch (err) {
      if (err instanceof InputError) return res.status(400).json({ error: err.message, issues: err.issues || [] });
      console.error('Flow error:', err);
      return res.status(500).json({ error: err.message });
    }

    const { runId } = prepared;
    const runState = { paused: false, stopped: false, step: null, breakpoints: body.breakpoints };
    runStates.set(runId, runState);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    // the page was closed or reloaded: nobody is left to stop the flow, nor to resume its cleanup
    res.on('close', () => { runState.stopped = true; runState.paused = false; runState.step = null; });
    const send = (event, data) => { if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    // a wait or a pause sends nothing: a proxy in between would close the connection, and stop the flow
    const heartbeat = setInterval(() => { if (!res.destroyed) res.write(': heartbeat\n\n'); }, heartbeatMs);
    try {
      const options = { runState, onEvent: send, collectSteps: false, tellVariables: true };
      if (body.data === undefined) await executePreparedFlowRun(prepared, options);
      else await executeFlowDataRun(prepared, body.data, { ...options, only: body.only, bail: body.bail === true });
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

module.exports = { registerFlowRoutes, flowPayloadProblem, prepareFlow };
