export const webcrypto = globalThis.crypto;
export const randomUUID = () => webcrypto.randomUUID();
export const randomBytes = (size: number) => webcrypto.getRandomValues(new Uint8Array(size));
export default { webcrypto, randomUUID, randomBytes };
