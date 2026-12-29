// The light engine is left out of the other builds (desktop app, local web app): these names stay so api.ts compiles.
const off = (): never => { throw new Error('The web version engine is not part of this build'); };
export const executeInBrowser = off;
export const runCollectionInBrowser = off;
export const runFlowInBrowser = off;
export const pauseWebRun = off;
export const resumeWebRun = off;
export const stopWebRun = off;
