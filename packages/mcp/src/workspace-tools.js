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
const BASIS = { type: 'string', enum: ['user_requested', 'user_confirmed'], description: 'Required. "user_requested": the user just asked for this deletion. "user_confirmed": you proposed it and the user explicitly agreed. Ask the user first otherwise.' };
const NAME = { type: 'string', minLength: 1, maxLength: 200 };
const WS_NAME = { type: 'string', minLength: 1, maxLength: 60, pattern: '^[A-Za-z0-9][A-Za-z0-9._ -]*$', description: 'Letters, digits, space, dot, dash and underscore; becomes the file name.' };
const FOLDER_LABEL = { type: 'string', minLength: 1, maxLength: 100, description: 'Which --workspace folder to use (required only when several are configured; see list_collections "workspaces").' };

const SECRETS_NOTE = ' Use {{variables}} for base URLs and credentials and never write a secret value: declare a secret variable without a value (secret: true) and the operator types it in the app.';
const APPROVAL_NOTE = ' A change to a script, URL, authentication or variable is refused unless the operator turned the approval window off (--no-approval); dryRun:true shows what it would do.';
const APPROVAL_REFUSED = 'This change touches a script, URL, authentication or variable. Those need the approval window of the desktop app, which is not available when working on files, so it was not written. Ask the operator to start the server with --no-approval, or use dryRun:true to preview it.';

const ENTITY_ID = /^(.*\.json)#(\d{1,6})$/;
function entity(id, what) {
  const m = ENTITY_ID.exec(String(id));
  if (!m) throw new WorkspaceError(`"${String(id).slice(0, 80)}" is not a ${what} of a workspace file; get ids from list_collections`, 'EBADARG');
  return { file: m[1], index: Number(m[2]) };
}

const stemOf = (rel) => path.posix.basename(rel).replace(/\.workspace\.json$/i, '').replace(/\.json$/i, '');

function checkWsName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,59}$/.test(name) || /[. ]$/.test(name) || name.includes('..')) {
    throw new WorkspaceError('Invalid workspace name: use letters, digits, space, dot, dash or underscore (at most 60), not ending with a dot or a space', 'EBADARG');
  }
  return name;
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
      const applied = await ctx.app.apply({
        baseRevision: current, doc: result.doc, changes: result.changes, sensitive: result.sensitive === true,
        approval: ctx.policy.approval.mode === 'on', approvalTimeoutMs: (ctx.policy.approval.timeoutSec || 120) * 1000, tool, basis: args.basis,
      });
      ctx.log(`${tool}: ${f.id}: ${result.changes.length} change(s) applied by the app`);
      return { revision: applied.revision, workspace: f.id, changes: result.changes, sensitive: result.sensitive, ...extra(result, f) };
    }
    if (result.sensitive && ctx.policy.approval.mode === 'on' && !dry) throw new WorkspaceError(APPROVAL_REFUSED, 'EAPPROVAL');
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
  const r = await ctx.app.act(`workspace.${op}`, { id: target.id, name });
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
          rows.push({ id: e.fileId, name: ctx.redactor.text(e.name, 200), open: e.active, ...(read ? { collections: read.doc.collections.length, environments: read.doc.environments.length, revision: ops.revisionOf(read.doc) } : {}) });
        }
        return { untrustedContent: true, workspaces: rows, total: rows.length };
      }
      if (typeof w.workspaceFiles === 'function') {
        const files = await ctx.access.filterWorkspaces(await w.workspaceFiles());
        const rows = [];
        for (const f of files.slice(0, 200)) {
          const read = await w.readWorkspaceFile(f.id).catch(() => null);
          rows.push({ id: f.id, name: ctx.redactor.text(stemOf(f.rel), 200), folder: f.group, collections: f.collections, environments: f.environments, revision: read ? ops.revisionOf(read.doc) : undefined });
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
        const r = await ctx.app.act('workspace.create', { name });
        await ctx.app.refresh();
        ctx.log(`create_workspace: ${name} (app)`);
        return { workspace: `app:${r.id}`, name, changes, note: 'Created without switching: the user stays on their workspace. To fill it, the user opens it in the app.' };
      }
      if (dryRunOf(ctx, args)) return { dryRun: true, changes: [`+ workspace "${name}"`], file: rel };
      const doc = ops.emptyWorkspace();
      const r = await ctx.workspaces.locked(() => ctx.workspaces.writeJsonAtomic(args.folder || null, rel, `${JSON.stringify(doc, null, 2)}\n`, {}));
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
    description: 'Create a folder in a collection (or update the one with that name or `ref`).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'revision'], properties: { collection: COLLECTION_ID, revision: REVISION, parent: { ...REF, description: 'Parent folder ref or "A/B" path; omit for the collection root.' }, ref: { ...REF, description: 'Existing folder to update.' }, name: NAME, description: { type: 'string', maxLength: 20000 }, dryRun: DRY_RUN } },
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
        request: {
          type: 'object', additionalProperties: false,
          properties: {
            name: NAME,
            method: { type: 'string', maxLength: 15 },
            url: { type: 'string', maxLength: 8000, description: 'Use {{baseUrl}}-style variables for the host.' },
            headers: { type: 'array', maxItems: 100, items: { type: 'object', additionalProperties: false, required: ['key'], properties: { key: { type: 'string', maxLength: 200 }, value: { type: 'string', maxLength: 20000 }, disabled: { type: 'boolean' } } } },
            body: { type: ['object', 'null'], description: '{ mode: "raw", raw, language? } or { mode: "urlencoded", fields: [{ key, value }] }; null removes it.' },
            auth: { type: 'object', description: '{ type: "none"|"inherit" } or bearer { token }, basic { username, password }, apikey { key, value, in: "header"|"query" } — values should be {{variables}}.' },
            description: { type: 'string', maxLength: 20000 },
            scripts: { type: 'object', additionalProperties: false, properties: { prerequest: { type: 'string', maxLength: 200000 }, test: { type: 'string', maxLength: 200000 } }, description: 'Empty string removes a script.' },
          },
        },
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
    name: 'move_item',
    title: 'Move a folder or request',
    description: 'Move a folder or request to another folder (or the collection root), optionally at a position.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['collection', 'revision', 'ref'], properties: { collection: COLLECTION_ID, revision: REVISION, ref: REF, toParent: { ...REF, description: 'Destination folder ref or path; omit for the collection root.' }, position: { type: 'integer', minimum: 0, maximum: 5000 }, dryRun: DRY_RUN } },
    annotations: WRITE,
    async handler(args, ctx) {
      const t = entity(args.collection, 'collection');
      return mutate(ctx, t.file, args, 'move_item', (doc) => ops.moveItem(doc, t.index, args));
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

module.exports = { tools, APPROVAL_REFUSED };
