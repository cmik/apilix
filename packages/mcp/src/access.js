'use strict';

/**
 * Applies the policy to what an agent asks: filters what it can list and checks each call against the workspace it
 * targets. The agent's own words are never used to decide anything: the target workspace comes from the entry the
 * server loads itself.
 */

const policyLib = require('./policy');
const { WorkspaceError } = require('./workspace');

const stemOf = (rel) => String(rel).split('/').pop().replace(/\.workspace\.json$/i, '').replace(/\.json$/i, '');

/**
 * Workspace of an index/loaded entry: an app workspace; a workspace FILE of a --workspace folder (its id is the
 * file id, its name the file name without extension, its group the folder); or, for a loose collection or
 * environment file, the folder itself.
 */
function wsOfEntry(entry) {
  if (!entry.workspaceId && entry.root && entry.rel && entry.sub !== null && entry.sub !== undefined) {
    return { id: String(entry.id).replace(/#\d+$/, ''), name: stemOf(entry.rel), group: entry.root.label };
  }
  const id = entry.workspaceId || (entry.root && entry.root.label) || '';
  const name = entry.workspaceName || (entry.root && entry.root.label) || id;
  return { id, name };
}

function createAccess({ policy, workspaces, app, created = new Set() }) {
  /** Workspaces this session created get the rights of the policy's `created` block (see policy.rightsFor). */
  const mark = (ws) => (created.has(ws.id) ? { ...ws, created: true } : ws);
  /** App mode: the rights are matched on the app's own name and id, never on the sanitised file name of the mirror. */
  const appWs = (e) => mark({ id: e.id, name: e.name, group: 'app', ambiguousName: app.entries().filter((w) => w.name === e.name).length > 1 });
  const fromApp = (entry) => {
    const cur = app && app.current;
    const e = cur && app.entries().find((w) => w.id === cur.id);
    return e && (!entry.workspaceId) ? appWs(e) : null;
  };

  /** Names carried by several workspaces never match a policy block by name (the id must be used). */
  async function ambiguousNames() {
    const list = typeof workspaces.exposed === 'function' ? await workspaces.exposed()
      : (typeof workspaces.workspaceFiles === 'function' ? (await workspaces.workspaceFiles()).map((w) => ({ name: stemOf(w.rel) })) : []);
    const counts = new Map();
    for (const w of list) counts.set(w.name, (counts.get(w.name) || 0) + 1);
    return new Set([...counts].filter(([, n]) => n > 1).map(([name]) => name));
  }

  async function wsInfo(entry) {
    const mapped = fromApp(entry);
    if (mapped) return mapped;
    const ws = wsOfEntry(entry);
    return mark({ ...ws, ambiguousName: (await ambiguousNames()).has(ws.name) });
  }

  const rightsOf = (ws) => policyLib.rightsFor(policy, ws);
  const has = (r, feature, right) => !!(r[feature] && r[feature].has(right));

  const deny = (ws, what) => new WorkspaceError(`Not allowed by the server policy: ${what} on workspace "${ws.name}"`, 'EDENIED');
  /** What the provider itself says for an id that belongs to no workspace, so a hidden workspace cannot be told apart. */
  async function missing() {
    const probe = typeof workspaces.exposed === 'function' ? 'zz-none.json#0' : (workspaces.labels.length > 1 ? 'zz-none:x.json' : 'zz-none.json');
    try { await workspaces.loadCollection(probe); } catch (e) { if (e instanceof WorkspaceError) return e; }
    return new WorkspaceError('Not found', 'ENOTFOUND');
  }

  /** A workspace where nothing is allowed is as good as absent: it must not be told apart from a missing one. */
  const visible = (r) => has(r, 'requests', 'read') || has(r, 'environments', 'read') || has(r, 'runner', 'execute');

  /** What a listing may show of the index. `namesOnly` entries carry no content (execute without read). */
  async function filterIndex(idx) {
    const ambiguous = await ambiguousNames();
    const info = (e) => { const mapped = fromApp(e); if (mapped) return mapped; const ws = wsOfEntry(e); return mark({ ...ws, ambiguousName: ambiguous.has(ws.name) }); };
    const collections = [];
    for (const c of idx.collections) {
      const r = rightsOf(info(c));
      if (has(r, 'requests', 'read')) collections.push(c);
      else if (has(r, 'runner', 'execute')) collections.push({ ...c, namesOnly: true });
    }
    const environments = [];
    for (const e of idx.environments) {
      const r = rightsOf(info(e));
      if (has(r, 'environments', 'read')) environments.push(e);
      else if (has(r, 'runner', 'execute')) environments.push({ ...e, namesOnly: true });
    }
    return { ...idx, collections, environments, labels: visibleLabels([...collections, ...environments]) };
  }

  /** The --workspace folders a listing may name: one where nothing is allowed stays unnamed. */
  function visibleLabels(entries) {
    if (typeof workspaces.exposed === 'function') return workspaces.labels; // app data: a fixed label, not a workspace
    return workspaces.labels.filter((l) => visible(rightsOf({ id: l, name: l })) || entries.some((e) => e.root && e.root.label === l));
  }

  /** Workspace and rights of a workspace FILE id (what the workspace tools take as `workspace`). */
  async function fileRights(id) {
    if (app) { // the app's workspaces: the open one is also a mirror file, the others are only known to the app
      const ws = appWs(app.resolveId(id));
      return { ws, rights: rightsOf(ws) };
    }
    const f = await workspaces.readWorkspaceFile(id);
    const ws = mark({ id: f.id, name: stemOf(f.rel), group: f.root.label, ambiguousName: (await ambiguousNames()).has(stemOf(f.rel)) });
    return { ws, rights: rightsOf(ws) };
  }

  /** The folder a new workspace file would go in (a --workspace label), as a pseudo workspace for the rights. */
  function folderWs(label) {
    const l = label || (workspaces.labels.length === 1 ? workspaces.labels[0] : null);
    return l ? { id: l, name: l } : null;
  }

  /** Does an index/loaded entry belong to the workspace the agent named (app id, name, workspace file id, folder label)? */
  function matchesWorkspace(entry, wanted) {
    const w = fromApp(entry) || wsOfEntry(entry);
    const fileId = String(entry.id).replace(/#\d+$/, '');
    return [w.id, w.name, fileId, entry.workspaceName, entry.root && entry.root.label].filter(Boolean).includes(wanted);
  }

  async function entryRights(loader, id, wanted) {
    const entry = await loader(id);
    if (wanted !== undefined && !matchesWorkspace(entry, wanted)) throw new WorkspaceError(`"${String(id).slice(0, 80)}" is not in the workspace "${String(wanted).slice(0, 80)}"`, 'EBADARG');
    const ws = await wsInfo(entry);
    return { ws, rights: rightsOf(ws) };
  }

  const need = async (ws, r, feature, right) => {
    if (!has(r, feature, right)) throw visible(r) ? deny(ws, `${feature}:${right}`) : await missing();
  };

  /**
   * Check one tool call. Throws WorkspaceError when refused; returns { namesOnly } for the calls that may answer
   * with names only.
   */
  async function authorize(tool, args) {
    switch (tool) {
      case 'list_collections':
        return {};
      case 'list_requests': {
        const { ws, rights } = await entryRights(workspaces.loadCollection, args.collection, args.workspace);
        if (has(rights, 'requests', 'read')) return {};
        if (has(rights, 'runner', 'execute')) return { namesOnly: true };
        throw visible(rights) ? deny(ws, 'requests:read') : await missing();
      }
      case 'get_request': {
        const { ws, rights } = await entryRights(workspaces.loadCollection, args.collection, args.workspace);
        await need(ws, rights, 'requests', 'read');
        return {};
      }
      case 'export_docs': {
        const { ws, rights } = await entryRights(workspaces.loadCollection, args.collection, args.workspace);
        await need(ws, rights, 'requests', 'read');
        await need(ws, rights, 'docs', 'read');
        if (args.environment) {
          const env = await entryRights(workspaces.loadEnvironment, args.environment, args.workspace);
          await need(env.ws, env.rights, 'environments', 'read');
        }
        return {};
      }
      case 'run_request':
      case 'run_collection': {
        const { ws, rights } = await entryRights(workspaces.loadCollection, args.collection, args.workspace);
        await need(ws, rights, 'runner', 'execute');
        if (args.environment) {
          const env = await entryRights(workspaces.loadEnvironment, args.environment, args.workspace);
          await need(env.ws, env.rights, 'runner', 'execute');
        }
        return {};
      }
      case 'list_workspaces':
        return {};
      case 'create_workspace': {
        const ws = folderWs(args.folder);
        if (ws) await need(ws, rightsOf(ws), 'workspaces', 'create');
        return {};
      }
      case 'rename_workspace': {
        const { ws, rights } = await fileRights(args.workspace);
        await need(ws, rights, 'workspaces', 'write');
        return {};
      }
      case 'duplicate_workspace': {
        const { ws, rights } = await fileRights(args.workspace);
        await need(ws, rights, 'workspaces', 'read');
        const target = { id: ws.group, name: ws.group };
        await need(target, rightsOf(target), 'workspaces', 'create');
        return {};
      }
      case 'delete_workspace': {
        const { ws, rights } = await fileRights(args.workspace);
        await need(ws, rights, 'workspaces', 'delete');
        return {};
      }
      case 'list_flows':
      case 'get_flow':
      case 'upsert_flow':
      case 'patch_flow':
      case 'delete_flow': {
        const { ws, rights } = await fileRights(args.workspace);
        await need(ws, rights, 'requests', 'read');
        await need(ws, rights, 'flows', tool === 'delete_flow' ? 'delete' : (tool === 'upsert_flow' || tool === 'patch_flow' ? 'write' : 'read'));
        return {};
      }
      case 'list_schemas':
      case 'upsert_schema': {
        const { ws, rights } = await fileRights(args.workspace);
        await need(ws, rights, 'requests', tool === 'upsert_schema' ? 'write' : 'read');
        return {};
      }
      case 'list_examples':
      case 'add_example':
      case 'delete_example':
      case 'set_request_schemas': {
        const { ws, rights } = await entryRights(workspaces.loadCollection, args.collection);
        await need(ws, rights, 'requests', tool === 'list_examples' ? 'read' : (tool === 'delete_example' ? 'delete' : 'write'));
        return {};
      }
      case 'create_collection':
      case 'set_active_environment':
      case 'set_globals': {
        const { ws, rights } = await fileRights(args.workspace);
        await need(ws, rights, tool === 'create_collection' ? 'requests' : 'environments', 'write');
        return {};
      }
      case 'upsert_environment': {
        const { ws, rights } = args.environment ? await entryRights(workspaces.loadEnvironment, args.environment) : await fileRights(args.workspace || '');
        await need(ws, rights, 'environments', 'write');
        return {};
      }
      case 'delete_environment': {
        const { ws, rights } = await entryRights(workspaces.loadEnvironment, args.environment);
        await need(ws, rights, 'environments', 'delete');
        return {};
      }
      case 'list_databases':
      case 'upsert_database':
      case 'delete_database': {
        const { ws, rights } = await fileRights(args.workspace);
        await need(ws, rights, 'databases', tool === 'list_databases' ? 'read' : 'write');
        return {};
      }
      case 'list_mocks':
      case 'upsert_mock_collection':
      case 'upsert_mock_route':
      case 'delete_mock': {
        const { ws, rights } = await fileRights(args.workspace);
        await need(ws, rights, 'mocks', tool === 'list_mocks' ? 'read' : 'write');
        return {};
      }
      case 'run_database_query':
        if (!app) throw new WorkspaceError('Database queries go through the app: start the server with --app.', 'EUNSUPPORTED');
        await app.refresh();
        if (!has(rightsOf(app.current ? appWs(app.entries().find((w) => w.id === app.current.id) || { id: app.current.id, name: app.current.name }) : null), 'databases', 'execute')) throw new WorkspaceError('Not allowed by the server policy: databases:execute', 'EDENIED');
        return {};
      case 'start_mock_server':
      case 'stop_mock_server':
        if (!app) throw new WorkspaceError('The mock server belongs to the app: start the server with --app.', 'EUNSUPPORTED');
        await app.refresh();
        if (!has(rightsOf(app.current ? appWs(app.entries().find((w) => w.id === app.current.id) || { id: app.current.id, name: app.current.name }) : null), 'mocks', 'execute')) throw new WorkspaceError('Not allowed by the server policy: mocks:execute', 'EDENIED');
        return {};
      case 'list_history':
        if (app) await app.refresh(); // the app answers for the workspace open now, authorize that one
        if (!has(rightsOf(app && app.current ? appWs(app.entries().find((w) => w.id === app.current.id) || { id: app.current.id, name: app.current.name }) : null), 'history', 'read')) throw new WorkspaceError('Not allowed by the server policy: history:read', 'EDENIED');
        return {};
      case 'update_collection':
      case 'copy_item':
      case 'upsert_folder':
      case 'upsert_request':
      case 'upsert_requests':
      case 'move_item':
      case 'delete_collection':
      case 'delete_item':
      case 'set_collection_variables': {
        const { ws, rights } = await entryRights(workspaces.loadCollection, args.collection);
        const needs = tool === 'delete_collection' || tool === 'delete_item' ? ['requests', 'delete'] : (tool === 'set_collection_variables' ? ['environments', 'write'] : ['requests', 'write']);
        await need(ws, rights, ...needs);
        return {};
      }
      case 'get_last_results':
        if (!has(rightsOf(null), 'runner', 'read')) throw new WorkspaceError('Not allowed by the server policy: runner:read', 'EDENIED');
        return {};
      case 'import_collection': {
        const label = args.workspace || (workspaces.labels.length === 1 ? workspaces.labels[0] : null);
        const ws = { id: label || '', name: label || '(unspecified)' };
        const r = rightsOf(ws);
        // asked here, not by the write itself, whose message would name every folder
        if (!label) throw new WorkspaceError(`Specify which workspace to write to (one of: ${visibleLabels([]).join(', ')})`, 'EBADPATH');
        await need(ws, r, 'requests', 'write');
        return {};
      }
      default:
        return {};
    }
  }

  /** Workspace files the agent may list: where the workspaces:read right is granted. */
  async function filterWorkspaces(list) {
    const ambiguous = await ambiguousNames();
    return list.filter((w) => {
      const name = w.rel ? stemOf(w.rel) : w.name;
      const ws = mark({ id: w.id, name, group: w.group, ambiguousName: ambiguous.has(name) });
      return has(rightsOf(ws), 'workspaces', 'read');
    });
  }

  /** App mode: the workspaces of the app the agent may list (workspaces:read). */
  async function filterAppWorkspaces(list) {
    return list.filter((w) => has(rightsOf(appWs(w)), 'workspaces', 'read'));
  }

  /** Resources expose full definitions: they need the read right itself, names-only is not enough. */
  async function authorizeResource(kind, id) {
    const loader = kind === 'collection' ? workspaces.loadCollection : workspaces.loadEnvironment;
    const { ws, rights } = await entryRights(loader, id);
    await need(ws, rights, kind === 'collection' ? 'requests' : 'environments', 'read');
  }

  /** Keep only what resources/list may show (read right, not names-only). */
  async function filterResources(idx) {
    const f = await filterIndex(idx);
    return { ...idx, collections: f.collections.filter((c) => !c.namesOnly), environments: f.environments.filter((e) => !e.namesOnly) };
  }

  return {
    policy,
    toolVisible: (name) => policyLib.toolVisible(policy, name),
    approvalOf: async (fileId) => policyLib.approvalFor(policy, (await fileRights(fileId)).ws),
    matchesWorkspace,
    filterIndex, filterResources, filterWorkspaces, filterAppWorkspaces, authorize, authorizeResource,
  };
}

module.exports = { createAccess, wsOfEntry };
