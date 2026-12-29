import type { AppCollection, AppState, WorkspaceData } from '../types';

/**
 * Every persisted part of the open workspace, taken from the store. The result type lists all the fields
 * of WorkspaceData, so a field added there and forgotten here fails to compile: a file written without
 * a field loses that field on disk (schemas, database connections...).
 */
export function workspaceDataFromState(
  state: Pick<AppState, 'environments' | 'activeEnvironmentId' | 'databases' | 'activeDatabaseId' | 'collectionVariables'
    | 'globalVariables' | 'globalVariableMeta' | 'cookieJar' | 'mockCollections' | 'mockRoutes' | 'mockPort' | 'responseSchemas' | 'flows'>,
  collections: AppCollection[],
): Required<WorkspaceData> {
  return {
    collections,
    environments: state.environments,
    activeEnvironmentId: state.activeEnvironmentId,
    databases: state.databases,
    activeDatabaseId: state.activeDatabaseId,
    collectionVariables: state.collectionVariables,
    globalVariables: state.globalVariables,
    globalVariableMeta: state.globalVariableMeta ?? {},
    cookieJar: state.cookieJar,
    mockCollections: state.mockCollections,
    mockRoutes: state.mockRoutes,
    mockPort: state.mockPort,
    responseSchemas: state.responseSchemas,
    flows: state.flows,
  };
}

/** The same for sync: the open database is a choice of this device, it is neither pushed nor compared. */
export function workspaceDataForSync(state: Parameters<typeof workspaceDataFromState>[0], collections: AppCollection[]): WorkspaceData {
  const { activeDatabaseId: _local, ...data } = workspaceDataFromState(state, collections);
  void _local;
  return data;
}
