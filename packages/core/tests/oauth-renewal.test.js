'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { executeRequest } = require('../src/request-engine');
const { prepareCollectionRun, executePreparedCollectionRun } = require('../src/collection-runner');
const { renewOAuth2Token, latestOAuth2Tokens } = require('../src/oauth-renewal');

/** A provider that accepts each refresh token once. */
let server, base, current, count, received, lifetime, failNext, prefix, tests = 0;
before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      if (req.url !== '/token') return res.end(req.headers.authorization || 'none');
      const params = new URLSearchParams(body);
      received.push(Object.fromEntries(params));
      res.setHeader('content-type', 'application/json');
      if (failNext) { failNext = false; res.statusCode = 503; return res.end('{}'); }
      if (params.get('refresh_token') !== current) { res.statusCode = 400; return res.end('{"error":"invalid_grant"}'); }
      count += 1;
      current = `${prefix}-R${count + 1}`;
      return setTimeout(() => res.end(JSON.stringify({ access_token: `A${count}`, refresh_token: current, ...(lifetime && { expires_in: lifetime }) })), 20);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => { prefix = `t${++tests}`; current = `${prefix}-R1`; count = 0; received = []; lifetime = 3600; failNext = false; });

const settings = (more = {}) => ({ grantType: 'authorization_code', clientId: 'c', clientSecret: 's', tokenUrl: `${base}/token`, refreshToken: `${prefix}-R1`, accessToken: 'old', expiresAt: 1, ...more });
const item = (oauth2, name = 'r') => ({ id: name, name, request: { method: 'GET', url: { raw: `${base}/api` }, auth: { type: 'oauth2', oauth2 } } });
const send = (oauth2, context = {}) => executeRequest(item(oauth2), context);
const used = () => received.map((r) => r.refresh_token.split('-')[1]);

describe('OAuth tokens renewed while requests are sent', () => {
  it('uses the renewed token for the next request with the same settings', async () => {
    assert.equal((await send(settings())).body, 'Bearer A1');
    assert.equal((await send(settings())).body, 'Bearer A1');
    assert.deepEqual(used(), ['R1']);
  });

  it('renews with the last refresh token, not the written one, when the token has expired', async () => {
    lifetime = 1;
    for (const expected of ['A1', 'A2', 'A3']) assert.equal((await send(settings())).body, `Bearer ${expected}`);
    assert.deepEqual(used(), ['R1', 'R2', 'R3']);
  });

  it('uses a token of unknown lifetime again for a minute only', async () => {
    lifetime = 0;
    const { expiresAt } = await renewOAuth2Token(settings());
    assert.ok(expiresAt - Date.now() <= 120000, 'the engine renews one minute before `expiresAt`');
    assert.equal((await send(settings())).body, 'Bearer A1');
  });

  it('shares one renewal between requests sent together', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => send(settings())));
    assert.deepEqual(results.map((r) => r.body), Array(5).fill('Bearer A1'));
    assert.deepEqual(used(), ['R1']);
  });

  it('holds for the requests of a run', async () => {
    lifetime = 1;
    const collection = { info: { name: 'c' }, item: [item(settings(), 'one'), item(settings(), 'two')] };
    const { iterations } = await executePreparedCollectionRun(prepareCollectionRun({ collection, iterations: 1 }));
    assert.deepEqual(iterations[0].results.map((r) => r.error || r.status), [200, 200]);
    assert.deepEqual(used(), ['R1', 'R2']);
  });

  it('renews without a secret for an application that signed in with PKCE, and sends no empty scope', async () => {
    assert.equal((await send(settings({ clientSecret: '' }))).body, 'Bearer A1');
    assert.equal('client_secret' in received[0], false);
    assert.equal('scope' in received[0], false);
  });

  it('tries again after a failure, with the same refresh token', async () => {
    failNext = true;
    await assert.rejects(send(settings()), /503/);
    assert.equal((await send(settings())).body, 'Bearer A1');
    assert.deepEqual(used(), ['R1', 'R1']);
  });

  it('gives nothing to other settings with the same refresh token', async () => {
    await send(settings());
    await assert.rejects(send(settings({ clientSecret: 'other' })), /invalid_grant/);
    assert.equal(latestOAuth2Tokens(settings({ clientSecret: 'other' })), null);
  });

  it('a caller that may not call the token address does not get its refusal shared', async () => {
    const refused = () => { throw new Error('domain not allowed'); };
    const [first, second] = await Promise.allSettled([
      renewOAuth2Token(settings(), {}, { checkUrl: refused }),
      renewOAuth2Token(settings(), {}, { checkUrl: () => {} }),
    ]);
    assert.match(first.reason.message, /domain not allowed/);
    assert.equal(second.value.accessToken, 'A1');
    const joined = renewOAuth2Token(settings(), {}, { force: true });
    await assert.rejects(renewOAuth2Token(settings(), {}, { checkUrl: refused }), /domain not allowed/);
    await joined;
  });

  it('refuses a caller that may not call the token address, even when the token is there', async () => {
    await send(settings());
    await assert.rejects(renewOAuth2Token(settings(), {}, { checkUrl: () => { throw new Error('domain not allowed'); } }), /domain not allowed/);
  });

  it('keeps an access token for each list of scopes, and one refresh token for all', async () => {
    const read = settings({ clientSecret: '', scopes: ['read'] });
    const write = settings({ clientSecret: '', scopes: ['read', 'write'] });
    const bodies = await Promise.all([send(read), send(write), send(read), send(write)]);
    assert.deepEqual(bodies.map((r) => r.body), ['Bearer A1', 'Bearer A2', 'Bearer A1', 'Bearer A2']);
    assert.deepEqual(received.map((r) => [r.refresh_token.split('-')[1], r.scope]), [['R1', 'read'], ['R2', 'read write']]);
    assert.equal(latestOAuth2Tokens(read).accessToken, 'A1');
    assert.equal(latestOAuth2Tokens(read).refreshToken, `${prefix}-R3`);
    const { tokensAt, ...others } = latestOAuth2Tokens({ ...read, scopes: ['other'] });
    assert.deepEqual(others, { accessToken: '', refreshToken: `${prefix}-R3`, expiresAt: 0 });
    assert.ok(tokensAt > 0);
  });

  it('`force` renews a token that still holds', async () => {
    await send(settings());
    assert.equal((await renewOAuth2Token(settings(), {}, { force: true })).accessToken, 'A2');
    assert.deepEqual(used(), ['R1', 'R2']);
  });
});

