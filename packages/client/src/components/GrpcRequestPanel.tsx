import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useScrollActiveTab } from '../hooks/useScrollActiveTab';
import { renderMarkdown, EMPTY_PREVIEW_HTML } from '../utils/markdown';
import ScriptTab from './ScriptTab';
import VarInput from './VarInput';
import { FIELD_CLASS } from './fieldClasses';
import { describeGrpc, reflectGrpc } from '../api';
import { useApp } from '../store';
import { resolveGrpcConfig } from '../utils/grpcConfig';
import type { GrpcDescription } from '../api';
import type { VariableSuggestion } from '../utils/variableAutocomplete';
import type { GrpcRequestConfig, UntrustedHost } from '../types';
import UntrustedCertificateNotice from './UntrustedCertificateNotice';
import { matchImports, parseGrpcConfig, stringifyGrpcConfig } from '../utils/grpcConfig';

type MainTab = 'Message' | 'Metadata' | 'Proto' | 'Settings' | 'Pre-request' | 'Tests' | 'Assertions' | 'Schema' | 'Docs';

export interface GrpcRequestPanelProps {
  bodyRaw: string;
  preRequestScript: string;
  testScript: string;
  description: string;
  variableSuggestions: VariableSuggestion[];
  preRequestHasError: boolean;
  testHasError: boolean;
  activeTabId: string | null;
  requestNames: string[];
  requestItems: Array<{ id: string; name: string }>;
  /** merged variables, to resolve the target and the metadata before asking the server */
  resolvedVars?: Record<string, string>;
  /** metadata the app adds from the inherited authorization (sent with the call, so also with the reflection) */
  authMetadata?: Array<{ key: string; value: string }>;
  /** Assertions and Schema tabs (as on an HTTP request); rendered by the builder, which owns the response. */
  assertionsTab?: ReactNode;
  schemaTab?: ReactNode;
  onBodyChange: (v: string) => void;
  onPreRequestChange: (v: string) => void;
  onTestChange: (v: string) => void;
  onDescriptionChange: (v: string) => void;
  onPreRequestSyntaxCheck: (hasError: boolean) => void;
  onTestSyntaxCheck: (hasError: boolean) => void;
}

const inputClass = FIELD_CLASS;
const labelClass = 'text-xs text-slate-400 mb-1 block';

