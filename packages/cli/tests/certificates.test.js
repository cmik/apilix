'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { runCli, usage } = require('../src/index');
const { loadMonitorConfig } = require('../src/monitor');
const { KEY, CERT } = require('../../mcp/tests/tls-fixture');

test('usage documents the certificate options', () => {
  assert.match(usage(), /--no-ssl-verification/);
  assert.match(usage(), /--insecure-host <host>/);
});

test('certificates are checked by default: run, load and monitor, with a way out for one server', async () => {
  let hits = 0;
  const server = https.createServer({ key: KEY, cert: CERT }, (_req, res) => { hits += 1; res.end('{}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-tls-'));
  let err = [];
  const io = { cwd: dir, env: {}, stdout: { write() {} }, stderr: { write: c => err.push(String(c)) }, load: { noSignals: true } };
  const run = async (...argv) => { hits = 0; err = []; const code = await runCli(argv, io); return { code, hits, err: err.join('') }; };
  try {
    const col = { info: { name: 'T', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ id: 'r', name: 'R', request: { method: 'GET', url: { raw: `https://${host}/x` } } }] };
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify(col));
    await fs.writeFile(path.join(dir, 'ca.pem'), CERT);

    const refused = await run('run', 'c.json', '--no-color');
    assert.deepEqual([refused.code, refused.hits], [1, 0]);
    assert.match(refused.err, new RegExp(`Certificates not trusted \\(1\\):\\n  ! ${host}: self.signed certificate`));
    assert.match(refused.err, /--insecure-host/);
    for (const flags of [['--insecure-host', host], ['--no-ssl-verification'], ['--ca-cert', 'ca.pem'], ['--ssl-verification', '--ca-cert', 'ca.pem']]) {
      const ok = await run('run', 'c.json', '--no-color', ...flags);
      assert.deepEqual([ok.code, ok.hits], [0, 1], `${flags.join(' ')}: ${ok.err}`);
    }
    assert.equal((await run('run', 'c.json', '--insecure-host', '*')).code, 2);

    const load = ['load', 'c.json', '--users', '1', '--duration', '1s', '--delay', '100', '--no-progress'];
    const slow = await run(...load);
    assert.equal(slow.hits, 0);
    assert.match(slow.err, /Certificates not trusted/);
    assert.ok((await run(...load, '--insecure-host', host)).hits > 0);
    assert.ok((await run(...load, '--ca-cert', 'ca.pem')).hits > 0);

    const monitor = (more) => fs.writeFile(path.join(dir, 'monitor.json'), JSON.stringify({ outDir: 'out', targets: [{ name: 't', collection: 'c.json', ...more }] }));
    for (const [more, code] of [[{}, 1], [{ insecureHosts: [host] }, 0], [{ sslVerification: false }, 0], [{ caCert: 'ca.pem' }, 0]]) {
      await monitor(more);
      assert.equal((await run('monitor', 'monitor.json', '--once')).code, code, JSON.stringify(more));
    }
    assert.throws(() => loadMonitorConfig(JSON.stringify({ targets: [{ name: 't', collection: 'c.json', insecureHosts: 'x' }] }), 'm', dir), /insecureHosts must be a list of text/);
  } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); await fs.rm(dir, { recursive: true, force: true }); }
});
