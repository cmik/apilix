'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MongoClient } = require('mongodb');

const { applyTlsToUri } = require('../src/mongo-engine');

const opts = (uri, cfg) => new MongoClient(applyTlsToUri(uri, cfg), { serverSelectionTimeoutMS: 1 }).options;

test('applyTlsToUri leaves the URI alone when no TLS setting is stored', () => {
  assert.equal(applyTlsToUri('mongodb://h:27017/app', { ssl: false }), 'mongodb://h:27017/app');
  assert.equal(applyTlsToUri('mongodb://h:27017/app', {}), 'mongodb://h:27017/app');
  assert.equal(applyTlsToUri('mongodb://h:27017/app', undefined), 'mongodb://h:27017/app');
});

test('the stored settings reach the driver options', () => {
  const o = opts('mongodb://h:27017/app', { ssl: true, sslRejectUnauthorized: false, sslCAPath: '/etc/ca.pem' });
  assert.equal(o.tls, true);
  assert.equal(o.rejectUnauthorized, false);
  assert.equal(o.tlsCAFile, '/etc/ca.pem');
});

test('a replica-set URI and a URI without a path are accepted', () => {
  const a = applyTlsToUri('mongodb://a:1,b:2/app?replicaSet=rs0', { ssl: true, sslRejectUnauthorized: false });
  assert.equal(opts(a, {}).rejectUnauthorized, false);
  assert.equal(opts(a, {}).replicaSet, 'rs0');
  const b = opts('mongodb://h:27017', { sslRejectUnauthorized: false, ssl: true });
  assert.equal(b.rejectUnauthorized, false);
});

test('options already in the URI win over the stored settings', () => {
  const o = opts('mongodb://h/?tls=true&tlsAllowInvalidCertificates=false&tlsCAFile=/mine.pem', {
    ssl: true, sslRejectUnauthorized: false, sslCAPath: '/other.pem',
  });
  assert.equal(o.rejectUnauthorized, true);
  assert.equal(o.tlsCAFile, '/mine.pem');
  // the "ssl" alias and tlsInsecure count as already set
  assert.doesNotThrow(() => opts('mongodb://h/?ssl=true&tlsInsecure=true', { ssl: true, sslRejectUnauthorized: false }));
});

test('an srv URI keeps its TLS default when "Use TLS" is off', () => {
  const o = opts('mongodb+srv://cluster.example.net/app', { ssl: false });
  assert.equal(o.tls, true);
});
