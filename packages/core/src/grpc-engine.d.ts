export class GrpcError extends Error {}

export interface GrpcBundle { root: unknown; definition: Record<string, unknown> }
export interface GrpcMethodInfo { name: string; requestType: string; responseType: string; clientStreaming: boolean; serverStreaming: boolean }
export interface GrpcServiceInfo { name: string; methods: GrpcMethodInfo[] }

export interface GrpcCallOptions {
  target: string;
  tls?: { mode?: 'none' | 'tls' | 'mtls'; ca?: string; cert?: string; key?: string; servername?: string; rejectUnauthorized?: boolean };
  proto: { source?: string; imports?: Record<string, string>; descriptor?: string };
  service: string;
  method: string;
  message?: Record<string, unknown>;
  metadata?: Array<{ key: string; value?: string; disabled?: boolean }> | Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface GrpcCallResult {
  grpcCode: number;
  grpcStatus: string;
  grpcMessage: string;
  headers: Record<string, string>;
  trailers: Record<string, string>;
  messages: unknown[];
  stream: boolean;
  truncated: boolean;
  connected: boolean;
  warnings: string[];
}

export const STATUS_NAMES: string[];
export const MAX_PROTO_CHARS: number;
export const MAX_STREAM_MESSAGES: number;
export const DEFAULT_TIMEOUT_MS: number;
export function statusName(code: number): string;
export function httpStatusFor(code: number): number;
export function describeBundle(bundle: GrpcBundle): { services: GrpcServiceInfo[]; examples: Record<string, unknown> };
export function loadDescriptor(base64: string): GrpcBundle;
export function loadProtoConfig(proto: GrpcCallOptions['proto']): GrpcBundle;
export function loadProto(source: string, imports?: Record<string, string>): GrpcBundle;
export function listServices(bundle: GrpcBundle): GrpcServiceInfo[];
export function exampleMessage(bundle: GrpcBundle, typeName: string): unknown;
export function unknownFields(bundle: GrpcBundle, typeName: string, obj: unknown): string[];
export function parseTarget(text: string): { host: string; port: number | null; secure: boolean | null };
export function callGrpc(options: GrpcCallOptions): Promise<GrpcCallResult>;
