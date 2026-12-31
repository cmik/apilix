'use strict';

/** Tools for the active environment, saved response examples, response schemas (operations in content-ops.js) and flows (flow-ops.js). */

const ops = require('./ops');
const content = require('./content-ops');
const flows = require('./flow-ops');
const flowEdit = require('./flow-edit-ops');
const { findNode } = require('./model');
const { WorkspaceError } = require('./workspace');
const { UNTRUSTED, READ_ONLY, REF, COLLECTION_ID, ENV_ID } = require('./tools');

const MAX_BODY_SHOWN = 4000;

const FLOW_REF = { type: 'string', minLength: 1, maxLength: 200, description: 'Id or name of the flow, from list_flows.' };
const FLOW_NAME = { type: 'string', minLength: 1, maxLength: 120 };
const ARRANGE = { type: 'boolean', description: 'Put all the blocks in columns again. A new flow always is; otherwise new blocks go next to the one before them.' };
const FLOW_BLOCKS = {
  type: 'array', minItems: 1, maxItems: 200, description: 'Blocks as get_flow gives them.',
  items: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: { type: 'string', minLength: 1, maxLength: 200, description: 'Yours to choose for a new block: letters, digits, "-", "_".' },
      type: { type: 'string', enum: ['start', 'request', 'wait', 'condition', 'switch', 'loop', 'parallel', 'flow', 'script', 'ai', 'variable', 'delay', 'end', 'cleanup'] },
      label: { type: 'string', maxLength: 200 },
      note: { type: 'string', maxLength: 5000, description: 'What the user should know about this block, 2000 characters at most. Shown by an icon on it. "" takes it away.' },
      name: { type: 'string', maxLength: 200, description: 'From get_flow, ignored: a block takes the name of its request or flow.' },
      collection: { description: 'request, wait, script: collection id from list_collections. null for a script without one (no network, no secret).' },
      request: { type: 'string', minLength: 1, maxLength: 600, description: 'request, wait: its ref from list_requests.' },
      flow: { type: 'string', minLength: 1, maxLength: 200, description: 'flow: id or name of the flow to run.' },
      environment: { description: 'start: environment id from list_collections, or null for the one the user has open.' },
      settings: { type: 'object' },
      outputs: { type: 'object', description: 'Output name -> id of the next block, e.g. { "success": "b2" }.' },
    },
  },
};
/** What the agent needs to know to write blocks. */
const FLOW_HELP = 'Exactly one start block, and one cleanup block at most: nothing leads to them, and what hangs from the cleanup runs when the flow is over, whatever happened ({{flowStatus}} is passed, failed or stopped). Outputs: start, cleanup, variable, delay: next; request, flow, script, ai: success, failure; wait: ready, timeout, failure; condition: true, false; switch: the id of each of its cases, other; loop: each, done (the path of `each` comes back by itself: do not link its last block); parallel: b1 to b8, done (do not join the branches); end: none. Settings: '
  + 'start { inputs: [{ name, value, description }] }; request { retries, retryDelay }; wait (sends its request again until its rules are true; they read its own response) { match, rules (as for condition, without from), interval, timeout } in milliseconds; variable { name, mode: "value", value } or { name, mode: "response", from, pick: "json"|"header"|"status"|"body", path, header }; '
  + 'condition { match: "all"|"any", rules: [{ on: "response", from, assertion: { type: "status"|"time"|"header"|"json"|"body", op, name, path, value } } or { on: "variable", name, path, op, value }] }; '
  + 'switch { mode: "value", value } or { mode: "response", from, pick, path, header }, with cases: [{ id: "c1" to "c10", name, op: "equals"|"not-equals"|"contains"|"gt"|"gte"|"lt"|"lte", value }] (the first that is true wins, else `other`; a case keeps its id when it is moved); '
  + 'loop { mode: "list", from, path } or { mode: "variable", variable } or { mode: "count", count }, with max, together, itemVar, indexVar; parallel { branches, onFailure: "stop"|"wait" }; flow { inputs: [{ name, value }] }; '
  + 'script { script } (JavaScript with apx, apx.flow.get/set and apx.flow.response("block label")); ai { prompt, system, name (the variable that takes the answer), output: "text"|"json", with "json" fields: [{ name, type: "text"|"number"|"boolean"|"list", description }] (each is then {{name.field}}), attach: true to add a response, with from, pick, path, header; maxTokens, timeout in milliseconds; mode: "live"|"saved", with "saved" the answer to use without calling the AI } (it calls the AI chosen in the settings of the app, 20 times per run at most: never put a credential in its texts, nor ask it for what a condition or a script can compute); delay { ms }; end { status: "success"|"failure", message, values: [{ name, value, description }] }. '
  + '`from` is the id of a request or wait block, "" for the last response. Values can use {{variables}}.';
