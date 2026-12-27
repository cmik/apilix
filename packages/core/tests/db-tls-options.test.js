'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { dbTlsOptions, mysqlKeyOptions, setAppCAs, getSystemCAs } = require('../src/tls-utils');

const PEM = (name) => `-----BEGIN CERTIFICATE-----\n${name}\n-----END CERTIFICATE-----`;

test('dbTlsOptions is undefined while TLS is off, unless forced', () => {
  assert.equal(dbTlsOptions({ ssl: false }), undefined);
  assert.equal(dbTlsOptions({}), undefined);
  assert.deepEqual(dbTlsOptions({}, true), process.platform === 'win32' ? { rejectUnauthorized: true, ca: getSystemCAs() } : { rejectUnauthorized: true });
});

test('verification stays on by default and "accept invalid" turns it off without a trust list', () => {
  assert.equal(dbTlsOptions({ ssl: true }).rejectUnauthorized, true);
  assert.deepEqual(dbTlsOptions({ ssl: true, sslRejectUnauthorized: false }), { rejectUnauthorized: false });
});

test('the CA file, the PEM of the connection and the app CAs complete the system trust', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbtls-'));
  const file = path.join(dir, 'ca.pem');
  fs.writeFileSync(file, PEM('FILE'));
  try {
    setAppCAs(PEM('APP'));
    const { ca, rejectUnauthorized } = dbTlsOptions({ ssl: true, sslCAPath: file, sslCert: PEM('INLINE') });
    assert.equal(rejectUnauthorized, true);
    for (const p of [PEM('FILE'), PEM('INLINE'), PEM('APP')]) assert.ok(ca.includes(p));
    assert.ok(ca.length > 3, 'Node roots are kept');
  } finally {
    setAppCAs('');
  }
});

test('an unreadable CA file gives a clear error', () => {
  assert.throws(() => dbTlsOptions({ ssl: true, sslCAPath: '/nonexistent/ca.pem' }), (e) => e.message === 'Cannot read the CA file "/nonexistent/ca.pem"');
});

test('a CA file must be a regular file of a sane size that holds a certificate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbtls-'));
  try {
    const key = path.join(dir, 'key.pem');
    fs.writeFileSync(key, '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----');
    assert.throws(() => dbTlsOptions({ ssl: true, sslCAPath: key }), /does not hold a PEM certificate/);
    const big = path.join(dir, 'big.pem');
    fs.writeFileSync(big, `${PEM('X')}\n${'#'.repeat(1024 * 1024 + 1)}`);
    assert.throws(() => dbTlsOptions({ ssl: true, sslCAPath: big }), /Cannot read the CA file/);
    assert.throws(() => dbTlsOptions({ ssl: true, sslCAPath: dir }), /Cannot read the CA file/);
    assert.throws(() => dbTlsOptions({ ssl: true, sslCAPath: `${key}\0.pem` }), /Cannot read the CA file/);
    const trusted = path.join(dir, 'trusted.pem');
    fs.writeFileSync(trusted, '-----BEGIN TRUSTED CERTIFICATE-----\nT\n-----END TRUSTED CERTIFICATE-----');
    assert.ok(dbTlsOptions({ ssl: true, sslCAPath: trusted }).ca.some(c => c.includes('TRUSTED CERTIFICATE')));
    const x509 = path.join(dir, 'old.pem'); // the header some enterprise tools still write
    fs.writeFileSync(x509, '-----BEGIN X509 CERTIFICATE-----\nO\n-----END X509 CERTIFICATE-----');
    assert.ok(dbTlsOptions({ ssl: true, sslCAPath: x509 }).ca.some(c => c.includes('X509 CERTIFICATE')));
    const link = path.join(dir, 'link.pem'); // a symlink to a CA file keeps working
    fs.symlinkSync(trusted, link);
    assert.ok(dbTlsOptions({ ssl: true, sslCAPath: link }).ca.some(c => c.includes('TRUSTED CERTIFICATE')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the app CAs are shared with the Mongo engine setting', () => {
  const engine = require('../src/mongo-engine');
  try {
    engine.setCustomCAs(PEM('SHARED'));
    assert.ok(dbTlsOptions({ ssl: true }).ca.includes(PEM('SHARED')));
  } finally {
    engine.setCustomCAs('');
  }
});

test('mysqlKeyOptions accepts the key of a server on this computer, or when the connection allows it', () => {
  const allowed = (cfg) => mysqlKeyOptions(cfg).allowPublicKeyRetrieval;
  for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '::1', undefined]) assert.equal(allowed({ host }), true, String(host));
  for (const host of ['db.example.com', '10.0.0.4', '127.0.0.1.example.com', 'localhost.example.com']) {
    assert.equal(allowed({ host }), false, host);
    assert.equal(allowed({ host, allowPublicKeyRetrieval: 'true' }), false, host);
    assert.equal(allowed({ host, allowPublicKeyRetrieval: true }), true, host);
  }
});