export default function GrpcRequestPanel(props: GrpcRequestPanelProps) {
  const { bodyRaw, preRequestScript, testScript, description, variableSuggestions, activeTabId, onBodyChange } = props;
  const [tab, setTab] = useState<MainTab>('Message');
  const stripRef = useScrollActiveTab<HTMLDivElement>(tab);
  const [docsMode, setDocsMode] = useState<'edit' | 'preview'>('edit');
  const cfg = useMemo(() => parseGrpcConfig(bodyRaw), [bodyRaw]);
  const [desc, setDesc] = useState<GrpcDescription | null>(null);
  const [descError, setDescError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reflecting, setReflecting] = useState(false);
  const [untrusted, setUntrusted] = useState<UntrustedHost[]>([]);
  const { state } = useApp();
  const fileInput = useRef<HTMLInputElement>(null);

  // the latest config, for results that arrive later (reflection): they must not overwrite what was edited meanwhile
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const bodyRef = useRef(onBodyChange);
  bodyRef.current = onBodyChange;
  const update = (patch: Partial<GrpcRequestConfig>) => onBodyChange(stringifyGrpcConfig({ ...cfg, ...patch }));
  const updateLatest = (patch: Partial<GrpcRequestConfig>) => bodyRef.current(stringifyGrpcConfig({ ...cfgRef.current, ...patch }));
  const setTls = (patch: NonNullable<GrpcRequestConfig['tls']>) => update({ tls: { ...cfg.tls, ...patch } });

  // The .proto is read again (by the server, in memory) whenever its text changes: services, methods, starter messages.
  const protoKey = cfg.proto.source + '\u0000' + JSON.stringify(cfg.proto.imports ?? {}) + '\u0000' + (cfg.proto.descriptor ?? '');
  useEffect(() => {
    if (!cfg.proto.source.trim() && !cfg.proto.descriptor) { setDesc(null); setDescError(null); return; }
    let cancelled = false;
    const t = setTimeout(async () => {
      const r = await describeGrpc({ source: cfg.proto.source, imports: cfg.proto.imports, descriptor: cfg.proto.descriptor });
      if (cancelled) return;
      if (r.ok) {
        setDesc(r.description); setDescError(null);
        // the chosen method is gone from the .proto: do not keep calling a stale name
        if (cfg.method && !r.description.services.some(s => s.name === cfg.service && s.methods.some(m => m.name === cfg.method))) update({ service: '', method: '' });
      } else { setDesc(null); setDescError(r.error); }
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [protoKey]);

  const methods = useMemo(() => (desc?.services ?? []).flatMap(s => s.methods.map(m => ({ service: s.name, ...m }))), [desc]);
  const choice = methods.find(m => m.service === cfg.service && m.name === cfg.method);
  const choiceKey = choice ? `${choice.service}/${choice.name}` : '';

  function pickMethod(key: string) {
    const m = methods.find(x => `${x.service}/${x.name}` === key);
    if (!m) { update({ service: '', method: '' }); return; }
    const example = desc?.examples[m.requestType];
    // keep what the user typed; replace an empty message or the example of the previous method
    const previousExample = choice ? desc?.examples[choice.requestType] : undefined;
    const autoFilled = previousExample !== undefined && cfg.message.trim() === JSON.stringify(previousExample, null, 2);
    const keepMessage = cfg.message.trim() !== '' && cfg.message.trim() !== '{}' && !autoFilled;
    update({ service: m.service, method: m.name, ...(keepMessage || example === undefined ? {} : { message: JSON.stringify(example, null, 2) }) });
  }

  async function onPickFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    const read = await Promise.all(Array.from(files).map(async f => ({ name: f.name, text: await f.text() })));
    // the main file is the one that declares a service, else the first
    const main = read.find(f => f.text.split('\n').some(l => l.trim().startsWith('service '))) ?? read[0];
    const others = read.filter(f => f !== main);
    const { imports, missing } = matchImports(main.text, [...others, ...(cfg.proto.imports ? Object.entries(cfg.proto.imports).map(([name, text]) => ({ name, text })) : [])]);
    update({ proto: { name: main.name, source: main.text, imports: Object.keys(imports).length ? imports : undefined }, service: '', method: '' });
    setNotice(missing.length ? `Not found among the picked files: ${missing.join(', ')}. Pick them together with the main file.` : null);
    if (fileInput.current) fileInput.current.value = '';
  }

  async function onReflect() {
    setReflecting(true); setNotice(null); setDescError(null); setUntrusted([]);
    const resolved = resolveGrpcConfig(cfg, props.resolvedVars ?? {});
    const asked = { target: cfg.target, source: cfg.proto.source };
    // the headers of the call: inherited authorization first, the metadata of the request win
    const metadata = [...(props.authMetadata ?? []).filter(a => !(resolved.metadata ?? []).some(m => m.key.toLowerCase() === a.key.toLowerCase())), ...(resolved.metadata ?? [])];
    const r = await reflectGrpc({
      target: resolved.target,
      tls: resolved.tls,
      metadata,
      timeoutMs: Number(resolved.timeoutMs) > 0 ? Number(resolved.timeoutMs) : undefined,
    });
    setReflecting(false);
    if (!r.ok) { setDescError(r.error); setUntrusted(r.untrustedHosts ?? []); return; }
    // edited meanwhile (another target, a .proto typed): this answer is stale
    if (cfgRef.current.target !== asked.target || cfgRef.current.proto.source !== asked.source) { setNotice('The request changed while the server was being asked: the answer was left out.'); return; }
    const stillThere = r.description.services.some(s => s.name === cfgRef.current.service && s.methods.some(m => m.name === cfgRef.current.method));
    // the schema replaces the .proto text (a text, when there is one, wins over a descriptor)
    updateLatest({ proto: { name: `Reflection of ${resolved.target}`, source: '', descriptor: r.descriptor }, ...(stillThere ? {} : { service: '', method: '' }) });
    setDesc(r.description);
    setNotice(`Schema read from the server: ${r.services.join(', ')}.`);
  }

  const metadata = cfg.metadata ?? [];
  const setMetadata = (m: NonNullable<GrpcRequestConfig['metadata']>) => update({ metadata: m });
  const mtls = cfg.tls?.mode === 'mtls';
  const tlsOn = cfg.tls?.mode === 'tls' || mtls;

  const TABS: { id: MainTab; hasError?: boolean }[] = [
    { id: 'Message' }, { id: 'Metadata' }, { id: 'Proto' }, { id: 'Settings' },
    { id: 'Pre-request', hasError: props.preRequestHasError && !!preRequestScript.trim() },
    { id: 'Tests', hasError: props.testHasError && !!testScript.trim() },
    ...(props.assertionsTab ? [{ id: 'Assertions' as MainTab }] : []),
    ...(props.schemaTab ? [{ id: 'Schema' as MainTab }] : []),
    { id: 'Docs' },
  ];

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-hidden" data-testid="grpc-panel">
      <div className="flex gap-3 p-3 border-b border-slate-700 bg-slate-800/60 shrink-0 flex-wrap items-end">
        <div className="flex-1 min-w-[200px]">
          <label className={labelClass}>Target (host:port)</label>
          <VarInput value={cfg.target} onChange={v => update({ target: v })} variableSuggestions={variableSuggestions} placeholder="localhost:50051 or {{grpcHost}}" className={inputClass} />
        </div>
        <div className="flex-1 min-w-[220px]">
          <label className={labelClass}>Service / method</label>
          <select aria-label="Service and method" value={choiceKey} onChange={e => pickMethod(e.target.value)} className={inputClass} disabled={methods.length === 0}>
            <option value="">{methods.length === 0 ? 'Import a .proto first' : 'Choose a method…'}</option>
            {methods.map(m => (
              <option key={`${m.service}/${m.name}`} value={`${m.service}/${m.name}`} disabled={m.clientStreaming}>
                {m.service}/{m.name}{m.serverStreaming ? ' (server stream)' : ''}{m.clientStreaming ? ' (client stream: not supported)' : ''}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div ref={stripRef} className="flex overflow-x-auto border-b border-slate-700 bg-slate-800 shrink-0">
        {TABS.map(({ id, hasError }) => (
          <button key={id} data-active-tab={tab === id} onClick={() => setTab(id)} className={`relative px-4 py-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${tab === id ? 'text-orange-400 border-b-2 border-orange-400' : 'text-slate-400 border-b-2 border-transparent hover:text-slate-200'}`}>
            {id}
            {hasError && <span className="absolute top-1.5 right-1 w-1.5 h-1.5 rounded-full bg-red-500" title="Syntax error in script" />}
          </button>
        ))}
      </div>

      <div className="flex-1 flex flex-col overflow-y-auto min-h-0">
        {tab === 'Message' && (
          <div className="flex flex-col gap-2 p-3 flex-1">
            <p className="text-xs text-slate-500">
              The request message as JSON{choice ? <> (<code className="text-orange-400">{choice.requestType}</code>)</> : null}. Variables like <code className="text-orange-400">{'{{name}}'}</code> are allowed.
              {choice && desc?.examples[choice.requestType] !== undefined && (
                <button className="ml-2 text-orange-400 hover:underline" onClick={() => update({ message: JSON.stringify(desc.examples[choice.requestType], null, 2) })}>Fill with an example</button>
              )}
            </p>
            <textarea aria-label="gRPC message" value={cfg.message} onChange={e => update({ message: e.target.value })} spellCheck={false}
              className="w-full flex-1 min-h-[200px] bg-slate-900 border border-slate-600 rounded px-3 py-2 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500 resize-none" />
          </div>
        )}

        {tab === 'Metadata' && (
          <div className="flex flex-col gap-2 p-3">
            <p className="text-xs text-slate-500">gRPC metadata (the headers of the call). Keys ending in <code className="text-orange-400">-bin</code> take base64. The authorization inherited from the collection and the collection headers are sent as metadata too.</p>
            {metadata.map((m, i) => (
              <div key={i} className="flex gap-2 items-center">
                <input type="checkbox" aria-label="Enabled" checked={!m.disabled} onChange={e => setMetadata(metadata.map((x, j) => j === i ? { ...x, disabled: !e.target.checked } : x))} />
                <input aria-label="Metadata key" value={m.key} placeholder="key" onChange={e => setMetadata(metadata.map((x, j) => j === i ? { ...x, key: e.target.value } : x))} className={inputClass} />
                <input aria-label="Metadata value" value={m.value} placeholder="value" onChange={e => setMetadata(metadata.map((x, j) => j === i ? { ...x, value: e.target.value } : x))} className={inputClass} />
                <button aria-label="Remove metadata" className="text-slate-500 hover:text-red-400 px-1" onClick={() => setMetadata(metadata.filter((_, j) => j !== i))}>×</button>
              </div>
            ))}
            <button className="self-start text-xs text-orange-400 hover:underline" onClick={() => setMetadata([...metadata, { key: '', value: '' }])}>+ Add metadata</button>
          </div>
        )}

        {tab === 'Proto' && (
          <div className="flex flex-col gap-3 p-3 flex-1">
            <div className="flex items-center gap-3 flex-wrap">
              <input ref={fileInput} type="file" accept=".proto" multiple className="hidden" data-testid="grpc-proto-file" onChange={e => void onPickFiles(e.target.files)} />
              <button className="px-3 py-1.5 text-xs rounded bg-slate-700 hover:bg-slate-600 text-slate-100" onClick={() => fileInput.current?.click()}>Import .proto file(s)…</button>
              <button className="px-3 py-1.5 text-xs rounded bg-slate-700 hover:bg-slate-600 text-slate-100 disabled:opacity-50" disabled={reflecting || !cfg.target.trim()} onClick={() => void onReflect()}>{reflecting ? 'Asking the server…' : 'Reflection (ask the server)'}</button>
              <span className="text-xs text-slate-500">Pick the main file together with the files it imports, or ask the server for its schema (reflection, uses the target, security and metadata of this request). The text is stored in the request: no file is read again when it runs.</span>
            </div>
            {cfg.proto.name && <p className="text-xs text-slate-400">Main file: <code className="text-orange-400">{cfg.proto.name}</code>{cfg.proto.imports ? ` + ${Object.keys(cfg.proto.imports).length} import(s)` : ''}</p>}
            {notice && <p className="text-xs text-amber-400" role="status">{notice}</p>}
            <UntrustedCertificateNotice hosts={untrusted} />
            {descError && untrusted.length === 0 && <p className="text-xs text-red-400" role="alert">{descError}</p>}
            {cfg.proto.descriptor && !cfg.proto.source.trim() && <p className="text-xs text-slate-400">The schema comes from server reflection and is stored in the request. Typing a .proto below replaces it.</p>}
            <textarea aria-label=".proto source" value={cfg.proto.source} onChange={e => update({ proto: { ...cfg.proto, source: e.target.value, ...(e.target.value.trim() ? { descriptor: undefined } : {}) } })} spellCheck={false}
              placeholder={'syntax = "proto3";\npackage demo;\nservice Greeter { rpc SayHello (HelloRequest) returns (HelloReply); }\n…'}
              className="w-full flex-1 min-h-[220px] bg-slate-900 border border-slate-600 rounded px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-orange-500 resize-none" />
          </div>
        )}

        {tab === 'Settings' && (
          <div className="flex flex-col gap-3 p-3 max-w-xl">
            <div>
              <label className={labelClass}>Transport security</label>
              <select aria-label="Transport security" value={cfg.tls?.mode ?? 'none'} onChange={e => setTls({ mode: e.target.value as 'none' | 'tls' | 'mtls' })} className={inputClass}>
                <option value="none">None (plain text)</option>
                <option value="tls">TLS</option>
                <option value="mtls">Mutual TLS (client certificate)</option>
              </select>
              <p className="text-xs text-slate-500 mt-1">Certificate checking follows the SSL verification setting of the app. Keys are saved with the request: prefer variables such as <code className="text-orange-400">{'{{clientKey}}'}</code>.</p>
            </div>
            {tlsOn && (
              <>
                <div><label className={labelClass}>CA certificate (PEM, optional)</label>
                  <textarea aria-label="CA certificate" value={cfg.tls?.caCert ?? ''} onChange={e => setTls({ caCert: e.target.value })} spellCheck={false} rows={3} className={inputClass + ' font-mono text-xs'} /></div>
                <div><label className={labelClass}>Server name override (optional)</label>
                  <input aria-label="Server name" value={cfg.tls?.servername ?? ''} onChange={e => setTls({ servername: e.target.value })} className={inputClass} /></div>
              </>
            )}
            {mtls && (
              <>
                <div><label className={labelClass}>Client certificate (PEM; empty = the one set for this host in Settings)</label>
                  <textarea aria-label="Client certificate" value={cfg.tls?.clientCert ?? ''} onChange={e => setTls({ clientCert: e.target.value })} spellCheck={false} rows={3} className={inputClass + ' font-mono text-xs'} /></div>
                <div><label className={labelClass}>Client key (PEM)</label>
                  <textarea aria-label="Client key" value={cfg.tls?.clientKey ?? ''} onChange={e => setTls({ clientKey: e.target.value })} spellCheck={false} rows={3} className={inputClass + ' font-mono text-xs'} /></div>
                <div><label className={labelClass}>Key passphrase (optional)</label>
                  <input aria-label="Key passphrase" type="password" value={cfg.tls?.passphrase ?? ''} onChange={e => setTls({ passphrase: e.target.value })} className={inputClass} /></div>
              </>
            )}
            <div>
              <label className={labelClass}>Deadline (ms, empty = the request timeout of the app)</label>
              <input aria-label="Deadline" inputMode="numeric" value={cfg.timeoutMs ?? ''} onChange={e => update({ timeoutMs: e.target.value })} className={inputClass} />
            </div>
          </div>
        )}

        {tab === 'Pre-request' && (
          <ScriptTab key={activeTabId + '-grpc-pre'} label={<>JavaScript runs before the request. Use <code className="text-orange-400">apx.environment.set("key", "value")</code></>}
            value={preRequestScript} onChange={props.onPreRequestChange} onSyntaxCheck={props.onPreRequestSyntaxCheck}
            placeholder={`// Pre-request script\napx.environment.set('timestamp', Date.now().toString());`}
            target="prerequest" requestNames={props.requestNames} requestItems={props.requestItems} fill className="p-3" />
        )}
        {tab === 'Tests' && (
          <ScriptTab key={activeTabId + '-grpc-test'} label={<>JavaScript runs after the response. The message is the JSON body: <code className="text-orange-400">apx.response.json()</code>, the gRPC code is the <code className="text-orange-400">grpc-status</code> header.</>}
            value={testScript} onChange={props.onTestChange} onSyntaxCheck={props.onTestSyntaxCheck}
            placeholder={`apx.test("OK", () => {\n  apx.expect(apx.response.code).to.equal(200);\n});`}
            target="test" requestNames={props.requestNames} requestItems={props.requestItems} fill className="p-3" />
        )}

        {tab === 'Assertions' && props.assertionsTab && <div className="flex flex-col flex-1 p-3">{props.assertionsTab}</div>}
        {tab === 'Schema' && props.schemaTab && <div className="flex flex-col flex-1 p-3">{props.schemaTab}</div>}

        {tab === 'Docs' && (
          <div className="flex flex-col gap-3 p-3 flex-1">
            <div className="flex items-center justify-between">
              <p className="text-xs text-slate-500">Add notes for this request. Supports Markdown.</p>
              <div className="flex rounded overflow-hidden border border-slate-600 text-xs">
                <button onClick={() => setDocsMode('edit')} className={`px-3 py-1 ${docsMode === 'edit' ? 'bg-slate-600 text-slate-100' : 'bg-slate-800 text-slate-400'}`}>Edit</button>
                <button onClick={() => setDocsMode('preview')} className={`px-3 py-1 ${docsMode === 'preview' ? 'bg-slate-600 text-slate-100' : 'bg-slate-800 text-slate-400'}`}>Preview</button>
              </div>
            </div>
            {docsMode === 'edit' ? (
              <textarea value={description} onChange={e => props.onDescriptionChange(e.target.value)} spellCheck={false}
                className="w-full flex-1 min-h-[160px] bg-slate-900 border border-slate-600 rounded px-3 py-2 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500 resize-none" />
            ) : (
              <div className="markdown-preview bg-slate-900 border border-slate-600 rounded px-4 py-3 min-h-[120px] text-sm text-slate-200 overflow-auto"
                dangerouslySetInnerHTML={{ __html: description ? renderMarkdown(description) : EMPTY_PREVIEW_HTML }} />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
