// ─── OAuth 2.0 Types ──────────────────────────────────────────────────────────

export type OAuth2GrantType = 'authorization_code' | 'authorization_code_plain' | 'client_credentials' | 'refresh_token';
export type OAuth2PresetProvider = 'google' | 'github' | 'azure_ad' | null;

export interface OAuth2CustomHeader {
  key: string;
  value: string;
}

export interface OAuth2Config {
  grantType: OAuth2GrantType;
  clientId: string;
  clientSecret: string; // required for confidential clients
  authorizationUrl?: string; // required for Authorization Code flow
  tokenUrl: string; // required for all flows
  scopes?: string[]; // space-separated request
  redirectUrl?: string; // defaults to /oauth/callback on the local server (desktop app) or on the page's own address
  refreshToken?: string;
  accessToken?: string; // current token, refreshed before request
  expiresAt?: number; // token expiration timestamp (ms since epoch)
  tokensAt?: number; // when the provider gave these tokens (ms since epoch): a sync keeps the last ones
  refreshTokenTypedAt?: number; // when the user wrote the refresh token by hand: such a change is theirs, not a renewal
  state?: string; // PKCE state for Authorization Code flow
  codeChallenge?: string; // PKCE code challenge, derived from verifier
  codeVerifier?: string; // PKCE code verifier (client-side only, not persisted)
  presetProvider?: OAuth2PresetProvider;
  customHeaders?: OAuth2CustomHeader[]; // for token endpoint
  authorizationParams?: Array<{ key: string; value: string; disabled?: boolean }>; // extra query params appended to authorization URL
  sslVerification?: boolean; // check the certificate of the token endpoint; absent: as the app does
}

export interface OAuth2TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number; // seconds until expiration
  token_type?: string; // typically "Bearer"
  scope?: string;
}

export interface OAuth2TokenRefreshResult {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

export interface OAuth2PresetConfig {
  displayName: string;
  authorizationUrl: string;
  tokenUrl: string;
  scopeDescription: string;
  documentationUrl: string;
  revokeUrl?: string;
  defaultScopes?: string[];
}
