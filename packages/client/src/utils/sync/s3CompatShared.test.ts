import { describe, it, expect } from 'vitest';
import { isAwsHost } from './s3CompatShared';

describe('isAwsHost', () => {
  it('accepts AWS names only', () => {
    for (const h of ['s3.amazonaws.com', 'b.s3.eu-west-3.amazonaws.com', 'b.s3.cn-north-1.amazonaws.com.cn']) expect(isAwsHost(h)).toBe(true);
    for (const h of ['amazonaws.com.example.org', 'myamazonaws.com', 'localhost', 'minio.test']) expect(isAwsHost(h)).toBe(false);
  });
});
