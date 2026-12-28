import { describe, expect, it } from 'vitest';
import { parseServerList, verifiesCertificate, withTlsDefault } from './certificates';

describe('certificate settings', () => {
  it('turns the check on once for settings of older versions, then keeps what is chosen', () => {
    const upgraded = withTlsDefault({ sslVerification: false, requestTimeout: 5 });
    expect(upgraded).toEqual({ sslVerification: true, tlsChoiceKnown: true, requestTimeout: 5 });
    expect(withTlsDefault({ ...upgraded, sslVerification: false }).sslVerification).toBe(false);
    expect(withTlsDefault({}).sslVerification).toBe(true);
  });

  it('reads a list of servers and leaves out what is not one', () => {
    expect(parseServerList(' https://Localhost:8443/x \n\n*\nb.test, *.c.test\nb.test')).toEqual(['localhost:8443', 'b.test', '*.c.test']);
  });

  it('checks every server but the trusted ones', () => {
    expect(verifiesCertificate('https://a.test', undefined)).toBe(true);
    expect(verifiesCertificate('https://a.test', { sslVerification: false })).toBe(false);
    expect(verifiesCertificate('https://a.test:8443', { tlsExceptions: ['a.test:8443'] })).toBe(false);
    expect(verifiesCertificate('https://a.test', { tlsExceptions: ['a.test:8443'] })).toBe(true);
  });
});
