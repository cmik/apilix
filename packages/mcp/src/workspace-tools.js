'use strict';

/**
 * Tools that create and change workspaces and their content, on workspace FILES (the app's
 * { collections, environments, ... } documents) inside a --workspace folder. Each tool is gated by the rights policy
 * (see access.js) before it runs; none exists with --app-data, which is read-only.
 *
 * Every change to an existing workspace carries the `revision` it was read at: if the file moved since, nothing is
 * written. A copy of the previous file is kept in <folder>/.apilix-backups. Secret values are never written (ops.js).
 */

const path = require('node:path');
const ops = require('./ops');
const { WorkspaceError } = require('./workspace');
const { UNTRUSTED, READ_ONLY, REF, COLLECTION_ID, ENV_ID } = require('./tools');

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const WORKSPACE_ID = { type: 'string', minLength: 1, maxLength: 560, description: 'Workspace id as returned by list_workspaces (the file of the workspace).' };
const REVISION = { type: 'string', minLength: 8, maxLength: 64, description: 'Revision of the workspace, from list_workspaces or from your last change. If the workspace changed since, nothing is written: list it again.' };
const DRY_RUN = { type: 'boolean', description: 'Return what would change without writing anything.' };
const BASIS = { type: 'string', enum: ['user_requested', 'user_confirmed'], description: 'Required. "user_requested": the user just asked for this deletion. "user_confirmed": you proposed it and the user explicitly agreed. Ask the user first otherwise. With --app the app also asks the user to confirm, and the call waits for the answer.' };
const NAME = { type: 'string', minLength: 1, maxLength: 200 };
const WS_NAME = { type: 'string', minLength: 1, maxLength: 60, pattern: '^[A-Za-z0-9][A-Za-z0-9._ -]*$', description: 'Letters, digits, space, dot, dash and underscore; becomes the file name.' };
const FOLDER_LABEL = { type: 'string', minLength: 1, maxLength: 100, description: 'Which --workspace folder to use (required only when several are configured; see list_collections "workspaces").' };

const SECRETS_NOTE = ' Use {{variables}} for base URLs and credentials and never write a secret value: declare a secret variable without a value (secret: true) and the operator types it in the app.';
const APPROVAL_NOTE = ' A change to a script, URL, authentication or variable needs approval. With --app, just make the call: the app asks the user and the call waits for the answer. On files it is refused unless the operator turned approval off (--no-approval). dryRun:true shows what it would do.';
const APPROVAL_REFUSED = 'This change touches a script, URL, authentication or variable. Those need the approval window of the desktop app, which is not available when working on files, so it was not written. Ask the operator to start the server with --no-approval, or use dryRun:true to preview it.';

const ENTITY_ID = /^(.*\.json)#(\d{1,6})$/;
function entity(id, what) {
  const m = ENTITY_ID.exec(String(id));
  if (!m) throw new WorkspaceError(`"${String(id).slice(0, 80)}" is not a ${what} of a workspace file; get ids from list_collections`, 'EBADARG');
  return { file: m[1], index: Number(m[2]) };
}

/** `toCollection` must be a collection of the same workspace file as the source. */
function destinationIndex(source, toCollection) {
  if (toCollection === undefined) return undefined;
  const d = entity(toCollection, 'collection');
  if (d.file !== source.file) throw new WorkspaceError('The destination collection must be in the same workspace', 'EBADARG');
  return d.index;
}

const stemOf = (rel) => path.posix.basename(rel).replace(/\.workspace\.json$/i, '').replace(/\.json$/i, '');

function checkWsName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,59}$/.test(name) || /[. ]$/.test(name) || name.includes('..')) {
    throw new WorkspaceError('Invalid workspace name: use letters, digits, space, dot, dash or underscore (at most 60), not ending with a dot or a space', 'EBADARG');
  }
  return name;
}

/** Id of the active environment of a workspace document, as the other tools take it. */
function activeEnvironmentOf(f) {
  const i = (f.doc.environments || []).findIndex((e) => e && f.doc.activeEnvironmentId && (e._id || e.id) === f.doc.activeEnvironmentId);
  return i < 0 ? {} : { activeEnvironment: `${f.id}#${i}` };
}

const dryRunOf = (ctx, args) => args.dryRun === true || ctx.opts.dryRunOnly === true;

/** Read, check the revision, apply an operation, and write the result (or only describe it). */
function mutate(ctx, fileId, args, tool, run, extra = () => ({})) {
  const w = ctx.workspaces;
  return w.locked(async () => {
    const f = await w.readWorkspaceFile(fileId);
    const current = ops.revisionOf(f.doc);
    if (args.revision !== current) throw new WorkspaceError(`The workspace changed since you read it (its revision is now ${current}). List it again and retry.`, 'ECONFLICT');
    const result = run(f.doc);
    const dry = dryRunOf(ctx, args);
    if (ctx.app && !dry) {
      // The app is the only writer: it asks the user when the change is sensitive, takes a snapshot, then applies it.
      if (ctx.call) ctx.call.journaled = true;
      const applied = await ctx.app.apply({
        baseRevision: current, doc: result.doc, changes: result.changes, sensitive: result.sensitive === true,
        approval: ctx.policy.approval.mode === 'on', approvalTimeoutMs: (ctx.policy.approval.timeoutSec || 120) * 1000, tool, basis: args.basis,
      });
      ctx.log(`${tool}: ${f.id}: ${result.changes.length} change(s) applied by the app`);
      return { revision: applied.revision, workspace: f.id, changes: result.changes, sensitive: result.sensitive, ...extra(result, f) };
    }
    if (result.sensitive && !dry && (await ctx.access.approvalOf(fileId)) === 'on') throw new WorkspaceError(APPROVAL_REFUSED, 'EAPPROVAL');
    const base = { workspace: f.id, changes: result.changes, sensitive: result.sensitive };
    if (dry) return { dryRun: true, revision: current, ...base, ...extra(result, f) };
    await w.backupWorkspaceFile(f.id);
    await w.writeJsonAtomic(f.root.label, f.rel, `${JSON.stringify(result.doc, null, 2)}\n`, { overwrite: true, workspaceFile: true });
    ctx.log(`${tool}: ${f.id}: ${result.changes.length} change(s)`);
    return { revision: ops.revisionOf(result.doc), ...base, ...extra(result, f) };
  });
}

