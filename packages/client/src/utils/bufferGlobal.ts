// Before csv-parse is loaded: it needs the Buffer of Node.
import { Buffer } from 'buffer';

(globalThis as Record<string, unknown>).Buffer ??= Buffer;
