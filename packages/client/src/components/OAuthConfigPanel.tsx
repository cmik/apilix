import { useState } from 'react';
import { useApp } from '../store';
import type { OAuth2Config, OAuth2GrantType } from '../types';
import { OAUTH2_PRESET_PROVIDERS, PRESET_PROVIDER_LIST, GRANT_TYPE_LIST } from '../constants/oauthProviders';
import VarInput from './VarInput';
import type { VariableSuggestion } from '../utils/variableAutocomplete';

interface OAuthConfigPanelProps {
  config: Partial<OAuth2Config>;
  onChange: (config: Partial<OAuth2Config>) => void;
  onRefreshToken?: () => Promise<void>;
  onGetAuthorizationCode?: () => Promise<void>;
  isRefreshing?: boolean;
  isGettingAuthCode?: boolean;
  variableSuggestions?: VariableSuggestion[];
}

export default function OAuthConfigPanel({
  config,
  onChange,
  onRefreshToken,
  onGetAuthorizationCode,
  isRefreshing = false,
  isGettingAuthCode = false,
  variableSuggestions,
}: OAuthConfigPanelProps) {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const { state } = useApp();
  const verifies = config.sslVerification ?? state.settings.sslVerification !== false; // not set: as the app does

  const handlePresetChange = (presetValue: string | null) => {
    const newConfig: Partial<OAuth2Config> = {
      ...config,
      presetProvider: presetValue as any,
    };

    if (presetValue && OAUTH2_PRESET_PROVIDERS[presetValue]) {
      const preset = OAUTH2_PRESET_PROVIDERS[presetValue];
      newConfig.authorizationUrl = preset.authorizationUrl;
      newConfig.tokenUrl = preset.tokenUrl;
      newConfig.scopes = preset.defaultScopes;
    }

    onChange(newConfig);
  };

  const handleGrantTypeChange = (grantType: OAuth2GrantType) => {
    onChange({ ...config, grantType });
  };

  const handleClientIdChange = (clientId: string) => {
    onChange({ ...config, clientId });
  };

  const handleClientSecretChange = (clientSecret: string) => {
    onChange({ ...config, clientSecret });
  };

  const handleAuthorizationUrlChange = (authorizationUrl: string) => {
    onChange({ ...config, authorizationUrl });
  };

  const handleTokenUrlChange = (tokenUrl: string) => {
    onChange({ ...config, tokenUrl });
  };

  const handleScopesChange = (scopesStr: string) => {
    const scopes = scopesStr.split(/\s+/).filter(s => s.trim());
    onChange({ ...config, scopes });
  };

  const handleRefreshTokenChange = (refreshToken: string) => {
    onChange({ ...config, refreshToken, refreshTokenTypedAt: Date.now(), tokensAt: undefined });
  };

  const handleAccessTokenChange = (accessToken: string) => {
    onChange({ ...config, accessToken });
  };

  const handleRedirectUrlChange = (redirectUrl: string) => {
    onChange({ ...config, redirectUrl: redirectUrl || undefined });
  };

  const addAuthorizationParam = () => {
    const current = config.authorizationParams ?? [];
    onChange({ ...config, authorizationParams: [...current, { key: '', value: '', disabled: false }] });
  };

  const updateAuthorizationParam = (index: number, field: 'key' | 'value' | 'disabled', value: string | boolean) => {
    const current = config.authorizationParams ?? [];
    const updated = [...current];
    if (field === 'disabled') {
      updated[index] = { ...updated[index], disabled: value as boolean };
    } else {
      updated[index] = { ...updated[index], [field]: value };
    }
    onChange({ ...config, authorizationParams: updated });
  };

  const removeAuthorizationParam = (index: number) => {
    const current = config.authorizationParams ?? [];
    onChange({ ...config, authorizationParams: current.filter((_, i) => i !== index) });
  };

  const presetConfig =
    config.presetProvider && OAUTH2_PRESET_PROVIDERS[config.presetProvider]
      ? OAUTH2_PRESET_PROVIDERS[config.presetProvider]
      : null;

  const expiresAt = config.expiresAt;
  const now = Date.now();
  const isTokenExpired = expiresAt && expiresAt <= now;
  const isTokenExpiringSoon = expiresAt && expiresAt > now && expiresAt <= now + 5 * 60 * 1000;
  const minutesUntilExpiry = expiresAt ? Math.floor((expiresAt - now) / 60000) : 0;

  return (
    <div className="flex flex-col gap-4">
      {/* Preset Provider Selector */}
      <div className="flex flex-col gap-1.5">
        <label className="text-xs text-slate-400">Preset Provider</label>
        <select
          value={config.presetProvider ?? ''}
          onChange={e => handlePresetChange(e.target.value || null)}
          className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none focus:border-orange-500"
        >
          {PRESET_PROVIDER_LIST.map(provider => (
            <option key={provider.value ?? 'custom'} value={provider.value ?? ''}>
              {provider.label}
            </option>
          ))}
        </select>
        {presetConfig && (
          <a
            href={presetConfig.documentationUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-orange-400 hover:text-orange-300 mt-1"
          >
            View setup guide →
          </a>
        )}
      </div>

      {/* Grant Type Selector */}
      <div className="flex flex-col gap-1.5">
        <label className="text-xs text-slate-400">Grant Type</label>
        <select
          value={config.grantType ?? 'authorization_code'}
          onChange={e => handleGrantTypeChange(e.target.value as OAuth2GrantType)}
          className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none focus:border-orange-500"
        >
          {GRANT_TYPE_LIST.map(gt => (
            <option key={gt.value} value={gt.value}>
              {gt.label}
            </option>
          ))}
        </select>
      </div>

      {/* Client ID */}
      <div className="flex flex-col gap-1.5">
        <label className="text-xs text-slate-400">
          Client ID <span className="text-red-500">*</span>
        </label>
        <VarInput
          value={config.clientId ?? ''}
          onChange={handleClientIdChange}
          placeholder="{{clientId}}"
          variableSuggestions={variableSuggestions}
          className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500"
        />
      </div>

      {/* Client Secret */}
      <div className="flex flex-col gap-1.5">
        <label className="text-xs text-slate-400">
          Client Secret <span className="text-red-500">*</span>
        </label>
        <VarInput
          type="password"
          value={config.clientSecret ?? ''}
          onChange={handleClientSecretChange}
          variableSuggestions={variableSuggestions}
          placeholder="{{clientSecret}}"
          className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500"
        />
      </div>

      {/* Authorization URL (for Authorization Code) */}
      {(config.grantType === 'authorization_code' || config.grantType === 'authorization_code_plain') && (
        <div className="flex flex-col gap-1.5">
          <label className="text-xs text-slate-400">
            Authorization URL <span className="text-red-500">*</span>
          </label>
          <VarInput
            value={config.authorizationUrl ?? ''}
            onChange={handleAuthorizationUrlChange}
            placeholder="https://provider.com/oauth/authorize"
            variableSuggestions={variableSuggestions}
            className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500"
          />
        </div>
      )}

      {/* Token URL */}
      <div className="flex flex-col gap-1.5">
        <label className="text-xs text-slate-400">
          Token URL <span className="text-red-500">*</span>
        </label>
        <VarInput
          value={config.tokenUrl ?? ''}
          onChange={handleTokenUrlChange}
          placeholder="https://provider.com/oauth/token"
          variableSuggestions={variableSuggestions}
          className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500"
        />
      </div>

      {/* Scopes */}
      <div className="flex flex-col gap-1.5">
        <label className="text-xs text-slate-400">Scopes (space-separated)</label>
        <input
          type="text"
          value={(config.scopes ?? []).join(' ')}
          onChange={e => handleScopesChange(e.target.value)}
          placeholder="openid profile email"
          className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500"
        />
      </div>

      {/* Redirect URL */}
      {(() => {
        const electronPort = (window as any).electronAPI?.serverPort ?? 3001;
        const isElectron = !!(window as any).electronAPI;
        const defaultRedirectUrl = isElectron
          ? `http://localhost:${electronPort}/oauth/callback`
          : `${window.location.origin}/oauth/callback`;
        return (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs text-slate-400">Redirect URL</label>
              <button
                type="button"
                onClick={() => navigator.clipboard.writeText(config.redirectUrl || defaultRedirectUrl)}
                title="Copy redirect URL"
                className="text-slate-400 hover:text-slate-200 transition-colors"
              >
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                </svg>
              </button>
            </div>
            <VarInput
              value={config.redirectUrl ?? ''}
              onChange={handleRedirectUrlChange}
              placeholder={defaultRedirectUrl}
              variableSuggestions={variableSuggestions}
              className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500 placeholder:text-slate-500"
            />
            <p className="text-xs text-slate-500">
              Leave blank to use: <span className="font-mono">{defaultRedirectUrl}</span>
              {isElectron && ' — must be registered with your OAuth provider.'}
            </p>
          </div>
        );
      })()}

      {/* Authorization Parameters (for Authorization Code flow) */}
      {(config.grantType === 'authorization_code' || config.grantType === 'authorization_code_plain') && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <label className="text-xs text-slate-400">Additional Query Parameters</label>
            <button
              type="button"
              onClick={addAuthorizationParam}
              className="text-xs text-orange-400 hover:text-orange-300 font-medium"
            >
              + Add
            </button>
          </div>
          {(config.authorizationParams ?? []).length > 0 && (
            <div className="bg-slate-800 border border-slate-700 rounded px-3 py-2 flex flex-col gap-2">
              {(config.authorizationParams || []).map((param, index) => (
                <div key={index} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={!param.disabled}
                    onChange={e => updateAuthorizationParam(index, 'disabled', !e.target.checked)}
                    className="w-4 h-4"
                  />
                  <VarInput
                    value={param.key}
                    onChange={value => updateAuthorizationParam(index, 'key', value)}
                    placeholder="key"
                    variableSuggestions={variableSuggestions}
                    className="flex-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs font-mono text-slate-100 focus:outline-none focus:border-orange-500"
                  />
                  <VarInput
                    value={param.value}
                    onChange={value => updateAuthorizationParam(index, 'value', value)}
                    placeholder="value"
                    variableSuggestions={variableSuggestions}
                    className="flex-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs font-mono text-slate-100 focus:outline-none focus:border-orange-500"
                  />
                  <button
                    type="button"
                    onClick={() => removeAuthorizationParam(index)}
                    className="text-red-400 hover:text-red-300 text-xs font-medium"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Get Authorization Code Button (for Authorization Code flow) */}
      {(config.grantType === 'authorization_code' || config.grantType === 'authorization_code_plain') && (
        <button
          onClick={onGetAuthorizationCode}
          disabled={isGettingAuthCode || !config.clientId || !config.authorizationUrl || !config.tokenUrl}
          className="mt-3 px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:bg-slate-600 disabled:cursor-not-allowed text-white text-sm rounded font-medium transition-colors w-full"
        >
          {isGettingAuthCode ? 'Opening browser...' : 'Get Authorization Code'}
        </button>
      )}

      {/* Token Status Section */}
      {config.accessToken && (
        <div className="bg-slate-700/40 border border-slate-600 rounded px-3 py-2.5 flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <div
              className={`w-2 h-2 rounded-full ${
                isTokenExpired
                  ? 'bg-red-500'
                  : isTokenExpiringSoon
                    ? 'bg-yellow-500'
                    : 'bg-green-500'
              }`}
            />
            <span className="text-xs font-medium">
              {isTokenExpired ? 'Token Expired' : isTokenExpiringSoon ? 'Expiring Soon' : 'Token Valid'}
            </span>
          </div>

          {expiresAt && (
            <div className="text-xs text-slate-400">
              {isTokenExpired
                ? 'Token has expired. Click "Refresh Token" to obtain a new one.'
                : isTokenExpiringSoon
                  ? `Expires in ${minutesUntilExpiry} minute${minutesUntilExpiry !== 1 ? 's' : ''}`
                  : `Expires in ${minutesUntilExpiry} minute${minutesUntilExpiry !== 1 ? 's' : ''}`}
            </div>
          )}

          <button
            onClick={onRefreshToken}
            disabled={isRefreshing}
            className="mt-2 px-3 py-1.5 bg-orange-600 hover:bg-orange-500 disabled:bg-slate-600 disabled:cursor-not-allowed text-white text-xs rounded font-medium transition-colors"
          >
            {isRefreshing ? 'Refreshing...' : 'Refresh Token Now'}
          </button>
        </div>
      )}

      {/* Advanced Settings */}
      <button
        onClick={() => setShowAdvanced(!showAdvanced)}
        className="text-xs text-orange-400 hover:text-orange-300 mt-2 self-start"
      >
        {showAdvanced ? '▼ Hide Advanced' : '▶ Show Advanced'}
      </button>

      {showAdvanced && (
        <div className="border-t border-slate-600 pt-3 mt-2 flex flex-col gap-3">
          {/* Refresh Token */}
          {config.grantType === 'refresh_token' && (
            <div className="flex flex-col gap-1.5">
              <label className="text-xs text-slate-400">
                Refresh Token <span className="text-red-500">*</span>
              </label>
              <VarInput
                type="password"
                value={config.refreshToken ?? ''}
                onChange={handleRefreshTokenChange}
                variableSuggestions={variableSuggestions}
                placeholder="{{refreshToken}}"
                className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-100 focus:outline-none focus:border-orange-500"
              />
            </div>
          )}

          {/* SSL Verification */}
          <div className="flex items-center justify-between gap-4">
            <span id="ssl-verification-label" className="text-sm text-slate-300">SSL certificate verification</span>
            <button
              type="button"
              role="switch"
              aria-checked={verifies}
              aria-labelledby="ssl-verification-label"
              onClick={() => onChange({ ...config, sslVerification: !verifies === (state.settings.sslVerification !== false) ? undefined : !verifies })} // same as the app: follow it
              className={`relative inline-flex w-9 h-5 items-center rounded-full transition-colors ${
                verifies ? 'bg-orange-500' : 'bg-slate-700'
              }`}
            >
              <span
                className={`inline-block w-3.5 h-3.5 bg-white rounded-full shadow transition-transform ${
                  verifies ? 'translate-x-4' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {/* Access Token (read-only in most cases) */}
          <div className="flex flex-col gap-1.5">
            <label className="text-xs text-slate-400">Current Access Token (read-only)</label>
            <div className="w-full bg-slate-800 border border-slate-600 rounded px-3 py-1.5 text-sm font-mono text-slate-400 truncate">
              {config.accessToken
                ? `${config.accessToken.substring(0, 10)}...${config.accessToken.substring(config.accessToken.length - 10)}`
                : '(none)'}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
