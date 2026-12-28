/** Connections in the web version: the browser makes them, checks certificates, and does not say why it refused one. */
export const redirectingConnections = () => ({ first: () => ({}), onRedirect: () => {}, error: (err: unknown) => err });
export default { redirectingConnections };
