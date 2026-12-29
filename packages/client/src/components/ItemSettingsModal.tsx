import { useState, useRef, useCallback, useEffect } from 'react';
import { mergeDomains } from '../utils/domains';
import { renderMarkdown, EMPTY_PREVIEW_HTML } from '../utils/markdown';
import type { CollectionAuth, CollectionEvent, CollectionVariable, OAuth2Config } from '../types';
import ScriptSnippetsLibrary from './ScriptSnippetsLibrary';
import ScriptEditor from './ScriptEditor';
import OAuthConfigPanel from './OAuthConfigPanel';
import { useToast } from './Toast';
import { API_BASE } from '../api';
import { apiFetch } from '../utils/serverAuth';
import { openAuthorizationWindow, openAuthorizationWindowPlain } from '../utils/oauth';
import { announceRenewal, registerOAuthHolder } from '../utils/oauthRenewals';
import { isTemplate, laterThan, renewConfig } from '../utils/oauthTokens';
import { resolveVariables } from '../utils/variableResolver';
import { useApp } from '../store';
import VarInput from './VarInput';
import type { VariableSuggestion } from '../utils/variableAutocomplete';
import { IconFolder, IconCollection, IconClose, IconDelete, IconPlus } from './Icons';
import { normalizeVariableName, storageKeyError } from '../utils/variableUtils';

type AuthType = CollectionAuth['type'];
const SUPPORTED_AUTH: AuthType[] = ['inherit', 'noauth', 'bearer', 'basic', 'apikey', 'oauth2'];

interface Props {
  kind: 'collection' | 'folder';
  name: string;
  auth?: CollectionAuth;
  event?: CollectionEvent[];
  description?: string;
  variables?: CollectionVariable[];
  requestNames?: string[];
  requestItems?: Array<{ id: string; name: string }>;
  onSave: (auth: CollectionAuth | undefined, event: CollectionEvent[], description: string, variables: CollectionVariable[]) => void;
  onClose: () => void;
  variableSuggestions?: VariableSuggestion[];
  /** Given for a collection: enables the secret-variables option. */
  collectionId?: string;
}

function getScript(events: CollectionEvent[] | undefined, listen: 'prerequest' | 'test'): string {
  const ev = (events || []).find(e => e.listen === listen);
  if (!ev) return '';
  const exec = ev.script.exec;
  return Array.isArray(exec) ? exec.join('\n') : (exec as string);
}

function patchEvents(
  events: CollectionEvent[] | undefined,
  listen: 'prerequest' | 'test',
  code: string,
): CollectionEvent[] {
  const others = (events || []).filter(e => e.listen !== listen);
  if (!code.trim()) return others;
  return [...others, { listen, script: { type: 'text/javascript', exec: code.split('\n') } }];
}