/** rename / duplicate / delete of an app workspace: the app does it (manifest and files), never the agent's process. */
async function appWorkspaceOp(ctx, args, op) {
  const target = ctx.app.resolveId(args.workspace);
  if (target.active && args.revision !== undefined) {
    const f = await ctx.workspaces.readWorkspaceFile(target.fileId);
    const current = ops.revisionOf(f.doc);
    if (args.revision !== current) throw new WorkspaceError(`The workspace changed since you read it (its revision is now ${current}). List it again and retry.`, 'ECONFLICT');
  }
  const name = op === 'delete' ? null : checkWsName(op === 'rename' ? args.newName : args.newName);
  const changes = {
    rename: [`~ workspace "${target.name}" renamed to "${name}"`],
    duplicate: [`+ workspace "${name}" (copy of "${target.name}")`],
    delete: [`- workspace "${target.name}"`],
  }[op];
  if (dryRunOf(ctx, args)) return { dryRun: true, changes };
  if (ctx.call) ctx.call.journaled = true;
  const r = await ctx.app.act(`workspace.${op}`, { id: target.id, name, tool: `${op}_workspace`, basis: args.basis });
  if (op === 'delete') ctx.created.delete(target.id); // a later workspace must not inherit its rights
  await ctx.app.refresh();
  ctx.log(`${op}_workspace: ${target.id} (app)${op === 'delete' ? ` (basis: ${args.basis})` : ''}`);
  const fileIdOf = (id) => (ctx.app.entries().find((w) => w.id === id) || {}).fileId;
  let workspace = args.workspace;
  let revision;
  if (op === 'duplicate' && r && r.id) workspace = fileIdOf(r.id) || `app:${r.id}`;
  else if (op === 'rename') {
    workspace = fileIdOf(target.id) || args.workspace; // the id of the open workspace follows its name
    const f = target.active ? await ctx.workspaces.readWorkspaceFile(workspace).catch(() => null) : null;
    if (f) revision = ops.revisionOf(f.doc);
  }
  return { workspace, ...(revision ? { revision } : {}), changes, ...(op === 'delete' ? { deleted: true, note: 'A copy was kept in the app data folder (workspaces-trash).' } : {}) };
}

const AUTH_SPEC = { type: 'object', description: '{ type: "none"|"inherit" } or bearer { token }, basic { username, password }, apikey { key, value, in: "header"|"query" }, or oauth2 { tokenUrl, clientId, clientSecret: "{{variable}}" (required form), scopes? } for client credentials — values should be {{variables}}.' };
const SCRIPTS_SPEC = { type: 'object', additionalProperties: false, properties: { prerequest: { type: 'string', maxLength: 200000 }, test: { type: 'string', maxLength: 200000 } }, description: 'Empty string removes a script.' };
const REQUEST_SPEC = {
  type: 'object', additionalProperties: false,
  properties: {
    name: NAME,
    method: { type: 'string', maxLength: 15 },
    url: { type: 'string', maxLength: 8000, description: 'Use {{baseUrl}}-style variables for the host.' },
    headers: { type: 'array', maxItems: 100, items: { type: 'object', additionalProperties: false, required: ['key'], properties: { key: { type: 'string', maxLength: 200 }, value: { type: 'string', maxLength: 20000 }, disabled: { type: 'boolean' } } } },
    body: { type: ['object', 'null'], description: '{ mode: "raw", raw, language? }, { mode: "urlencoded", fields: [{ key, value }] }, { mode: "formdata", fields: [{ key, value }] } (text fields only) { mode: "graphql", query, variables? (JSON string) } or { mode: "file", base64 } (content up to 1 MB, never a path); null removes it.' },
    auth: AUTH_SPEC,
    description: { type: 'string', maxLength: 20000 },
    scripts: SCRIPTS_SPEC,
  },
};
const INHERITED_NOTE = ' Scripts and authentication set here apply to every request below. Runs execute these scripts, and a request without its own authentication sends the inherited one to its address. You cannot read the existing ones: sending a script or auth replaces it.';

