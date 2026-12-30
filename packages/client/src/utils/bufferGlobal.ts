// To import before csv-parse, on its own: see flowDataFile.ts.
import { Buffer } from 'buffer';

(globalThis as Record<string, unknown>).Buffer ??= Buffer;
