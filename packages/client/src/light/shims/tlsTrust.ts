/** Certificates in the web version: the browser checks them, and does not say why it refused one. */
export const redirectingAgents = () => ({ first: () => undefined, onRedirect: () => {} });
export const certificateError = (err: unknown) => err;
export default { redirectingAgents, certificateError };
