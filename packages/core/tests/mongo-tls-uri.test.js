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

test('{{variables}} already in the URI are left untouched', () => {
  const u = applyTlsToUri('mongodb://h/app?authSource={{src}}', { ssl: true });
  assert.equal(u, 'mongodb://h/app?authSource={{src}}&tls=true');
});

test('certificate settings imply TLS, so they are not silently ignored', () => {
  const o = opts('mongodb://h:27017/app', { ssl: false, sslRejectUnauthorized: false });
  assert.equal(o.tls, true);
  assert.equal(o.rejectUnauthorized, false);
  assert.equal(opts('mongodb://h/app', { sslCAPath: '/ca.pem' }).tls, true);
});

test('a named connection in a request gets its TLS settings after the variables are resolved', () => {
  const { extractMongoConnection } = require('../src/request-engine');
  const cfg = { connection: { mode: 'named', connectionId: 'c1' }, database: 'app' };
  const context = {
    databases: [{
      _id: 'c1', type: 'mongodb', connectionUri: 'mongodb://h/app?authSource={{src}}',
      ssl: true, sslRejectUnauthorized: false, sslCAPath: '{{certs}}/ca.pem',
    }],
  };
  const { uri } = extractMongoConnection(cfg, { src: 'admin', certs: '/etc/ssl' }, context);
  assert.equal(uri, 'mongodb://h/app?authSource=admin&tls=true&tlsAllowInvalidCertificates=true&tlsCAFile=%2Fetc%2Fssl%2Fca.pem');
  assert.equal(opts(uri, {}).rejectUnauthorized, false);
});

test('the CA certificates of the app settings reach the Mongo driver (and not past a tlsCAFile)', () => {
  const engine = require('../src/mongo-engine');
  const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
  try {
    engine.setCustomCAs('');
    if (process.platform !== 'win32') assert.deepEqual(engine.mongoCaOptions('mongodb://h/'), {});
    engine.setCustomCAs(pem);
    const { ca } = engine.mongoCaOptions('mongodb://h/');
    assert.ok(Array.isArray(ca) && ca.includes(pem) && ca.length > 1, 'system roots plus the custom CA');
    assert.deepEqual(engine.mongoCaOptions('mongodb://h/?tlsCAFile=/mine.pem'), {});
  } finally {
    engine.setCustomCAs('');
  }
});

test('setExecutorConfig forwards the app CAs, the driver receives them, and cached clients are dropped', async () => {
  const engine = require('../src/mongo-engine');
  const { setExecutorConfig } = require('../src/request-engine');
  const pem = '-----BEGIN CERTIFICATE-----\nMIIC\n-----END CERTIFICATE-----';
  let closed = 0;
  engine.clients.set('mongodb://cached', { close: async () => { closed++; } });
  try {
    setExecutorConfig({ customCAs: pem });
    await new Promise(r => setImmediate(r));
    assert.equal(closed, 1);
    assert.equal(engine.clients.size, 0);
    const o = new MongoClient('mongodb://h/', { ...engine.mongoCaOptions('mongodb://h/'), serverSelectionTimeoutMS: 1 }).options;
    assert.ok(Array.isArray(o.ca) ? o.ca.includes(pem) : String(o.ca).includes('MIIC'));
    // same value again: nothing is closed
    engine.clients.set('mongodb://cached', { close: async () => { closed++; } });
    setExecutorConfig({ customCAs: pem });
    assert.equal(closed, 1);
  } finally {
    engine.clients.clear();
    setExecutorConfig({ customCAs: '' });
  }
});

test('the file named by NODE_EXTRA_CA_CERTS stays trusted when a ca list is passed', () => {
  const engine = require('../src/mongo-engine');
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-')), 'extra.pem');
  const pem = '-----BEGIN CERTIFICATE-----\nEXTRA\n-----END CERTIFICATE-----';
  fs.writeFileSync(file, pem);
  const before = process.env.NODE_EXTRA_CA_CERTS;
  process.env.NODE_EXTRA_CA_CERTS = file;
  try {
    engine.setCustomCAs('-----BEGIN CERTIFICATE-----\nAPP\n-----END CERTIFICATE-----');
    assert.ok(engine.mongoCaOptions('mongodb://h/').ca.includes(pem));
  } finally {
    engine.setCustomCAs('');
    if (before === undefined) delete process.env.NODE_EXTRA_CA_CERTS; else process.env.NODE_EXTRA_CA_CERTS = before;
  }
});

test('a client accepts the options of old connection strings that no longer have an effect', async () => {
  const { createClient } = require('../src/mongo-engine');
  for (const uri of [
    'mongodb://h/app?useNewUrlParser=true&retryWrites=false&useUnifiedTopology=true',
    'mongodb://a:1,b:2/app?retryWrites=false&USENEWURLPARSER=true',
  ]) {
    const client = createClient(uri, { maxPoolSize: 3 });
    assert.equal(client.options.retryWrites, false);
    assert.equal(client.options.maxPoolSize, 3);
    assert.equal(client.options.dbName, 'app');
    await client.close();
  }
  await createClient('mongodb://h/?useUnifiedTopology=true').close();
  // an unknown option is still reported, at its place in the URI, without its name (it can hold a piece of a password)
  assert.throws(() => createClient('mongodb://h/?s3cret=1'), /at position: 1$/);
  assert.throws(() => createClient('mongodb://h/?useNewUrlParser=true&&retryWrites=true&s3cret=1'), (e) => /at position: 3$/.test(e.message) && !e.message.includes('s3cret'));
});

test('timeoutMS of the URI limits the wait for a reply', async () => {
  const { createClient } = require('../src/mongo-engine');
  const limit = async (query, options) => {
    const client = createClient(`mongodb://h/app${query}`, options);
    await client.close();
    return client.options.socketTimeoutMS;
  };
  assert.equal(await limit('?retryWrites=false&timeoutMS=5000'), 5000);
  assert.equal(await limit('?timeoutMS=5000', { socketTimeoutMS: 700 }), 700);
  assert.equal(await limit('?timeoutMS=5000', { socketTimeoutMS: 1800000 }), 5000);
  assert.equal(await limit('?socketTimeoutMS=900', { socketTimeoutMS: 1800000 }), 900);
  assert.equal(await limit('?timeoutMS=5000&socketTimeoutMS=900'), 900);
  const none = await limit('');
  assert.equal(await limit('?timeoutMS=0'), none);
  assert.equal(await limit('?socketTimeoutMS=0&timeoutMS=5000'), 0);
  assert.equal(await limit('?waitQueueTimeoutMS=5000'), none);
});
