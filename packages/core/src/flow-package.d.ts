import type { ApilixFlow, AppCollection, AppEnvironment, CollectionItem, CollectionRequest, DatabaseConnection, ResponseSchema } from '../types';

export const FLOW_FILE_VERSION: number;

/** What a file without the requests says of a collection it uses. */
export interface FlowPackageLink { _id: string; name: string; requests: Array<{ id: string; name: string; method: string }> }

export interface FlowPackage {
  /** The one that was exported; `flows` has it first, then those it runs. */
  flow: ApilixFlow;
  flows: ApilixFlow[];
  collections: AppCollection[];
  links: FlowPackageLink[];
  environments: Array<{ _id: string; name: string }>;
  databases: Array<{ _id: string; name: string; type: string }>;
  responseSchemas: unknown[];
  /** How many values were masked by the export. */
  masked: number;
}

export function buildFlowPackage(
  flow: ApilixFlow,
  workspace: { flows?: readonly ApilixFlow[]; collections?: readonly AppCollection[]; environments?: readonly AppEnvironment[]; databases?: readonly DatabaseConnection[] },
  options?: { includeRequests?: boolean; includeCredentials?: boolean; secretValues?: Iterable<string>; schemasOf?: (collections: AppCollection[], scripts: string[]) => ResponseSchema[] },
): { file: Record<string, unknown>; warnings: string[]; masked: number; requests: number };
export function isFlowPackage(v: unknown): boolean;
/** @throws {Error} with a message for the user */
export function readFlowPackage(raw: unknown): FlowPackage;
export function requestsOf(collection: Pick<AppCollection, 'item'>): Array<{ id?: string; name: string; item: CollectionItem; codes: string[]; approved: string[]; tests: string[] }>;
/** The database connections a request uses, by id. */
export function connectionsOf(request: CollectionRequest | undefined): string[];
