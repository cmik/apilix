import { hasLooseScript, liveAiBlock, subFlows } from '@apilix/core/flow-model';
import type { ApilixFlow, AppCollection, AppEnvironment } from '../types';
import { buildPostmanExport } from './postmanExport';
import { presetsOf } from './runPresets';
import { allowedDomainsFor } from './domains';
import { buildServerSchedules, flowInputs, resolveFlowSchedule, scheduledCollections } from './schedules';
import type { Schedule, ScheduleContext } from './schedules';
import { buildTar, type TarFile } from './tarArchive';

/**
 * The schedules of the app as a folder `apilix monitor` can run on a server (a "monitor bundle"): monitor.json, the
 * collections, flows and environments the schedules use, and a `.env.example` for the webhook URLs. A webhook URL is a secret
 * that stays on this computer: the file only names the environment variable that will hold it.
 */

export const BUNDLE_DIR = 'apilix-monitor';

function slug(text: string, fallback: string): string {
  let out = '';
  for (const c of text.trim()) {
    const ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
    out += ok ? c : (out.length > 0 && !out.endsWith('-') ? '-' : '');
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  return (out || fallback).slice(0, 40);
}

/** A name not in `used` yet (compared without case): name, name-2, name-3... */
function unique(base: string, used: Set<string>): string {
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}-${n}`;
  used.add(name.toLowerCase());
  return name;
}

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

export interface MonitorBundle {
  files: TarFile[];
  /** Schedule id -> why it is not in the bundle. */
  skipped: Record<string, string>;
  exported: number;
  /** Names of the environment variables to fill in before starting. */
  webhookVariables: string[];
}

export function buildMonitorBundle(schedules: Schedule[], ctx: ScheduleContext): MonitorBundle {
  const files: TarFile[] = [];
  const skipped: Record<string, string> = {};
  const targets: unknown[] = [];
  const webhookVariables: string[] = [];
  const targetNames = new Set<string>();
  const collectionFiles = new Map<string, string>();
  const envFiles = new Map<string, string>();
  const collectionFileNames = new Set<string>();
  const envFileNames = new Set<string>();
  const varsFiles = new Map<string, string>();
  const varsFileNames = new Set<string>();
  const flowFiles = new Map<string, string>();
  const flowFileNames = new Set<string>();
  let globalsFile: string | undefined;
  let caFile: string | undefined;
  let callsAi = false;

  // what the app would not run (no request, a deleted collection...) is not exported either
  const notRunnable = buildServerSchedules(schedules, ctx).skipped;

  const add = (path: string, content: string) => files.push({ path: `${BUNDLE_DIR}/${path}`, content });

  function collectionFile(c: AppCollection): string {
    let file = collectionFiles.get(c._id);
    if (!file) {
      file = `collections/${unique(slug(c.info.name, 'collection'), collectionFileNames)}.json`;
      collectionFiles.set(c._id, file);
      add(file, json(buildPostmanExport(c, ctx.schemas)));
    }
    return file;
  }
  function envFile(e: AppEnvironment): string {
    let file = envFiles.get(e._id);
    if (!file) {
      file = `environments/${unique(slug(e.name, 'environment'), envFileNames)}.postman_environment.json`;
      envFiles.set(e._id, file);
      add(file, json({ name: e.name, values: e.values, _postman_variable_scope: 'environment' }));
    }
    return file;
  }

  /** The name of a target, and the variables that will hold its webhook URLs. */
  function named(s: Schedule) {
    const name = unique(slug(s.name, 'schedule'), targetNames);
    const prefix = `APILIX_WEBHOOK_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
    const webhooks = s.webhooks.map((h, i) => {
      const urlEnv = `${prefix}_${i + 1}`;
      webhookVariables.push(urlEnv);
      return { urlEnv, format: h.format };
    });
    return { name, webhooks };
  }
  const scriptsReadSecrets = (collections: AppCollection[]) => ctx.settings?.protectScriptSecrets === false || (collections.length > 0 && collections.every(c => ctx.settings?.scriptSecretsAllowed?.includes(c._id)));
  /** The certificate choices of the app, and the alerts. */
  function finish(target: Record<string, unknown>, s: Schedule, webhooks: unknown[]) {
    if (ctx.settings?.customCAs?.trim()) {
      if (!caFile) { caFile = 'certificates/ca.pem'; add(caFile, ctx.settings.customCAs); }
      target.caCert = caFile;
    }
    if (ctx.settings?.sslVerification === false) target.sslVerification = false;
    if (ctx.settings?.tlsExceptions?.length) target.insecureHosts = ctx.settings.tlsExceptions;
    target.alerts = {
      webhooks,
      alertAfter: s.alertAfter,
      onRecovery: s.onRecovery,
      ...(s.repeatEvery ? { repeatEvery: s.repeatEvery } : {}),
    };
  }

  /** A workspace file with the flow and what it uses. The environment is a file of its own, as for a collection. */
  function flowFile(flow: ApilixFlow, collections: AppCollection[]): string {
    // two schedules of a flow can have other values in its Start block (see resolveFlowSchedule)
    const key = JSON.stringify([flow.id, flowInputs(flow).map(i => i.value)]);
    let file = flowFiles.get(key);
    if (!file) {
      file = `flows/${unique(slug(flow.name, 'flow'), flowFileNames)}.json`;
      flowFiles.set(key, file);
      const domains = Object.fromEntries(collections.map(c => [c._id, allowedDomainsFor(ctx.settings, c._id) ?? null]));
      add(file, json({
        collections, flows: [flow, ...subFlows(flow, ctx.flows ?? []).flows],
        collectionVariables: Object.fromEntries(collections.map(c => [c._id, ctx.collectionVariables[c._id] ?? {}])),
        globalVariables: ctx.globals, globalVariableMeta: ctx.globalVariableMeta ?? {}, responseSchemas: ctx.schemas,
        ...(Object.values(domains).some(Boolean) ? { allowedDomains: domains } : {}),
      }));
    }
    return file;
  }

  for (const s of schedules) {
    if (!s.enabled) { skipped[s.id] = 'The schedule is paused'; continue; }
    if (notRunnable[s.id]) { skipped[s.id] = notRunnable[s.id]; continue; }
    if (s.flowId !== undefined) {
      const found = resolveFlowSchedule(s, ctx);
      if ('problem' in found) { skipped[s.id] = found.problem; continue; }
      const collections = scheduledCollections(s, ctx);
      const { name, webhooks } = named(s);
      const target: Record<string, unknown> = { name, flow: found.flow.id, workspace: flowFile(found.flow, collections), every: s.every, schemaMode: ctx.schemaMode };
      if (Object.keys(found.inputs).length > 0) target.inputs = found.inputs;
      if (s.allowAi && liveAiBlock(found.flow, ctx.flows ?? [])) { callsAi = true; target.allowAi = true; if (ctx.ai?.sendResponseBodies === false) target.aiShapeOnly = true; }
      if (found.environment) target.environment = envFile(found.environment);
      const readers = collections.filter(c => scriptsReadSecrets([c]));
      if (ctx.settings?.protectScriptSecrets === false) target.allowScriptSecrets = true; // a script without a collection reads them too
      else if (readers.length > 0) target.allowScriptSecrets = readers.length === collections.length && !hasLooseScript(found.flow, ctx.flows ?? []) ? true : readers.map(c => c._id);
      finish(target, s, webhooks);
      targets.push(target);
      continue;
    }
    const collection = ctx.collections.find(c => c._id === s.collectionId);
    if (!collection) { skipped[s.id] = 'The collection no longer exists'; continue; }
    const preset = s.presetId ? presetsOf(collection).find(p => p.id === s.presetId) : undefined;
    if (s.presetId && !preset) { skipped[s.id] = 'The run preset no longer exists'; continue; }
    const env = s.environmentId ? ctx.environments.find(e => e._id === s.environmentId) : undefined;
    if (s.environmentId && !env) { skipped[s.id] = 'The environment no longer exists'; continue; }

    const { name, webhooks } = named(s);
    const target: Record<string, unknown> = { name, collection: collectionFile(collection), every: s.every };
    if (env) target.environment = envFile(env);
    target.schemaMode = ctx.schemaMode; // the run-level ceiling of the app, or strict links would only warn
    if (preset) target.preset = preset.id;
    const vars = ctx.collectionVariables[collection._id] ?? {};
    if (Object.keys(vars).length > 0) {
      let file = varsFiles.get(collection._id);
      if (!file) { file = `variables/${unique(slug(collection.info.name, 'collection'), varsFileNames)}.json`; varsFiles.set(collection._id, file); add(file, json(vars)); }
      target.collectionVars = file;
    }
    if (Object.keys(ctx.globals).length > 0) {
      if (!globalsFile) { globalsFile = 'globals.json'; // the secret flags travel with the values, so that the CLI hides these from scripts too
        const secret = (key: string) => ctx.globalVariableMeta?.[key]?.secret === true;
        add(globalsFile, json(Object.keys(ctx.globals).some(secret)
          ? { values: Object.entries(ctx.globals).map(([key, value]) => ({ key, value, enabled: true, ...(secret(key) ? { secret: true } : {}) })) }
          : ctx.globals));
      }
      target.globals = globalsFile;
    }
    // what the app allows for this collection goes with it
    if (scriptsReadSecrets([collection])) target.allowScriptSecrets = true;
    const domains = allowedDomainsFor(ctx.settings, collection._id);
    if (domains) target.allowDomains = domains;
    finish(target, s, webhooks);
    targets.push(target);
  }

  add('monitor.json', json({ outDir: 'monitor-reports', keepReports: 20, targets }));
  add('.env.example', [
    '# One variable per webhook: the URL the alert is posted to (a secret, which is why it is not in monitor.json).',
    '# Copy this file to .env, fill it in, and keep it out of version control.',
    ...(webhookVariables.length > 0 ? webhookVariables.map(v => `${v}=`) : ['# This bundle has no webhook: failures are only kept in the reports.']),
    ...(callsAi ? ['', '# The AI the AI blocks call (anthropic or openai-compat; the address is for openai-compat). The key is not exported.', 'APILIX_AI_PROVIDER=', 'APILIX_AI_MODEL=', 'APILIX_AI_API_KEY=', 'APILIX_AI_BASE_URL=', `APILIX_AI_MAX_CONTEXT_TOKENS=${ctx.ai?.maxContextTokens ?? ''}`] : []),
    '',
  ].join('\n'));
  add('README.txt', [
    'Apilix monitor bundle: the schedules of the app, to run around the clock on a server.',
    '',
    '1. Install the Apilix CLI on the server (Node 22.14 or newer).',
    '2. Copy .env.example to .env and fill in the webhook URLs.',
    '3. Start it:   set -a; . ./.env; set +a; apilix monitor monitor.json',
    '   (Ctrl+C or SIGTERM stops it cleanly; --once runs every target once and exits 1 if one fails, for cron.)',
    '',
    'Scripts cannot read secret variables, unless a target in monitor.json has "allowScriptSecrets": true',
    '(set for the collections you allowed in the app).',
    ...(callsAi ? ['The AI blocks of a flow call the AI only when its target has "allowAi": true, with the APILIX_AI_* variables of .env.'] : []),
    '',
    'The environments and variables are written as they are in the app, secrets included: keep this folder private.',
    'Reports and the alert state are kept in monitor-reports/. Database connections of the app are not part of a',
    'bundle; the response schemas a collection uses are inside its file.',
    '',
  ].join('\n'));

  return { files, skipped, exported: targets.length, webhookVariables };
}

export function buildMonitorBundleTar(schedules: Schedule[], ctx: ScheduleContext): { tar: Uint8Array; bundle: MonitorBundle } {
  const bundle = buildMonitorBundle(schedules, ctx);
  return { tar: buildTar(bundle.files), bundle };
}
