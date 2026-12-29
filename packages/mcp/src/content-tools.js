'use strict';

/** Tools for the active environment, saved response examples, response schemas (operations in content-ops.js) and flows (flow-ops.js). */

const ops = require('./ops');
const content = require('./content-ops');
const flows = require('./flow-ops');
const { findNode } = require('./model');
const { WorkspaceError } = require('./workspace');
const { UNTRUSTED, READ_ONLY, REF, COLLECTION_ID, ENV_ID } = require('./tools');

const MAX_BODY_SHOWN = 4000;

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
      description: 'One flow: its blocks with their settings, the block each output leads to, and what keeps it from running. Flows are read-only here: the user edits and runs them in the app, or runs them with `apilix flow run`.' + UNTRUSTED,
      inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'flow'], properties: { workspace: WORKSPACE_ID, flow: { type: 'string', minLength: 1, maxLength: 200, description: 'Id or name, from list_flows.' } } },
      annotations: READ_ONLY,
      async handler(args, ctx) {
        const f = await readFlowsDoc(ctx, args.workspace);
        return { untrustedContent: true, workspace: f.id, revision: ops.revisionOf(f.doc), flow: flows.maskFlow(flows.publicFlow(f.doc, f.id, args.flow), ctx.redactor) };
      },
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
