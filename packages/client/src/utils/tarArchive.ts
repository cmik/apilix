/**
 * A minimal tar (ustar) writer: regular files only, names up to 100 characters. It lets a download hold a folder of
 * files without a zip library; `tar -xf file.tar` unpacks it on macOS, Linux and Windows 10+.
 */
export interface TarFile { path: string; content: string }

const enc = new TextEncoder();

function field(header: Uint8Array, offset: number, length: number, text: string) {
  header.set(enc.encode(text).subarray(0, length), offset);
}

function octal(value: number, digits: number): string {
  return `${value.toString(8).padStart(digits, '0')}\0`;
}

export function buildTar(files: TarFile[], mtimeSeconds = Math.floor(Date.now() / 1000)): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const file of files) {
    const name = enc.encode(file.path);
    if (name.length === 0 || name.length > 100) throw new Error(`The path "${file.path}" does not fit in a tar header`);
    const body = enc.encode(file.content);
    const header = new Uint8Array(512);
    field(header, 0, 100, file.path);
    field(header, 100, 8, octal(0o600, 7));
    field(header, 108, 8, octal(0, 7));
    field(header, 116, 8, octal(0, 7));
    field(header, 124, 12, octal(body.length, 11));
    field(header, 136, 12, octal(mtimeSeconds, 11));
    header.fill(0x20, 148, 156); // the checksum is computed with this field as spaces
    header[156] = 0x30; // '0': a regular file
    field(header, 257, 6, 'ustar\0');
    field(header, 263, 2, '00');
    let sum = 0;
    for (const b of header) sum += b;
    field(header, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
    parts.push(header, body, new Uint8Array((512 - (body.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024)); // two empty blocks end the archive
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
