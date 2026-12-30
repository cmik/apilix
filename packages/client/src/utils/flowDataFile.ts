import type { DataFile } from './flowData';

/** Far more than the characters `readFlowData` takes: not read at all. */
const MAX_BYTES = 20_000_000;

/** Read a data file the user chose. Loaded when it is needed. @throws {Error} what is wrong with it */
export async function readDataFile(file: File): Promise<DataFile> {
  if (file.size > MAX_BYTES) throw new Error('The data file is too large: 5 million characters at most');
  // in this order: the CSV reader needs Buffer as soon as it is loaded, and a build can load a static import before
  await import('./bufferGlobal');
  const { readFlowData } = await import('@apilix/core/flow-data');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const first = bytes.find((b, i) => b > 32 && !(i < 3 && [0xEF, 0xBB, 0xBF].includes(b)));
  const json = /\.json$/i.test(file.name) || (!/\.(csv|tsv)$/i.test(file.name) && first === 0x5B);
  return { name: file.name, ...readFlowData(bytes, json ? 'json' : 'csv') };
}