describe('latestOAuth2Tokens', () => {
  it('leads from any earlier refresh token to the last tokens, then says nothing once they are saved', async () => {
    lifetime = 1;
    await send(settings());
    await send(settings());
    for (const n of [1, 2]) {
      const latest = latestOAuth2Tokens(settings({ refreshToken: `${prefix}-R${n}` }));
      assert.equal(latest.accessToken, 'A2');
      assert.equal(latest.refreshToken, `${prefix}-R3`);
    }
    assert.equal(latestOAuth2Tokens(settings({ ...latestOAuth2Tokens(settings()) })), null);
  });

  it('works with settings whose other fields are variables', async () => {
    const config = settings({ tokenUrl: '{{base}}/token', clientSecret: '{{secret}}' });
    assert.equal((await send(config, { environment: { base, secret: 's' } })).body, 'Bearer A1');
    assert.equal(latestOAuth2Tokens(config).accessToken, 'A1');
  });

  it('a refusal in another environment does not hide the tokens of the first', async () => {
    const config = settings({ clientSecret: '{{secret}}' });
    await send(config, { environment: { secret: 's' } });
    await assert.rejects(send(config, { environment: { secret: 'prod' } }), /invalid_grant/);
    assert.equal(latestOAuth2Tokens(config).refreshToken, `${prefix}-R2`);
  });

  it('never copies out a refresh token held by a variable, but still follows it', async () => {
    lifetime = 1;
    const config = settings({ refreshToken: '{{rt}}' });
    const context = { environment: { rt: `${prefix}-R1` } };
    await send(config, context);
    assert.equal((await send(config, context)).body, 'Bearer A2');
    assert.equal(latestOAuth2Tokens(config), null);
  });

  it('takes anything for settings', () => {
    for (const value of [null, undefined, 3, 'x', [], {}, { refreshToken: 5 }, { refreshToken: 'x', customHeaders: [null] }]) assert.equal(latestOAuth2Tokens(value), null);
  });
});
