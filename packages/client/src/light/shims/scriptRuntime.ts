// The runner asks script-runtime for a reusable sandbox; scripts run in Workers here, so there is nothing to reuse.
export const createScriptContext = () => null;
export default { createScriptContext };
