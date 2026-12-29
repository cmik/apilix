/** Request types that run on the Apilix server: databases, MongoDB and gRPC. A browser alone cannot send them. */
export const SERVER_ONLY_METHODS: ReadonlySet<string> = new Set(['MONGO', 'GRPC', 'MYSQL', 'POSTGRESQL', 'SQLITE', 'CASSANDRA', 'ORACLE', 'MSSQL', 'REDIS', 'DYNAMODB']);

/** The request types to offer. Without a local agent the server ones are left out, except the one the request already has. */
export function availableMethods(all: readonly string[], webOnly: boolean, current: string): string[] {
  return webOnly ? all.filter(m => !SERVER_ONLY_METHODS.has(m) || m === current) : [...all];
}