const FLOW_NOTE = ' A value shown as "<redacted>" can be sent back unchanged and keeps the real one; never write a credential. A change that would keep the flow from running is refused, with the reasons. Creating or changing a flow needs approval: with --app, just make the call, the app asks the user. On files it is refused unless the operator turned approval off (--no-approval). dryRun:true checks it without writing. The flow is not run.';

module.exports = function contentTools({ mutate, entity, WRITE, DELETE, WORKSPACE_ID, REVISION, DRY_RUN, BASIS, NAME, APPROVAL_NOTE }) {
  /** The workspace document, with its secret values registered so that they are masked in the answer. */
  async function readDoc(ctx, file) {
    const f = await ctx.workspaces.readWorkspaceFile(file);
    for (const env of Array.isArray(f.doc.environments) ? f.doc.environments : []) ctx.redactor.addEnvironment(env && env.values);
    return f;
  }
  /** The same, with what a flow can quote: globals and collection variables. */
  async function readFlowsDoc(ctx, file) {
    const f = await readDoc(ctx, file);
    ctx.redactor.addEnvironment(flows.sharedVariables(f.doc));
    return f;
  }
  /** Run a change of a flow: `extra` masks what it says about the flow like get_flow does. */
  const changeFlow = (ctx, args, tool, op) => mutate(ctx, args.workspace, args, tool, (doc) => {
    for (const env of Array.isArray(doc.environments) ? doc.environments : []) ctx.redactor.addEnvironment(env && env.values);
    ctx.redactor.addEnvironment(flows.sharedVariables(doc));
    return op(doc, args, { file: args.workspace, redactor: ctx.redactor });
  }, (r) => flows.maskList({
    flow: r.id, ...(r.created === undefined ? {} : { created: r.created, blocks: r.blocks, problems: r.problems }),
    ...(r.ignored && r.ignored.length ? { ignoredSettings: r.ignored.slice(0, 50) } : {}), ...(r.breaks.length ? { flowsThatNoLongerRun: r.breaks } : {}),
  }, ctx.redactor));
  /** Texts and keys (a schema can have a secret as the name of a property), never the numbers: replacing in the JSON text would break it. */
  const scrubKeys = (ctx, v, depth = 0) => {
    if (!v || typeof v !== 'object' || depth > 60) return v;
    if (Array.isArray(v)) return v.map((x) => scrubKeys(ctx, x, depth + 1));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [ctx.redactor.scrub(k), scrubKeys(ctx, x, depth + 1)]));
  };
  const scrubbed = (ctx, value) => scrubKeys(ctx, ctx.redactor.scrubDeep(value));

  return [
    {
      name: 'set_active_environment',
      title: 'Set the active environment',
      description: 'Choose the environment the user\'s next requests will use in this workspace (omit `environment` for none). It changes which addresses and tokens are sent, so it needs approval.' + APPROVAL_NOTE,
      inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'revision'], properties: { workspace: WORKSPACE_ID, revision: REVISION, environment: ENV_ID, dryRun: DRY_RUN } },
      annotations: WRITE,
      async handler(args, ctx) {
        let index;
        if (args.environment !== undefined) {
          const t = entity(args.environment, 'environment');
          if (t.file !== args.workspace) throw new WorkspaceError('The environment must be in that workspace', 'EBADARG');
          index = t.index;
        }
        return mutate(ctx, args.workspace, args, 'set_active_environment', (doc) => content.setActiveEnvironment(doc, index));
      },
    },
    {
      name: 'list_examples',
      title: 'List the saved response examples of a request',
      description: 'The saved response examples of one request: status, headers and body (credential headers and keys masked, bodies cut).' + UNTRUSTED,
      inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'request'], properties: { collection: COLLECTION_ID, request: REF } },
      annotations: READ_ONLY,
      async handler(args, ctx) {
        const t = entity(args.collection, 'collection');
        const f = await readDoc(ctx, t.file);
        const collection = f.doc.collections[t.index];
        if (!collection) throw new WorkspaceError('No such collection in this workspace', 'ENOTFOUND');
        const hit = findNode(collection, args.request, { type: 'request' });
        const examples = content.publicExamples(hit.node).map((e) => {
          const body = ctx.redactor.body(e.body);
          return { ...e, body: ctx.redactor.clip(body, MAX_BODY_SHOWN), ...(body.length > MAX_BODY_SHOWN ? { bodyTruncated: true } : {}) };
        });
        return { untrustedContent: true, workspace: f.id, revision: ops.revisionOf(f.doc), examples: scrubbed(ctx, examples) };
      },
    },
    {
      name: 'add_example',
      title: 'Add a response example to a request',
      description: 'Save an example response on a request (it documents the API). Never put a real credential in it.',
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['collection', 'request', 'revision', 'name', 'code'],
        properties: {
          collection: COLLECTION_ID, request: REF, revision: REVISION, name: NAME, code: { type: 'integer', minimum: 100, maximum: 599 }, statusText: { type: 'string', maxLength: 200 },
          headers: { type: 'array', maxItems: 50, items: { type: 'object', additionalProperties: false, required: ['key', 'value'], properties: { key: { type: 'string', maxLength: 200 }, value: { type: 'string', maxLength: 5000 } } } },
          body: { type: 'string', maxLength: 100000 }, dryRun: DRY_RUN,
        },
      },
      annotations: WRITE,
      async handler(args, ctx) {
        const t = entity(args.collection, 'collection');
        return mutate(ctx, t.file, args, 'add_example', (doc) => content.addExample(doc, t.index, { ...args, ref: args.request }));
      },
    },
    {
      name: 'delete_example',
      title: 'Delete a response example',
      description: 'Delete one saved example of a request (`example` is its index from list_examples). DESTRUCTIVE: ask the user to confirm explicitly first, unless they just asked for it, and say which in `basis`.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'request', 'revision', 'example', 'basis'], properties: { collection: COLLECTION_ID, request: REF, revision: REVISION, example: { type: 'integer', minimum: 0, maximum: 1000 }, basis: BASIS, dryRun: DRY_RUN } },
      annotations: DELETE,
      async handler(args, ctx) {
        const t = entity(args.collection, 'collection');
        return mutate(ctx, t.file, args, 'delete_example', (doc) => content.deleteExample(doc, t.index, { ref: args.request, example: args.example }));
      },
    },
    {
      name: 'list_schemas',
      title: 'List response schemas',
      description: 'The response schemas (JSON Schema) of a workspace, with how many requests each one checks.' + UNTRUSTED,
      inputSchema: { type: 'object', additionalProperties: false, required: ['workspace'], properties: { workspace: WORKSPACE_ID } },
      annotations: READ_ONLY,
      async handler(args, ctx) {
        const f = await readDoc(ctx, args.workspace);
        return { untrustedContent: true, workspace: f.id, revision: ops.revisionOf(f.doc), schemas: scrubbed(ctx, content.publicSchemas(f.doc)) };
      },
    },
    {
      name: 'list_flows',
      title: 'List flows',
      description: 'The flows of a workspace: chains of requests with conditions, loops and variables, made in the app. Each comes with the requests it sends. Give `request` (an id or a name) for the flows that use one, for example before changing or deleting it; `through` names the flows by which a flow sends it.' + UNTRUSTED,
      inputSchema: { type: 'object', additionalProperties: false, required: ['workspace'], properties: { workspace: WORKSPACE_ID, request: { type: 'string', minLength: 1, maxLength: 200, description: 'Only the flows that send this request (id or name).' } } },
      annotations: READ_ONLY,
      async handler(args, ctx) {
        const f = await readFlowsDoc(ctx, args.workspace);
        return { untrustedContent: true, workspace: f.id, revision: ops.revisionOf(f.doc), flows: flows.maskList(flows.publicFlows(f.doc, f.id, args.request), ctx.redactor) };
      },
    },
    {
      name: 'get_flow',
      title: 'Read a flow',
      description: 'One flow: its blocks with their settings, the block each output leads to, and what keeps it from running. No tool runs a flow: the user does it in the app, or with `apilix flow run`.' + UNTRUSTED,
      inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'flow'], properties: { workspace: WORKSPACE_ID, flow: { type: 'string', minLength: 1, maxLength: 200, description: 'Id or name, from list_flows.' } } },
      annotations: READ_ONLY,
      async handler(args, ctx) {
        const f = await readFlowsDoc(ctx, args.workspace);
        return { untrustedContent: true, workspace: f.id, revision: ops.revisionOf(f.doc), flow: flows.maskFlow(flows.publicFlow(f.doc, f.id, args.flow), ctx.redactor) };
      },
    },
    {
      name: 'upsert_flow',
      title: 'Create a flow or replace its blocks',
      description: `Create a flow (name and blocks, no \`flow\`), or give one (\`flow\`: id or name) a new name, description or whole set of blocks. ${FLOW_HELP} With \`blocks\` on an existing flow, blocks that are not listed are removed: use patch_flow to change a few.${FLOW_NOTE}`,
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['workspace', 'revision'],
        properties: { workspace: WORKSPACE_ID, revision: REVISION, flow: FLOW_REF, name: FLOW_NAME, description: { type: 'string', maxLength: 5000, description: 'What the flow is for, in Markdown, 4000 characters at most.' }, blocks: FLOW_BLOCKS, arrange: ARRANGE, dryRun: DRY_RUN },
      },
      annotations: WRITE,
      async handler(args, ctx) { return changeFlow(ctx, args, 'upsert_flow', flowEdit.upsertFlow); },
    },
    {
      name: 'patch_flow',
      title: 'Change some blocks of a flow',
      description: `Add, change or remove some blocks of a flow; the others stay. In \`blocks\`, an id that exists changes that block (only the settings and outputs given; an output set to null is unlinked), another id adds one. \`remove\` takes blocks away with their links. ${FLOW_HELP}${FLOW_NOTE}`,
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['workspace', 'revision', 'flow'],
        properties: { workspace: WORKSPACE_ID, revision: REVISION, flow: FLOW_REF, name: FLOW_NAME, description: { type: 'string', maxLength: 5000, description: 'What the flow is for, in Markdown, 4000 characters at most.' }, blocks: FLOW_BLOCKS, remove: { type: 'array', maxItems: 200, items: { type: 'string', minLength: 1, maxLength: 200 } }, arrange: ARRANGE, dryRun: DRY_RUN },
      },
      annotations: WRITE,
      async handler(args, ctx) { return changeFlow(ctx, args, 'patch_flow', flowEdit.patchFlow); },
    },
    {
      name: 'delete_flow',
      title: 'Delete a flow',
      description: 'Delete a flow. The answer names the flows that ran it and no longer can. DESTRUCTIVE: ask the user to confirm explicitly first, unless they just asked for it, and say which in `basis`.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'revision', 'flow', 'basis'], properties: { workspace: WORKSPACE_ID, revision: REVISION, flow: FLOW_REF, basis: BASIS, dryRun: DRY_RUN } },
      annotations: DELETE,
      async handler(args, ctx) { return changeFlow(ctx, args, 'delete_flow', flowEdit.deleteFlow); },
    },
    {
      name: 'upsert_schema',
      title: 'Create or edit a response schema',
      description: 'Create (name and schema, no `id`) or edit (`id` from list_schemas) a response schema. Changing the name or content of an existing one needs approval; the previous version is kept.' + APPROVAL_NOTE,
      inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'revision'], properties: { workspace: WORKSPACE_ID, revision: REVISION, id: { type: 'string', maxLength: 100 }, name: { type: 'string', minLength: 1, maxLength: 100 }, description: { type: 'string', maxLength: 2000 }, schema: { type: 'object' }, dryRun: DRY_RUN } },
      annotations: WRITE,
      async handler(args, ctx) {
        return mutate(ctx, args.workspace, args, 'upsert_schema', (doc) => content.upsertSchema(doc, args), (r) => ({ schema: r.id, created: r.created }));
      },
    },
    {
      name: 'set_request_schemas',
      title: 'Choose the response schemas of a request',
      description: 'Replace the schema checks of one request: each link applies a schema to a status ("200"), a class ("2xx") or "default". An empty list removes them. Changing or removing existing checks needs approval.' + APPROVAL_NOTE,
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['collection', 'request', 'revision', 'links'],
        properties: {
          collection: COLLECTION_ID, request: REF, revision: REVISION, dryRun: DRY_RUN,
          links: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['schema', 'match'], properties: { schema: { type: 'string', maxLength: 100, description: 'Schema id or name.' }, match: { type: 'string', maxLength: 10 }, mode: { type: 'string', enum: ['off', 'warn', 'strict'] } } } },
        },
      },
      annotations: WRITE,
      async handler(args, ctx) {
        const t = entity(args.collection, 'collection');
        return mutate(ctx, t.file, args, 'set_request_schemas', (doc) => content.setRequestSchemas(doc, t.index, { ref: args.request, links: args.links }));
      },
    },
  ];
};