export default function ItemSettingsModal({ kind, name, auth, event, description: initialDescription, variables: initialVariables, requestNames, requestItems, onSave, onClose, variableSuggestions, collectionId }: Props) {
  const { state: appState, getEnvironmentVars, dispatch } = useApp();
  const secretsAllowed = !!collectionId && (appState.settings.scriptSecretsAllowed ?? []).includes(collectionId);
  const protectionOff = appState.settings.protectScriptSecrets === false;
  const [domainsText, setDomainsText] = useState(() => (collectionId ? (appState.settings.allowedDomains?.[collectionId] ?? []).join('\n') : ''));
  /** Saved when the field is left: what is not a domain is dropped. */
  function saveDomains() {
    const list = mergeDomains([], domainsText.split(/[\n,]/));
    setDomainsText(list.join('\n'));
    dispatch({ type: 'UPDATE_SETTINGS', payload: { allowedDomains: { ...appState.settings.allowedDomains, [collectionId!]: list } } });
  }
  function allowSecrets(allow: boolean) {
    const others = (appState.settings.scriptSecretsAllowed ?? []).filter(id => id !== collectionId);
    dispatch({ type: 'UPDATE_SETTINGS', payload: { scriptSecretsAllowed: allow ? [...others, collectionId!] : others } });
  }
  const toast = useToast();
  const initialAuthType: AuthType = SUPPORTED_AUTH.includes(auth?.type ?? 'noauth')
    ? (auth?.type ?? (kind === 'folder' ? 'inherit' : 'noauth'))
    : (kind === 'folder' ? 'inherit' : 'noauth');

  const [activeTab, setActiveTab] = useState<'auth' | 'variables' | 'domains' | 'prerequest' | 'tests' | 'docs'>('auth');
  const [authType, setAuthType] = useState<AuthType>(initialAuthType);
  const [authBearer, setAuthBearer] = useState((auth?.bearer ?? []).find(b => b.key === 'token')?.value ?? '');
  const [authBasicUser, setAuthBasicUser] = useState((auth?.basic ?? []).find(b => b.key === 'username')?.value ?? '');
  const [authBasicPass, setAuthBasicPass] = useState((auth?.basic ?? []).find(b => b.key === 'password')?.value ?? '');
  const [authApiKeyName, setAuthApiKeyName] = useState((auth?.apikey ?? []).find(b => b.key === 'key')?.value ?? 'X-API-Key');
  const [authApiKeyValue, setAuthApiKeyValue] = useState((auth?.apikey ?? []).find(b => b.key === 'value')?.value ?? '');
  const [authApiKeyIn, setAuthApiKeyIn] = useState(((auth?.apikey ?? []).find(b => b.key === 'in')?.value ?? 'header') === 'query' ? 'query' : 'header');
  const [authOAuth2Config, setAuthOAuth2Config] = useState<OAuth2Config>(auth?.oauth2 ?? {
    grantType: 'authorization_code',
    clientId: '',
    clientSecret: '',
    tokenUrl: '',
  });
  // A token renewed while the window is open: saving must not bring the used one back.
  useEffect(() => registerOAuthHolder({
    configs: () => [],
    apply: (renewals) => setAuthOAuth2Config(prev => renewConfig(prev, renewals)),
  }), []);
  const [isRefreshingToken, setIsRefreshingToken] = useState(false);
  const [isGettingAuthCode, setIsGettingAuthCode] = useState(false);
  const [preScript, setPreScript] = useState(getScript(event, 'prerequest'));
  const [testScript, setTestScript] = useState(getScript(event, 'test'));
  const [description, setDescription] = useState(initialDescription ?? '');
  const [docsMode, setDocsMode] = useState<'edit' | 'preview'>('edit');
  const [vars, setVars] = useState<CollectionVariable[]>(initialVariables ?? []);

  const preScriptRef = useRef<HTMLTextAreaElement>(null);
  const testScriptRef = useRef<HTMLTextAreaElement>(null);

  const insertScriptAtCursor = useCallback((
    ref: React.RefObject<HTMLTextAreaElement>,
    value: string,
    setValue: React.Dispatch<React.SetStateAction<string>>,
    code: string,
  ) => {
    const el = ref.current;
    if (!el) {
      setValue(prev => prev ? prev + '\n\n' + code : code);
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const separator = (value.length > 0 && !value.endsWith('\n')) ? '\n\n' : (value.length > 0 ? '\n' : '');
    const before = value.slice(0, start);
    const after = value.slice(end);
    const shouldInsertSeparator = start === end && start === value.length;
    const newValue = before + (shouldInsertSeparator ? separator : '') + code + after;
    setValue(newValue);
    // Restore focus and move cursor after inserted snippet
    requestAnimationFrame(() => {
      const insertPos = start + (shouldInsertSeparator ? separator.length : 0) + code.length;
      el.focus();
      el.setSelectionRange(insertPos, insertPos);
    });
  }, []);

  const handlePreInsert = useCallback((code: string) => {
    insertScriptAtCursor(preScriptRef, preScript, setPreScript, code);
  }, [insertScriptAtCursor, preScript]);

  const handleTestInsert = useCallback((code: string) => {
    insertScriptAtCursor(testScriptRef, testScript, setTestScript, code);
  }, [insertScriptAtCursor, testScript]);

  function buildAuth(): CollectionAuth | undefined {
    if (authType === 'inherit') return undefined;
    if (authType === 'noauth') return { type: 'noauth' };
    if (authType === 'bearer') return { type: 'bearer', bearer: [{ key: 'token', value: authBearer, type: 'string' }] };
    if (authType === 'basic') return {
      type: 'basic',
      basic: [
        { key: 'username', value: authBasicUser, type: 'string' },
        { key: 'password', value: authBasicPass, type: 'string' },
      ],
    };
    if (authType === 'apikey') return {
      type: 'apikey',
      apikey: [
        { key: 'key', value: authApiKeyName, type: 'string' },
        { key: 'value', value: authApiKeyValue, type: 'string' },
        { key: 'in', value: authApiKeyIn, type: 'string' },
      ],
    };
    if (authType === 'oauth2') return {
      type: 'oauth2',
      oauth2: authOAuth2Config,
    };
    return { type: authType };
  }

  async function handleGetAuthorizationCode() {
    const config = authOAuth2Config;
    if (!config.authorizationUrl || !config.clientId || !config.tokenUrl) {
      toast.error('Missing required fields: Authorization URL, Client ID, or Token URL');
      return;
    }
    setIsGettingAuthCode(true);
    try {
      // Resolve variables against active environment + globals (env takes precedence).
      const authVars = { ...appState.globalVariables, ...getEnvironmentVars() };
      const resolvedAuthUrl = resolveVariables(config.authorizationUrl, authVars);
      const resolvedClientId = resolveVariables(config.clientId, authVars);
      const _electronPort = (window as any).electronAPI?.serverPort ?? 3001;
      const _isElectron = !!(window as any).electronAPI;
      const _defaultRedirectUrl = _isElectron
        ? `http://localhost:${_electronPort}/oauth/callback`
        : `${window.location.origin}/oauth/callback`;
      const resolvedRedirectUrl = resolveVariables(config.redirectUrl || _defaultRedirectUrl, authVars);
      const resolvedScopes = (config.scopes ?? []).map(s => resolveVariables(s, authVars));
      const resolvedAuthParams = (config.authorizationParams ?? []).map(p => ({
        key: resolveVariables(p.key, authVars),
        value: resolveVariables(p.value, authVars),
        disabled: p.disabled,
      }));

      const result = await (config.grantType === 'authorization_code_plain'
        ? openAuthorizationWindowPlain(
            resolvedAuthUrl,
            resolvedClientId,
            resolvedRedirectUrl,
            resolvedScopes,
            resolvedAuthParams
          )
        : openAuthorizationWindow(
            resolvedAuthUrl,
            resolvedClientId,
            resolvedRedirectUrl,
            resolvedScopes,
            resolvedAuthParams
          ));
      if (!result) {
        toast.error('Authorization was cancelled or the popup was blocked.');
        return;
      }
      const response = await apiFetch(`${API_BASE}/oauth/exchange-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          oauth2Config: { ...config, redirectUrl: resolvedRedirectUrl },
          authorizationCode: result.code,
          codeVerifier: result.codeVerifier,
          environment: { ...appState.globalVariables, ...getEnvironmentVars() },
        }),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to exchange authorization code');
      }
      const { accessToken, refreshToken, expiresAt } = await response.json();
      setAuthOAuth2Config(prev => ({
        ...prev,
        accessToken,
        ...(refreshToken && { refreshToken }),
        expiresAt,
        tokensAt: laterThan(prev),
        codeVerifier: undefined,
      }));
      toast.success('Authorization successful! Token has been obtained.');
    } catch (err) {
      toast.error(`Failed to get authorization code: ${(err as Error).message}`);
    } finally {
      setIsGettingAuthCode(false);
    }
  }

  async function handleRefreshOAuthToken() {
    const config = authOAuth2Config;
    if (!config.tokenUrl || !config.clientId) {
      toast.error('Missing required fields: Token URL or Client ID');
      return;
    }
    setIsRefreshingToken(true);
    try {
      const response = await apiFetch(`${API_BASE}/oauth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oauth2Config: config, environment: { ...appState.globalVariables, ...getEnvironmentVars() } }),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to refresh token');
      }
      const { accessToken, refreshToken, expiresAt } = await response.json();
      if (config.grantType !== 'client_credentials') announceRenewal(config, { accessToken, refreshToken, expiresAt, tokensAt: Date.now() }); // that grant does not use it
      setAuthOAuth2Config(prev => ({
        ...prev,
        accessToken,
        ...(refreshToken && !isTemplate(prev.refreshToken) && { refreshToken }), // a variable keeps its place
        expiresAt,
        tokensAt: laterThan(prev),
      }));
      toast.success('Token refreshed successfully!');
    } catch (err) {
      toast.error(`Failed to refresh token: ${(err as Error).message}`);
    } finally {
      setIsRefreshingToken(false);
    }
  }

  function handleSave() {
    let events = event ? [...event] : [];
    events = patchEvents(events, 'prerequest', preScript);
    events = patchEvents(events, 'test', testScript);
    const normalizedVars = vars
      .filter(v => v.key.trim())
      .map(v => ({ ...v, key: normalizeVariableName(v.key) }));
    onSave(buildAuth(), events, description, normalizedVars);
    onClose();
  }

  const hasVarErrors = vars.some(v => storageKeyError(v.key) !== null);

  const TABS = [
    { key: 'auth' as const, label: 'Authorization' },
    ...(kind === 'collection' ? [{ key: 'variables' as const, label: 'Variables' }] : []),
    ...(collectionId ? [{ key: 'domains' as const, label: 'Domains' }] : []),
    { key: 'prerequest' as const, label: 'Pre-request Script' },
    { key: 'tests' as const, label: 'Tests' },
    { key: 'docs' as const, label: 'Documentation' },
  ];

  return (
    <div
      className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="bg-slate-900 border border-slate-700 rounded-lg shadow-2xl w-[640px] max-h-[80vh] flex flex-col">

        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-700 shrink-0">
          <div>
            <p className="text-xs text-slate-500 uppercase tracking-wider font-medium flex items-center gap-2">
              {kind === 'collection' ? (
                <>
                  <IconCollection className="w-3.5 h-3.5" />
                  Collection
                </>
              ) : (
                <>
                  <IconFolder className="w-3.5 h-3.5" />
                  Folder
                </>
              )}
              · Settings
            </p>
            <h2 className="text-slate-100 font-semibold text-base mt-0.5 truncate">{name}</h2>
          </div>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-300 ml-4 p-1">
            <IconClose className="w-5 h-5" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-slate-700 px-4 shrink-0">
          {TABS.map(t => (
            <button
              key={t.key}
              onClick={() => setActiveTab(t.key)}
              className={`py-2.5 px-3 text-xs font-medium border-b-2 -mb-px transition-colors ${
                activeTab === t.key
                  ? 'border-orange-400 text-orange-400'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5 min-h-0">

          {collectionId && activeTab === 'domains' && (
            <div className="flex flex-col gap-2">
              <label htmlFor="allowed-domains" className="text-xs text-slate-300">Domains this collection may call, one per line</label>
              <textarea
                id="allowed-domains"
                value={domainsText}
                onChange={e => setDomainsText(e.target.value)}
                onBlur={saveDomains}
                disabled={appState.settings.checkDomains === false}
                rows={8}
                placeholder={'api.example.com\n*.example.org\nlocalhost:3000'}
                className="w-full bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-xs font-mono text-slate-100 focus:outline-none focus:border-orange-500"
              />
              <p className="text-[11px] text-slate-500">{appState.settings.checkDomains === false
                ? 'The check is turned off for every collection (Settings > Requests).'
                : 'A host allows every port; "*.example.org" allows its subdomains. Saved as soon as you leave the field.'}</p>
            </div>
          )}

          {collectionId && (activeTab === 'prerequest' || activeTab === 'tests') && (
            <div className="mb-3 rounded border border-slate-700 bg-slate-800/60 px-3 py-2">
              <label className="flex items-center gap-2 text-xs text-slate-200">
                <input type="checkbox" checked={protectionOff || secretsAllowed} disabled={protectionOff} onChange={e => allowSecrets(e.target.checked)} />
                Scripts of this collection may read secret variables
              </label>
              <p className="mt-1 text-[11px] text-slate-500">{protectionOff
                ? 'The protection is turned off for every collection (Settings > Requests).'
                : 'Applies at once, to every script of the collection. Allow it only for scripts you have read, for example to sign requests.'}</p>
            </div>
          )}

          {/* ── Auth ── */}
          {activeTab === 'auth' && (
            <div className="flex flex-col gap-4">
              <p className="text-xs text-slate-400">
                Auth configured here is inherited by all requests in this {kind} that have no explicit auth set.
              </p>
              <div>
                <label className="text-xs text-slate-400 block mb-1">Type</label>
                <select
                  value={authType}
                  onChange={e => setAuthType(e.target.value as AuthType)}
                  className="w-48 bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-sm text-slate-100 focus:outline-none focus:border-orange-500"
                >
                  {kind === 'folder' && <option value="inherit">Inherit auth from parent</option>}
                  <option value="noauth">No Auth</option>
                  <option value="bearer">Bearer Token</option>
                  <option value="basic">Basic Auth</option>
                  <option value="apikey">API Key</option>
                  <option value="oauth2">OAuth 2.0</option>
                </select>
              </div>
              {authType === 'bearer' && (
                <div>
                  <label className="text-xs text-slate-400 block mb-1">Token</label>
                  <VarInput
                    value={authBearer}
                    onChange={v => setAuthBearer(v)}
                    placeholder="{{token}}"
                    variableSuggestions={variableSuggestions}
                    className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500"
                  />
                </div>
              )}
              {authType === 'basic' && (
                <div className="flex flex-col gap-2">
                  <div>
                    <label className="text-xs text-slate-400 block mb-1">Username</label>
                    <VarInput value={authBasicUser} onChange={v => setAuthBasicUser(v)}
                      variableSuggestions={variableSuggestions}
                      className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500" />
                  </div>
                  <div>
                    <label className="text-xs text-slate-400 block mb-1">Password</label>
                    <VarInput type="password" value={authBasicPass} onChange={setAuthBasicPass} variableSuggestions={variableSuggestions}
                      className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500" />
                  </div>
                </div>
              )}
              {authType === 'apikey' && (
                <div className="flex flex-col gap-2">
                  <div>
                    <label className="text-xs text-slate-400 block mb-1">Add to</label>
                    <select
                      value={authApiKeyIn}
                      onChange={e => setAuthApiKeyIn(e.target.value === 'query' ? 'query' : 'header')}
                      className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none focus:border-orange-500"
                    >
                      <option value="header">Header</option>
                      <option value="query">Query Params</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-xs text-slate-400 block mb-1">Key name</label>
                    <VarInput value={authApiKeyName} onChange={v => setAuthApiKeyName(v)}
                      variableSuggestions={variableSuggestions}
                      className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500" />
                  </div>
                  <div>
                    <label className="text-xs text-slate-400 block mb-1">Value</label>
                    <VarInput value={authApiKeyValue} onChange={v => setAuthApiKeyValue(v)}
                      variableSuggestions={variableSuggestions}
                      className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500" />
                  </div>
                </div>
              )}
              {authType === 'oauth2' && (
                <OAuthConfigPanel
                  config={authOAuth2Config}
                  onChange={config => setAuthOAuth2Config(prev => ({ ...prev, ...config }))}
                  onRefreshToken={handleRefreshOAuthToken}
                  onGetAuthorizationCode={handleGetAuthorizationCode}
                  isRefreshing={isRefreshingToken}
                  isGettingAuthCode={isGettingAuthCode}
                  variableSuggestions={variableSuggestions}
                />
              )}
            </div>
          )}

          {/* ── Variables ── */}
          {activeTab === 'variables' && (
            <div className="flex flex-col gap-3">
              <p className="text-xs text-slate-400">
                Collection variables are available to all requests in this collection via <code className="text-orange-400 font-mono">{'{{key}}'}</code> syntax.
                They can also be read and set in scripts via <code className="text-orange-400 font-mono">apx.collection.get/set(key)</code>.
              </p>
              <div className="flex flex-col gap-1">
                {vars.map((v, i) => {
                  const keyErr = storageKeyError(v.key);
                  return (
                    <div key={i} className={`flex flex-col gap-0.5 ${v.disabled ? 'opacity-40' : ''}`}>
                      <div className="flex gap-1 items-center">
                        <input
                          type="checkbox"
                          checked={!v.disabled}
                          onChange={() => setVars(prev => prev.map((x, j) => j === i ? { ...x, disabled: !x.disabled } : x))}
                          className="shrink-0 accent-orange-500 cursor-pointer"
                          title={v.disabled ? 'Enable' : 'Disable'}
                        />
                        <input
                          value={v.key}
                          onChange={e => setVars(prev => prev.map((x, j) => j === i ? { ...x, key: e.target.value } : x))}
                          placeholder="Variable name"
                          className={`flex-1 bg-slate-700 border rounded px-2 py-1 text-sm font-mono text-slate-100 focus:outline-none ${
                            keyErr ? 'border-red-500 focus:border-red-400' : 'border-slate-600 focus:border-orange-500'
                          }`}
                        />
                        <VarInput
                          value={v.value}
                          onChange={val => setVars(prev => prev.map((x, j) => j === i ? { ...x, value: val } : x))}
                          placeholder="value"
                          variableSuggestions={variableSuggestions}
                          className="w-full bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500"
                        />
                        <button
                          onClick={() => setVars(prev => prev.filter((_, j) => j !== i))}
                          className="text-slate-600 hover:text-red-400 transition-colors px-1 shrink-0"
                          title="Remove"
                        >
                          <IconDelete className="w-4 h-4" />
                        </button>
                      </div>
                      {keyErr && (
                        <p className="text-xs text-red-400 pl-5">{keyErr}</p>
                      )}
                    </div>
                  );
                })}
                <button
                  onClick={() => setVars(prev => [...prev, { key: '', value: '' }])}
                  className="self-start mt-1 text-xs text-orange-400 hover:text-orange-300 transition-colors flex items-center gap-1.5"
                >
                  <IconPlus className="w-3.5 h-3.5" />
                  Add variable
                </button>
              </div>
            </div>
          )}

          {/* ── Pre-request Script ── */}
          {activeTab === 'prerequest' && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-slate-400">Runs before every request in this {kind}.</p>
                <ScriptSnippetsLibrary target="prerequest" onInsert={handlePreInsert} />
              </div>
              <ScriptEditor
                textareaRef={preScriptRef}
                value={preScript}
                onChange={setPreScript}
                onSave={handleSave}
                rows={16}
                placeholder={"// apx.environment.set('token', 'value');"}
                requestNames={requestNames}
                requestItems={requestItems}
              />
            </div>
          )}

          {/* ── Tests ── */}
          {activeTab === 'tests' && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-slate-400">Runs after every request in this {kind}.</p>
                <ScriptSnippetsLibrary target="test" onInsert={handleTestInsert} />
              </div>
              <ScriptEditor
                textareaRef={testScriptRef}
                value={testScript}
                onChange={setTestScript}
                onSave={handleSave}
                rows={16}
                placeholder={"// apx.test('Status 200', () => apx.expect(apx.response.code).to.equal(200));"}
                requestNames={requestNames}
                requestItems={requestItems}
              />
            </div>
          )}

          {/* ── Documentation ── */}
          {activeTab === 'docs' && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <p className="text-xs text-slate-400">Add notes or documentation for this {kind}. Supports Markdown.</p>
                <div className="flex rounded overflow-hidden border border-slate-600 text-xs">
                  <button
                    onClick={() => setDocsMode('edit')}
                    className={`px-3 py-1 transition-colors ${docsMode === 'edit' ? 'bg-slate-600 text-slate-100' : 'bg-slate-700 text-slate-400 hover:text-slate-200'}`}
                  >Edit</button>
                  <button
                    onClick={() => setDocsMode('preview')}
                    className={`px-3 py-1 transition-colors ${docsMode === 'preview' ? 'bg-slate-600 text-slate-100' : 'bg-slate-700 text-slate-400 hover:text-slate-200'}`}
                  >Preview</button>
                </div>
              </div>
              {docsMode === 'edit' ? (
                <textarea
                  value={description}
                  onChange={e => setDescription(e.target.value)}
                  rows={14}
                  spellCheck={false}
                  className="w-full bg-slate-800 border border-slate-600 rounded px-3 py-2 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500 resize-y"
                  placeholder={'# My Collection\n\nDescribe what this collection contains and how to use it.'}
                />
              ) : (
                <div
                  className="markdown-preview bg-slate-800 border border-slate-600 rounded px-4 py-3 min-h-[200px] text-sm text-slate-200 overflow-auto"
                  dangerouslySetInnerHTML={{ __html: description ? renderMarkdown(description) : EMPTY_PREVIEW_HTML }}
                />
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex justify-end gap-2 px-5 py-3 border-t border-slate-700 shrink-0">
          <button onClick={onClose} className="px-4 py-1.5 text-sm text-slate-400 hover:text-slate-200 transition-colors rounded">
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={hasVarErrors}
            className="px-4 py-1.5 bg-orange-600 hover:bg-orange-500 text-white text-sm rounded font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
