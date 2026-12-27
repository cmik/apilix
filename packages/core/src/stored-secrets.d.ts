export interface SecretSlot { name: string; value: string; set: (value: string) => void }
export function looksEncrypted(value: unknown): boolean;
export function holdsCredentials(address: unknown): boolean;
export function databaseSlots(databases: unknown, only?: (value: string) => boolean): SecretSlot[];
export function syncConfigSlots(config: unknown): SecretSlot[];
export function workspaceSlots(data: unknown): SecretSlot[];
export function unreadableDatabase(config: unknown): string | null;
export function syncEntrySlots(entry: unknown): SecretSlot[];
