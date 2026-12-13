import { describe, it, expect } from 'vitest';
import { buildTar } from './tarArchive';

const text = (b: Uint8Array, from: number, to: number) => new TextDecoder().decode(b.subarray(from, to)).replace(/\0.*$/s, '');

describe('buildTar', () => {
  it('writes ustar headers with a valid checksum, padded contents and the closing blocks', () => {
    const tar = buildTar([{ path: 'd/a.txt', content: 'hello' }, { path: 'b.json', content: 'é'.repeat(300) }], 1700000000);
    expect(tar.length % 512).toBe(0);
    expect(text(tar, 0, 100)).toBe('d/a.txt');
    expect(parseInt(text(tar, 124, 136), 8)).toBe(5);
    expect(text(tar, 257, 262)).toBe('ustar');
    expect(text(tar, 100, 108)).toBe('0000600'); // private: the files may hold secrets
    // checksum: the sum of the header with the checksum field read as spaces
    const header = tar.slice(0, 512);
    const stored = parseInt(text(header, 148, 156), 8);
    header.fill(0x20, 148, 156);
    expect(header.reduce((n, b) => n + b, 0)).toBe(stored);
    expect(text(tar, 512, 517)).toBe('hello');
    // second file: its size is in bytes, not characters
    expect(parseInt(text(tar, 1024 + 124, 1024 + 136), 8)).toBe(600);
    expect(tar.subarray(tar.length - 1024).every(b => b === 0)).toBe(true);
  });

  it('refuses a name that does not fit', () => {
    expect(() => buildTar([{ path: 'x'.repeat(101), content: '' }])).toThrow(/does not fit/);
    expect(() => buildTar([{ path: '', content: '' }])).toThrow(/does not fit/);
  });
});
