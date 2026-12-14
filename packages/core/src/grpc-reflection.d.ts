import type { GrpcServiceInfo } from './grpc-engine';

export interface GrpcReflectOptions {
  target: string;
  tls?: { mode?: 'none' | 'tls' | 'mtls'; ca?: string; cert?: string; key?: string; passphrase?: string; servername?: string; rejectUnauthorized?: boolean };
  metadata?: Array<{ key: string; value?: string; disabled?: boolean }> | Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** ask for this service only */
  service?: string;
}
export interface GrpcReflectResult { descriptor: string; services: string[] }
export const MAX_SERVICES: number;
export function reflect(options: GrpcReflectOptions): Promise<GrpcReflectResult>;
export function describeDescriptor(descriptor: string): { services: GrpcServiceInfo[]; examples: Record<string, unknown> };