const tools = [
  // ── workspaces ───────────────────────────────────────────────────────────
  {
    name: 'list_workspaces',
    title: 'List workspaces',
    description: 'List the workspaces you may see: workspace files of the --workspace folders (with the `revision` to pass to change tools) or, with --app-data, the app workspaces.' + UNTRUSTED,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: READ_ONLY,
    async handler(args, ctx) {
      const w = ctx.workspaces;
      if (ctx.app) {
        const rows = [];
        for (const e of await ctx.access.filterAppWorkspaces(ctx.app.entries())) {
          const read = e.active ? await w.readWorkspaceFile(e.fileId).catch(() => null) : null;
          rows.push({ id: e.fileId, name: ctx.redactor.text(e.name, 200), open: e.active, ...(read ? { collections: read.doc.collections.length, environments: read.doc.environments.length, revision: ops.revisionOf(read.doc), ...activeEnvironmentOf(read) } : {}) });
        }
        return { untrustedContent: true, workspaces: rows, total: rows.length };
      }
      if (typeof w.workspaceFiles === 'function') {
        const files = await ctx.access.filterWorkspaces(await w.workspaceFiles());
        const rows = [];
        for (const f of files.slice(0, 200)) {
          const read = await w.readWorkspaceFile(f.id).catch(() => null);
          rows.push({ id: f.id, name: ctx.redactor.text(stemOf(f.rel), 200), folder: f.group, collections: f.collections, environments: f.environments, revision: read ? ops.revisionOf(read.doc) : undefined, ...(read ? activeEnvironmentOf(read) : {}) });
        }
        return { untrustedContent: true, workspaces: rows, total: files.length };
      }
      const idx = await w.index();
      const exposed = await ctx.access.filterWorkspaces(await w.exposed());
      return {
        untrustedContent: true,
        workspaces: exposed.map((x) => ({
          id: x.id, name: ctx.redactor.text(x.name, 200),
          collections: idx.collections.filter((c) => c.workspaceId === x.id).length,
          environments: idx.environments.filter((e) => e.workspaceId === x.id).length,
        })),
        total: exposed.length,
      };
    },
  },
  {
    name: 'create_workspace',
    title: 'Create a workspace',
    description: 'Create an empty workspace: a new file `<name>.workspace.json` in a --workspace folder, in the format of the Apilix app (it can be imported there). Never replaces an existing file.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: WS_NAME, folder: FOLDER_LABEL, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      const name = checkWsName(args.name);
      const rel = `${name}.workspace.json`;
      if (ctx.app) {
        const changes = [`+ workspace "${name}"`];
        if (dryRunOf(ctx, args)) return { dryRun: true, changes };
        if (ctx.call) ctx.call.journaled = true;
        const r = await ctx.app.act('workspace.create', { name, tool: 'create_workspace' });
        ctx.created.add(r.id);
        await ctx.app.refresh();
        ctx.log(`create_workspace: ${name} (app)`);
        return { workspace: `app:${r.id}`, name, changes, note: 'Created without switching: the user stays on their workspace. To fill it, the user opens it in the app.' };
      }
      if (dryRunOf(ctx, args)) return { dryRun: true, changes: [`+ workspace "${name}"`], file: rel };
      const doc = ops.emptyWorkspace();
      const r = await ctx.workspaces.locked(() => ctx.workspaces.writeJsonAtomic(args.folder || null, rel, `${JSON.stringify(doc, null, 2)}\n`, {}));
      ctx.created.add(r.file);
      ctx.log(`create_workspace: ${r.file}`);
      return { workspace: r.file, name, revision: ops.revisionOf(doc), changes: [`+ workspace "${name}"`] };
    },
  },
  {
    name: 'rename_workspace',
    title: 'Rename a workspace',
    description: 'Rename a workspace (its file) inside the same folder. Never replaces an existing file. The id changes: use the returned one.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'newName', 'revision'], properties: { workspace: WORKSPACE_ID, newName: WS_NAME, revision: REVISION, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      if (ctx.app) return appWorkspaceOp(ctx, args, 'rename');
      const name = checkWsName(args.newName);
      return ctx.workspaces.locked(async () => {
        const f = await ctx.workspaces.readWorkspaceFile(args.workspace);
        const current = ops.revisionOf(f.doc);
        if (args.revision !== current) throw new WorkspaceError(`The workspace changed since you read it (its revision is now ${current}). List it again and retry.`, 'ECONFLICT');
        const dir = path.posix.dirname(f.rel);
        const newRel = `${dir === '.' ? '' : `${dir}/`}${name}.workspace.json`;
        const changes = [`~ workspace "${stemOf(f.rel)}" renamed to "${name}"`];
        if (dryRunOf(ctx, args)) return { dryRun: true, workspace: f.id, revision: current, changes };
        const r = await ctx.workspaces.renameWorkspaceFile(f.id, newRel);
        const wasCreated = ctx.created.delete(f.id);
        ctx.created.delete(r.file);
        if (wasCreated) ctx.created.add(r.file);
        ctx.log(`rename_workspace: ${f.id} -> ${r.file}`);
        return { workspace: r.file, revision: current, changes };
      });
    },
  },
  {
    name: 'duplicate_workspace',
    title: 'Duplicate a workspace',
    description: 'Copy a workspace to a new file in the same folder. Secret values are copied as they are stored, without being shown to you.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'newName'], properties: { workspace: WORKSPACE_ID, newName: WS_NAME, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      if (ctx.app) return appWorkspaceOp(ctx, args, 'duplicate');
      const name = checkWsName(args.newName);
      return ctx.workspaces.locked(async () => {
        const f = await ctx.workspaces.readWorkspaceFile(args.workspace);
        const dir = path.posix.dirname(f.rel);
        const newRel = `${dir === '.' ? '' : `${dir}/`}${name}.workspace.json`;
        const changes = [`+ workspace "${name}" (copy of "${stemOf(f.rel)}")`];
        if (dryRunOf(ctx, args)) return { dryRun: true, changes };
        const r = await ctx.workspaces.writeJsonAtomic(f.root.label, newRel, `${JSON.stringify(f.doc, null, 2)}\n`, {});
        // a copy is not a workspace the agent created: it keeps the rights its name and place give it
        ctx.log(`duplicate_workspace: ${f.id} -> ${r.file}`);
        return { workspace: r.file, revision: ops.revisionOf(f.doc), changes };
      });
    },
  },
  {
    name: 'delete_workspace',
    title: 'Delete a workspace',
    description: 'Delete a workspace file. DESTRUCTIVE: ask the user to confirm explicitly first, unless they just asked for this deletion, and say which in `basis`. A copy is kept in the backup folder of the workspace folder.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'revision', 'basis'], properties: { workspace: WORKSPACE_ID, revision: REVISION, basis: BASIS, dryRun: DRY_RUN } },
    annotations: DELETE,
    async handler(args, ctx) {
      if (ctx.app) return appWorkspaceOp(ctx, args, 'delete');
      return ctx.workspaces.locked(async () => {
        const f = await ctx.workspaces.readWorkspaceFile(args.workspace);
        const current = ops.revisionOf(f.doc);
        if (args.revision !== current) throw new WorkspaceError(`The workspace changed since you read it (its revision is now ${current}). List it again and retry.`, 'ECONFLICT');
        const changes = [`- workspace "${stemOf(f.rel)}" (${f.doc.collections.length} collection(s), ${f.doc.environments.length} environment(s))`];
        if (dryRunOf(ctx, args)) return { dryRun: true, workspace: f.id, changes };
        const b = await ctx.workspaces.backupWorkspaceFile(f.id);
        await ctx.workspaces.deleteWorkspaceFile(f.id);
        ctx.created.delete(f.id);
        ctx.log(`delete_workspace: ${f.id} (basis: ${args.basis}); backup ${b.backup}`);
        return { deleted: f.id, backup: b.backup, changes };
      });
    },
  },

  // ── collections, folders, requests ───────────────────────────────────────
  {
    name: 'create_collection',
    title: 'Create a collection',
    description: 'Create an empty collection in a workspace. Fails if a collection with that name exists.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'revision', 'name'], properties: { workspace: WORKSPACE_ID, revision: REVISION, name: NAME, description: { type: 'string', maxLength: 5000 }, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      return mutate(ctx, args.workspace, args, 'create_collection', (doc) => ops.createCollection(doc, args), (r, f) => ({ collection: `${f.id}#${r.index}` }));
    },
  },
  {
    name: 'update_collection',
    title: 'Update a collection',
    description: 'Change the name and/or the description (its documentation, Markdown) of a collection. An empty description removes it. A name already used by another collection is refused. Also sets the authentication and scripts of the collection.' + INHERITED_NOTE + APPROVAL_NOTE,
    inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'revision'], properties: { collection: COLLECTION_ID, revision: REVISION, newName: NAME, description: { type: 'string', maxLength: 20000 }, auth: AUTH_SPEC, scripts: SCRIPTS_SPEC, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      const t = entity(args.collection, 'collection');
      return mutate(ctx, t.file, args, 'update_collection', (doc) => ops.updateCollection(doc, t.index, args));
    },
  },

  // ── database connections (no credentials, ever) ──────────────────────────
  {
    name: 'list_databases',
    title: 'List database connections',
    description: 'List the database connections of a workspace: name, type, host, port, database. Credentials are never returned (a password shows only as a {{variable}} reference or "(set, hidden)"). Queries are not available through MCP.' + UNTRUSTED,
    inputSchema: { type: 'object', additionalProperties: false, required: ['workspace'], properties: { workspace: WORKSPACE_ID } },
    annotations: READ_ONLY,
    async handler(args, ctx) {
      const f = await ctx.workspaces.readWorkspaceFile(args.workspace);
      return { untrustedContent: true, workspace: f.id, revision: ops.revisionOf(f.doc), databases: (f.doc.databases || []).slice(0, 200).map((c) => JSON.parse(ctx.redactor.scrub(JSON.stringify(ops.publicDatabase(c))))) };
    },
  },
  {
    name: 'upsert_database',
    title: 'Create or edit a database connection',
    description: 'Create (no `id`) or edit (`id` from list_databases) a MySQL, PostgreSQL or MongoDB connection. A password is never written: pass a {{variable}} reference and let the operator define the variable (a MongoDB URI may carry user:{{variable}}@host). Always needs the approval window of the app: a connection points queries (and what they carry) somewhere.' + SECRETS_NOTE + APPROVAL_NOTE,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['workspace', 'revision'],
      properties: {
        workspace: WORKSPACE_ID, revision: REVISION, id: { type: 'string', maxLength: 100 }, name: NAME, type: { type: 'string', enum: ['mysql', 'postgres', 'mongodb'] },
        host: { type: 'string', maxLength: 253 }, port: { type: 'integer', minimum: 1, maximum: 65535 }, username: { type: 'string', maxLength: 200 }, password: { type: 'string', maxLength: 210, description: 'Only a {{variable}} reference.' },
        database: { type: 'string', maxLength: 200 }, connectionUri: { type: 'string', maxLength: 2000 }, ssl: { type: 'boolean' }, sslMode: { type: 'string', enum: ['require', 'prefer', 'disable'] },
        connectionTimeout: { type: 'integer' }, queryTimeout: { type: 'integer' }, maxConnections: { type: 'integer' }, dryRun: DRY_RUN,
      },
    },
    annotations: WRITE,
    async handler(args, ctx) {
      const { workspace, revision, dryRun, ...spec } = args;
      return mutate(ctx, workspace, args, 'upsert_database', (doc) => ops.upsertDatabase(doc, spec), (r) => ({ database: r.id, created: r.created }));
    },
  },
  {
    name: 'delete_database',
    title: 'Delete a database connection',
    description: 'Delete a database connection. DESTRUCTIVE: ask the user to confirm explicitly first, unless they just asked for it, and say which in `basis`. Credentials stored in it cannot be recovered through MCP.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'revision', 'id', 'basis'], properties: { workspace: WORKSPACE_ID, revision: REVISION, id: { type: 'string', maxLength: 100 }, basis: BASIS, dryRun: DRY_RUN } },
    annotations: DELETE,
    async handler(args, ctx) {
      return mutate(ctx, args.workspace, args, 'delete_database', (doc) => ops.deleteDatabase(doc, args.id));
    },
  },

  // ── mocks (definitions only: starting the mock server is done in the app) ─
  {
    name: 'list_mocks',
    title: 'List mock collections and routes',
    description: 'List the mock server definitions of a workspace (collections and routes). Starting or stopping the mock server is not available through MCP.' + UNTRUSTED,
    inputSchema: { type: 'object', additionalProperties: false, required: ['workspace'], properties: { workspace: WORKSPACE_ID } },
    annotations: READ_ONLY,
    async handler(args, ctx) {
      const f = await ctx.workspaces.readWorkspaceFile(args.workspace);
      return { untrustedContent: true, workspace: f.id, revision: ops.revisionOf(f.doc), ...JSON.parse(ctx.redactor.scrub(JSON.stringify(ops.publicMocks(f.doc)))) };
    },
  },
  {
    name: 'upsert_mock_collection',
    title: 'Create or edit a mock collection',
    description: 'Create (no `id`) or edit (`id` from list_mocks) a mock collection: name, enabled, description.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'revision'], properties: { workspace: WORKSPACE_ID, revision: REVISION, id: { type: 'string', maxLength: 100 }, name: NAME, enabled: { type: 'boolean' }, description: { type: 'string', maxLength: 2000 }, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      const { workspace, revision, dryRun, ...spec } = args;
      return mutate(ctx, workspace, args, 'upsert_mock_collection', (doc) => ops.upsertMockCollection(doc, spec), (r) => ({ mockCollection: r.id, created: r.created }));
    },
  },
  {
    name: 'upsert_mock_route',
    title: 'Create or edit a mock route',
    description: 'Create (method and path required) or edit (`id` from list_mocks) a mock HTTP route: status, headers, body, delay, enabled, collection. A route script is code the mock server runs when it is started in the app: it needs the approval window.' + APPROVAL_NOTE,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['workspace', 'revision'],
      properties: {
        workspace: WORKSPACE_ID, revision: REVISION, id: { type: 'string', maxLength: 100 }, method: { type: 'string', maxLength: 10 }, path: { type: 'string', maxLength: 500 },
        statusCode: { type: 'integer', minimum: 100, maximum: 599 }, delay: { type: 'integer', minimum: 0, maximum: 60000 }, responseBody: { type: 'string', maxLength: 1048576 },
        responseHeaders: { type: 'array', maxItems: 50, items: { type: 'object', additionalProperties: false, required: ['key', 'value'], properties: { key: { type: 'string', maxLength: 200 }, value: { type: 'string', maxLength: 5000 } } } },
        description: { type: 'string', maxLength: 2000 }, enabled: { type: 'boolean' }, script: { type: 'string', maxLength: 100000 }, collection: { type: 'string', maxLength: 200, description: 'Mock collection id or name ("" removes it from its collection).' }, dryRun: DRY_RUN,
      },
    },
    annotations: WRITE,
    async handler(args, ctx) {
      const { workspace, revision, dryRun, ...spec } = args;
      return mutate(ctx, workspace, args, 'upsert_mock_route', (doc) => ops.upsertMockRoute(doc, spec), (r) => ({ route: r.id, created: r.created }));
    },
  },
  {
    name: 'delete_mock',
    title: 'Delete a mock route or collection',
    description: 'Delete a mock route (`routeId`) or a mock collection with its routes (`collectionId`). DESTRUCTIVE: ask the user to confirm explicitly first, unless they just asked for it, and say which in `basis`.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'revision', 'basis'], properties: { workspace: WORKSPACE_ID, revision: REVISION, routeId: { type: 'string', maxLength: 100 }, collectionId: { type: 'string', maxLength: 100 }, basis: BASIS, dryRun: DRY_RUN } },
    annotations: DELETE,
    async handler(args, ctx) {
      return mutate(ctx, args.workspace, args, 'delete_mock', (doc) => ops.deleteMock(doc, args));
    },
  },

  // ── database queries (the app only) ──────────────────────────────────────
  {
    name: 'run_database_query',
    title: 'Run a read-only database query',
    enabled: (opts) => !!opts.app,
    disabledMessage: 'Database queries go through the app: start the server with --app.',
    description: 'Run one read-only SQL query on a connection of the open workspace (`id` from list_databases): PostgreSQL, MySQL or SQLite only. The database is asked to refuse any write, but the account of the connection should itself be read-only. The first query on a connection needs the user in the app, who sees the SQL. Rows are capped (default 100, at most 1000) and so is the time. Credentials come from the app and are never shown to you. Rows are real data and may hold personal information: ask for what you need only.' + UNTRUSTED,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['connection', 'sql'],
      properties: {
        connection: { type: 'string', minLength: 1, maxLength: 200, description: 'Connection id from list_databases.' },
        sql: { type: 'string', minLength: 1, maxLength: 100000, description: 'One statement that returns rows (SELECT, WITH ... SELECT, EXPLAIN...).' },
        maxRows: { type: 'integer', minimum: 1, maximum: 1000, description: 'Default 100.' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 60000, description: 'Default 15000.' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async handler(args, ctx) {
      if (!ctx.app) throw new WorkspaceError('Database queries go through the app: start the server with --app.', 'EUNSUPPORTED');
      const r = await ctx.app.act('database.query', { workspaceId: ctx.app.current && ctx.app.current.id, connectionId: args.connection, sql: args.sql, maxRows: args.maxRows, timeoutMs: args.timeoutMs });
      let left = 100000; // characters of cell text returned in all
      const cellOf = (key, v) => {
        if (v === null || v === undefined) return null;
        if (typeof v === 'number' || typeof v === 'boolean') { const m = ctx.redactor.byName(key, String(v)); left -= m.length; return m === String(v) ? v : m; }
        const shown = ctx.redactor.byName(key, ctx.redactor.text(typeof v === 'string' ? v : JSON.stringify(v), 2000));
        left -= shown.length;
        return shown;
      };
      const rows = [];
      let cut = false;
      for (const row of Array.isArray(r && r.rows) ? r.rows : []) {
        if (left <= 0) { cut = true; break; }
        const out = {};
        for (const [k, v] of Object.entries(row || {}).slice(0, 200)) {
          if (left <= 0) { cut = true; break; } // a wide row stops at the budget too
          out[ctx.redactor.text(String(k), 200)] = cellOf(k, v);
        }
        rows.push(out);
      }
      return { untrustedContent: true, columns: (r.columns || []).slice(0, 200).map((c) => ctx.redactor.text(String(c), 200)), rowCount: rows.length, rows, truncated: !!(r.truncated || cut) };
    },
  },

  // ── mock server (the app only) ───────────────────────────────────────────
  {
    name: 'start_mock_server',
    enabled: (opts) => !!opts.app,
    disabledMessage: 'The mock server belongs to the app: start the server with --app.',
    title: 'Start the mock server of the app',
    description: 'Start (or restart, with the routes as they are now) the mock server of the app for the open workspace. It listens on 127.0.0.1 only, on a port from 1024 up (default: the workspace port). Restart it after changing routes. Route scripts run in it: they were approved when written. Only available with --app and mocks:execute.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { port: { type: 'integer', minimum: 1024, maximum: 65535 } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async handler(args, ctx) {
      if (!ctx.app) throw new WorkspaceError('The mock server belongs to the app: start the server with --app.', 'EUNSUPPORTED');
      const r = await ctx.app.act('mock.start', { workspaceId: ctx.app.current && ctx.app.current.id, ...(args.port !== undefined ? { port: args.port } : {}) });
      return { running: true, url: `http://127.0.0.1:${r.port}`, port: r.port, enabledRoutes: r.routes };
    },
  },
  {
    name: 'stop_mock_server',
    enabled: (opts) => !!opts.app,
    disabledMessage: 'The mock server belongs to the app: start the server with --app.',
    title: 'Stop the mock server of the app',
    description: 'Stop the mock server of the app. Only available with --app and mocks:execute.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async handler(args, ctx) {
      if (!ctx.app) throw new WorkspaceError('The mock server belongs to the app: start the server with --app.', 'EUNSUPPORTED');
      await ctx.app.act('mock.stop', { workspaceId: ctx.app.current && ctx.app.current.id });
      return { running: false };
    },
  },

  // ── request history (the app only) ───────────────────────────────────────
  {
    name: 'list_history',
    enabled: (opts) => !!opts.app,
    disabledMessage: 'The request history belongs to the app: start the server with --app.',
    title: 'List the request history of the app',
    description: 'List the latest requests sent from the open workspace of the app (method, URL, status, time): no headers, bodies or credentials. Only available with --app.' + UNTRUSTED,
    inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 25.' } } },
    annotations: READ_ONLY,
    async handler(args, ctx) {
      if (!ctx.app) throw new WorkspaceError('The request history belongs to the app: start the server with --app.', 'EUNSUPPORTED');
      const r = await ctx.app.act('history.list', { limit: args.limit || 25 });
      const rows = (Array.isArray(r && r.entries) ? r.entries : []).slice(0, args.limit || 25).map((e) => ({
        id: String(e.id), at: e.timestamp, method: String(e.method || ''), url: ctx.redactor.url(String(e.url || '')), status: e.statusCode, responseTimeMs: e.responseTime,
        error: e.error ? ctx.redactor.text(String(e.error), 300) : undefined, collection: e.collectionId, item: e.itemId,
      }));
      return { untrustedContent: true, history: JSON.parse(JSON.stringify(rows)) };
    },
  },

  {
    name: 'delete_collection',
    title: 'Delete a collection',
    description: 'Delete a collection of a workspace. DESTRUCTIVE: ask the user to confirm explicitly first, unless they just asked for it, and say which in `basis`. The ids of the collections after it shift: list again.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'revision', 'basis'], properties: { collection: COLLECTION_ID, revision: REVISION, basis: BASIS, dryRun: DRY_RUN } },
    annotations: DELETE,
    async handler(args, ctx) {
      const t = entity(args.collection, 'collection');
      return mutate(ctx, t.file, args, 'delete_collection', (doc) => ops.deleteCollection(doc, t.index));
    },
  },
  {
    name: 'upsert_folder',
    title: 'Create or update a folder',
    description: 'Create a folder in a collection (or update the one with that name or `ref`), with its description, authentication and scripts.' + INHERITED_NOTE + APPROVAL_NOTE,
    inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'revision'], properties: { collection: COLLECTION_ID, revision: REVISION, parent: { ...REF, description: 'Parent folder ref or "A/B" path; omit for the collection root.' }, ref: { ...REF, description: 'Existing folder to update.' }, name: NAME, description: { type: 'string', maxLength: 20000 }, auth: AUTH_SPEC, scripts: SCRIPTS_SPEC, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      const t = entity(args.collection, 'collection');
      return mutate(ctx, t.file, args, 'upsert_folder', (doc) => ops.upsertFolder(doc, t.index, args), (r) => ({ ref: r.ref, created: r.created }));
    },
  },
  {
    name: 'upsert_request',
    title: 'Create or update a request',
    description: 'Create a request in a collection, or update the one with that name in the parent (or the one given by `ref`). Only the fields you send are changed.' + SECRETS_NOTE + APPROVAL_NOTE,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['collection', 'revision', 'request'],
      properties: {
        collection: COLLECTION_ID, revision: REVISION,
        parent: { ...REF, description: 'Parent folder ref or "A/B" path; omit for the collection root.' },
        ref: { ...REF, description: 'Existing request to update (from list_requests).' },
        request: REQUEST_SPEC,
        dryRun: DRY_RUN,
      },
    },
    annotations: WRITE,
    async handler(args, ctx) {
      const t = entity(args.collection, 'collection');
      return mutate(ctx, t.file, args, 'upsert_request', (doc) => ops.upsertRequest(doc, t.index, args), (r) => ({ ref: r.ref, created: r.created }));
    },
  },
  {
    name: 'upsert_requests',
    title: 'Create or update several requests',
    description: `Create or update up to ${ops.MAX_BATCH} requests of one collection in a single change (one approval window). Each entry works like upsert_request. If one entry is invalid, nothing is changed.` + SECRETS_NOTE + APPROVAL_NOTE,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['collection', 'revision', 'requests'],
      properties: {
        collection: COLLECTION_ID, revision: REVISION,
        requests: { type: 'array', minItems: 1, maxItems: ops.MAX_BATCH, items: { type: 'object', additionalProperties: false, required: ['request'], properties: { parent: { ...REF, description: 'Parent folder ref or "A/B" path; omit for the collection root.' }, ref: { ...REF, description: 'Existing request to update.' }, request: REQUEST_SPEC } } },
        dryRun: DRY_RUN,
      },
    },
    annotations: WRITE,
    async handler(args, ctx) {
      const t = entity(args.collection, 'collection');
      return mutate(ctx, t.file, args, 'upsert_requests', (doc) => ops.upsertRequests(doc, t.index, args), (r) => ({ requests: r.results }));
    },
  },
  {
    name: 'move_item',
    title: 'Move a folder or request',
    description: 'Move a folder or request to another folder or to the root, in the same collection or in another one of the same workspace, optionally at a position. Moving it under different authentication, scripts or collection variables needs approval (collection variables do not follow).' + APPROVAL_NOTE,
    inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'revision', 'ref'], properties: { collection: COLLECTION_ID, revision: REVISION, ref: REF, toCollection: { ...COLLECTION_ID, description: 'Destination collection of the same workspace; omit to stay in the collection.' }, toParent: { ...REF, description: 'Destination folder ref or path; omit for the collection root.' }, position: { type: 'integer', minimum: 0, maximum: 5000 }, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      const t = entity(args.collection, 'collection');
      const toIndex = destinationIndex(t, args.toCollection);
      return mutate(ctx, t.file, args, 'move_item', (doc) => ops.moveItem(doc, t.index, { ...args, toIndex }));
    },
  },
  {
    name: 'copy_item',
    title: 'Copy a folder or request',
    description: 'Copy a folder (with everything in it) or a request, in the same collection or in another one of the same workspace. The copy gets new refs; without `name`, a taken name gets a "copy" suffix.' + APPROVAL_NOTE,
    inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'revision', 'ref'], properties: { collection: COLLECTION_ID, revision: REVISION, ref: REF, toCollection: { ...COLLECTION_ID, description: 'Destination collection of the same workspace; omit to stay in the collection.' }, toParent: { ...REF, description: 'Destination folder ref or path; omit for the collection root.' }, name: NAME, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      const t = entity(args.collection, 'collection');
      const toIndex = destinationIndex(t, args.toCollection);
      return mutate(ctx, t.file, args, 'copy_item', (doc) => ops.copyItem(doc, t.index, { ...args, toIndex }), (r) => ({ ref: r.ref }));
    },
  },
  {
    name: 'delete_item',
    title: 'Delete a folder or request',
    description: 'Delete a folder (with everything in it) or a request. DESTRUCTIVE: ask the user to confirm explicitly first, unless they just asked for it, and say which in `basis`.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'revision', 'ref', 'basis'], properties: { collection: COLLECTION_ID, revision: REVISION, ref: REF, basis: BASIS, dryRun: DRY_RUN } },
    annotations: DELETE,
    async handler(args, ctx) {
      const t = entity(args.collection, 'collection');
      return mutate(ctx, t.file, args, 'delete_item', (doc) => ops.deleteItem(doc, t.index, args));
    },
  },

  // ── variables ────────────────────────────────────────────────────────────
  {
    name: 'set_collection_variables',
    title: 'Set collection variables',
    description: 'Add, change or remove the variables of a collection.' + SECRETS_NOTE + APPROVAL_NOTE,
    inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'revision'], properties: { collection: COLLECTION_ID, revision: REVISION, set: { type: 'array', maxItems: 1000, items: { type: 'object', additionalProperties: false, required: ['key'], properties: { key: { type: 'string', maxLength: 200 }, value: { type: ['string', 'number', 'boolean'] }, secret: { type: 'boolean' } } } }, unset: { type: 'array', maxItems: 1000, items: { type: 'string', maxLength: 200 } }, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      const t = entity(args.collection, 'collection');
      return mutate(ctx, t.file, args, 'set_collection_variables', (doc) => ops.setCollectionVariables(doc, t.index, args));
    },
  },
  {
    name: 'upsert_environment',
    title: 'Create or update an environment',
    description: 'Create an environment (give `workspace` and `name`) or update one (give its `environment` id). Variables are merged by name: `set` adds or changes, `unset` removes.' + SECRETS_NOTE + APPROVAL_NOTE,
    inputSchema: { type: 'object', additionalProperties: false, required: ['revision'], properties: { workspace: { ...WORKSPACE_ID, description: 'Workspace to create the environment in (when no `environment`).' }, environment: { ...ENV_ID, description: 'Existing environment to update.' }, name: NAME, revision: REVISION, set: { type: 'array', maxItems: 1000, items: { type: 'object', additionalProperties: false, required: ['key'], properties: { key: { type: 'string', maxLength: 200 }, value: { type: ['string', 'number', 'boolean'] }, secret: { type: 'boolean' }, enabled: { type: 'boolean' } } } }, unset: { type: 'array', maxItems: 1000, items: { type: 'string', maxLength: 200 } }, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      let file;
      let index;
      if (args.environment) { const t = entity(args.environment, 'environment'); file = t.file; index = t.index; } else {
        if (!args.workspace) throw new WorkspaceError('Give `workspace` (and `name`) to create an environment, or `environment` to update one', 'EBADARG');
        file = args.workspace;
      }
      return mutate(ctx, file, args, 'upsert_environment', (doc) => ops.upsertEnvironment(doc, { index, name: args.name, set: args.set, unset: args.unset }), (r, f) => ({ environment: `${f.id}#${r.index}`, created: r.created }));
    },
  },
  {
    name: 'delete_environment',
    title: 'Delete an environment',
    description: 'Delete an environment. DESTRUCTIVE: ask the user to confirm explicitly first, unless they just asked for it, and say which in `basis`. Refused when it holds secret variables (their values would be lost).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['environment', 'revision', 'basis'], properties: { environment: ENV_ID, revision: REVISION, basis: BASIS, dryRun: DRY_RUN } },
    annotations: DELETE,
    async handler(args, ctx) {
      const t = entity(args.environment, 'environment');
      return mutate(ctx, t.file, args, 'delete_environment', (doc) => ops.deleteEnvironment(doc, t.index));
    },
  },
  {
    name: 'set_globals',
    title: 'Set global variables',
    description: 'Add, change or remove the global variables of a workspace. `secrets` declares secret globals without a value.' + SECRETS_NOTE + APPROVAL_NOTE,
    inputSchema: { type: 'object', additionalProperties: false, required: ['workspace', 'revision'], properties: { workspace: WORKSPACE_ID, revision: REVISION, set: { type: 'object', maxProperties: 1000, additionalProperties: { type: ['string', 'number', 'boolean'] } }, unset: { type: 'array', maxItems: 1000, items: { type: 'string', maxLength: 200 } }, secrets: { type: 'array', maxItems: 1000, items: { type: 'string', maxLength: 200 } }, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      return mutate(ctx, args.workspace, args, 'set_globals', (doc) => ops.setGlobals(doc, args));
    },
  },
];

tools.push(...require('./content-tools')({ mutate, entity, WRITE, DELETE, WORKSPACE_ID, REVISION, DRY_RUN, BASIS, NAME, APPROVAL_NOTE }));

module.exports = { tools, APPROVAL_REFUSED };
