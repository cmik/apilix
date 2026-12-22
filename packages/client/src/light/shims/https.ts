// `https.Agent` is only used to turn certificate checks off for Node; a browser has no such option.
export class Agent { constructor(_options?: unknown) {} }
export default { Agent };
