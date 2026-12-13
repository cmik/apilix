/** Shapes exchanged with POST /api/ai/suggest-assertions and POST /api/ai/generate-request. */

import type { DeclarativeAssertion } from '../../types';

export type AiSuggestionKind = 'status' | 'header' | 'body' | 'schema' | 'timing' | 'capture';

/** An assertion suggestion that already passed the server-side dry-run on the captured response. */
export interface AiAssertionSuggestion {
  id: string;
  title: string;
  kind: AiSuggestionKind;
  script: string;
  confidence: 'high' | 'medium' | 'low';
  volatile?: boolean;
  /** false = screened and syntax-checked only, NOT run on the response (no isolated runner in this build). */
  executed?: boolean;
}

export interface AiSuggestAssertionsResult {
  suggestions: AiAssertionSuggestion[];
  /** false = at least one suggestion was not run (parse-only mode). */
  executed?: boolean;
  /** Why some suggestions were dropped (titles + reasons, capped). */
  discarded: Array<{ title: string; reason: string }>;
  discardedCount: number;
  truncated: boolean;
  /** Only the structure of the body was sent (`sendResponseBodies` is off). */
  shapeOnly: boolean;
}

/** A suggestion in the declarative format: an assertion the form editor understands, not a script. Already checked on the response. */
export interface AiDeclarativeSuggestion {
  id: string;
  title: string;
  kind: Exclude<AiSuggestionKind, 'capture'>;
  assertion: DeclarativeAssertion;
  confidence: 'high' | 'medium' | 'low';
  volatile?: boolean;
  executed?: boolean;
}

export interface AiSuggestDeclarativeResult {
  format: 'declarative';
  suggestions: AiDeclarativeSuggestion[];
  executed?: boolean;
  discarded: Array<{ title: string; reason: string }>;
  discardedCount: number;
  truncated: boolean;
  shapeOnly: boolean;
}

export type RequestDraftBodyMode = 'none' | 'raw' | 'formdata' | 'urlencoded';

export interface RequestDraftPair { key: string; value?: string }

export interface RequestDraftBody {
  mode: RequestDraftBodyMode;
  raw?: string;
  language?: 'json' | 'text' | 'xml' | 'html' | 'javascript';
  formdata?: RequestDraftPair[];
  urlencoded?: RequestDraftPair[];
}

export interface RequestDraftAuth {
  type: 'noauth' | 'inherit' | 'bearer' | 'basic' | 'apikey';
  token?: string;
  username?: string;
  password?: string;
  key?: string;
  value?: string;
  in?: 'header' | 'query';
}

/** What the model proposes for one HTTP request. Never applied without an explicit user action. */
export interface RequestDraft {
  name: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
  url: string;
  headers?: RequestDraftPair[];
  query?: RequestDraftPair[];
  body?: RequestDraftBody;
  auth?: RequestDraftAuth;
  tests?: string;
  preRequest?: string;
  variablesToCapture?: Array<{ name: string; path: string }>;
}

export interface AiGenerateRequestResult {
  draft: RequestDraft;
  /** `validated: false` = the scripts could not be validated in the sandbox (after one retry). */
  validation: {
    validated: boolean;
    /** false = the scripts were only screened and syntax-checked, never run (parse-only mode). */
    executed?: boolean;
    errors: Array<{ field: 'tests' | 'preRequest'; reason: string }>;
    /** Scripts the security screen refused: already removed from the draft, never offered. */
    removed?: Array<{ field: 'tests' | 'preRequest'; reason: string }>;
  };
  warnings: string[];
  retried: boolean;
}

/** Answer of POST /api/ai/explain-failure. Text for display only: never applied, never executed. */
export interface AiExplainFailureResult {
  summary: string;
  likelyCauses: Array<{ cause: string; confidence: 'low' | 'medium' | 'high' }>;
  suggestedFixes: Array<{ description: string; kind: 'assertion' | 'request' | 'environment' | 'other'; snippet?: string }>;
  truncated: boolean;
  /** Only the structure of the body was sent (`sendResponseBodies` is off). */
  shapeOnly: boolean;
}

export type AiScriptMode = 'generate' | 'explain' | 'fix' | 'convert';
export type AiScriptKind = 'test' | 'prerequest';

/** Answer of POST /api/ai/script-assist. A proposed script is never run by the client and never applied without a click. */
export interface AiScriptAssistResult {
  mode: AiScriptMode;
  explanation: string;
  /** Absent for `explain`, and when the security screen refused what the model wrote. */
  script?: string;
  /** true = converted by the built-in rules only (no model call). */
  deterministic: boolean;
  usedModel: boolean;
  converted?: { renamed: number; legacy: number; remaining: Array<{ path: string; line: number; reason: string }> };
  validation?: {
    /** true = screened, then run in the isolated dry-run without a structural error. */
    validated: boolean;
    /** false = screened and syntax-checked only (no isolated runner in this build). */
    executed: boolean;
    errors: Array<{ reason: string }>;
    /** Set when the security screen refused the script (require, eval, process...). */
    refused?: string;
    flags: string[];
  };
  warnings: string[];
  retried: boolean;
  /** Shape-only mode: the model only saw a copy of the script with its literal values replaced by placeholders. */
  maskedInput?: boolean;
}

/** Answer of POST /api/ai/generate-data. Structured rows only: the CSV is built locally from them. */
export interface AiGenerateDataResult {
  rows: Array<{ case: string; category: 'valid' | 'boundary' | 'invalid' | 'unicode' | 'injection-lite'; expected_status: number; values: Record<string, string> }>;
  columns: string[];
  requested: number;
  returned: number;
  /** Rows the model wrote that were not usable (unknown category, no known column, duplicate, over the cap). */
  dropped: number;
  /** Rows discarded because their payload was outside input validation. */
  blocked: number;
  warnings: string[];
  /** Only names, types and numeric/length limits were sent. */
  shapeOnly: boolean;
}

/** One endpoint extracted from documentation by POST /api/ai/import-docs (a request draft without scripts). */
export interface AiImportEndpoint extends Omit<RequestDraft, 'tests' | 'preRequest' | 'variablesToCapture'> {
  folder?: string;
  description?: string;
}

export interface AiImportDocsResult {
  endpoints: AiImportEndpoint[];
  /** Entries of the answer that were not usable. */
  dropped: number;
  /** Endpoints removed because they were already known or repeated. */
  duplicates: number;
  /** The keys ("GET /v1/users/:id") of the first duplicates, to tell the user what was skipped. */
  duplicateKeys?: string[];
  warnings: string[];
}
