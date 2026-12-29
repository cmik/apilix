'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../src/docs/doc-redact');

test('redactValue keeps variable references and hides literals', () => {
  assert.equal(r.redactValue('{{token}}', false), '{{token}}');
  assert.equal(r.redactValue('Bearer {{token}}', false), 'Bearer {{token}}');
  assert.equal(r.redactValue('Bearer abc.def', false), r.REDACTED);
  assert.equal(r.redactValue('abc{{x}}', false), r.REDACTED);
  assert.equal(r.redactValue('literal', true), 'literal');
  assert.equal(r.redactValue('', false), '');
});

test('sensitive names and headers are detected', () => {
  for (const n of ['access_token', 'apiKey', 'X-Api-Key', 'password', 'client_secret', 'sig', 'code', 'key']) {
    assert.equal(r.isSensitiveName(n), true, n);
  }
  for (const n of ['page', 'name', 'limit', 'monkey']) assert.equal(r.isSensitiveName(n), false, n);
  assert.equal(r.isSensitiveHeader('Authorization'), true);
  assert.equal(r.isSensitiveHeader('cookie'), true);
  assert.equal(r.isSensitiveHeader('Content-Type'), false);
});

test('redactUrlUserinfo strips credentials', () => {
  assert.equal(r.redactUrlUserinfo('https://u:p@host.com/x', false), `https://${r.REDACTED}@host.com/x`);
  assert.equal(r.redactUrlUserinfo('https://u:p@host.com/x', true), 'https://u:p@host.com/x');
  assert.equal(r.redactUrlUserinfo('https://host.com', false), 'https://host.com');
});

test('redactBodyText redacts sensitive JSON keys, leaves other text alone', () => {
  const out = JSON.parse(r.redactBodyText('{"a":1,"password":"x","nested":{"api_key":"y","ok":"z"},"t":"{{v}}","token":"{{v}}"}', false));
  assert.equal(out.password, r.REDACTED);
  assert.equal(out.nested.api_key, r.REDACTED);
  assert.equal(out.nested.ok, 'z');
  assert.equal(out.token, '{{v}}');
  assert.equal(r.redactBodyText('plain password=abc', false), 'plain password=abc');
  assert.equal(r.redactBodyText('{"a":1}', false), '{"a":1}');
});

test('redaction helpers are exposed as the public @apilix/core/redact subpath', () => {
  const pub = require('@apilix/core/redact');
  assert.equal(pub, r);
  for (const name of ['REDACTED', 'redactUrl', 'redactHeaderValue', 'redactBodyText', 'isSensitiveName']) {
    assert.ok(name in pub, name);
  }
});

test('code and sentences: what reads a variable stays, a literal does not, and a long text takes no time', () => {
  for (const same of ['`https://h/?token=${t}`;', '(see https://h/a(b))', 'a ? token = 1 : 2', 'Bearer `${t}`', 'x{{__tpl7__}}', 'if(res?.code===200){go()}', 'x?.key!==null', 'this.#token=abc', 'a?token=5:1', 'a&&token=b', '// Basic authentication', 'BASIC AUTH', "apx.test('Bearer flow ok', f)", "eql('Bearer null')", 'const h = {Authorization:`Bearer ${tok}`};', 'go({headers:{Authorization:`Bearer ${tok}`}});', '`Bearer ${tok}`.trim()', '`Bearer ${tok}\\n`', '/^Bearer (.+)$/', '`email:${e}@example.com`', 'const code = url.match(/[?&]code=([^&]+)/)[1];', 'url.replace(/[?&]token=[^&]*/, "")', "fetch('/items?code=FR')", '/^[^:]+:[^@]+@/', '`Basic ${btoa(`${u}:${p}`)}`', 'const f = (a) => { return `${a}`; };', '${'.repeat(30) + '}'.repeat(30)]) assert.equal(r.redactUrlsInCode(same, false), same);
  assert.equal(r.redactUrlsInCode('(https://h/?token=abc)', false), `(https://h/?token=${r.REDACTED})`);
  assert.equal(r.redactUrlsInText('(https://h/?token=abc))', false), `(https://h/?token=${r.REDACTED}))`);
  assert.equal(r.redactUrlsInCode('`https://${u}:pass1@h/`', false), `\`https://${r.REDACTED}@h/\``);
  for (const literal of ["'/a?token=abc123'", '`{{url}}?token=abc123`', "'&token=abc123'", 'x/items?ids=1,2&token=abc123', '`${ok("https://bob:pass1@h/")}`', '`${`Bearer eyJ.abc1`}`', "'Basic dXNlcjpwYXNz'", "'Bearer secretword'", '{a:`Bearer eyJ.abc1`}', '`Bearer ${a}eyJ.abc1`', 'https://h/cb?code=1234567', "'https://h/a,b?token=abc123'", "'https://h/?key=AIzaSyA1234'"]) {
    assert.ok(r.redactUrlsInCode(literal, false).includes(r.REDACTED), literal);
  }
  assert.equal(r.redactUrlsInText('https://h/?ids=1,2&token=abc123456', false), `https://h/?ids=1,2&token=${r.REDACTED}`);
  for (const same of ['{"name":"Ada","email":"ada@example.com"}', 'http://localhost:3000/users/ada@example.com']) assert.equal(r.redactUrlsInText(same, false, true), same);
  for (const literal of ['https://h/?password=[abc12345', 'https://h/cb?code=1234567', '{"dsn":"bob:pass1@host"}', 'https://bob:1234@h/']) assert.ok(r.redactUrlsInText(literal, false, true).includes(r.REDACTED), literal);
  assert.ok(r.isSensitiveName('passphrase') && r.isSensitiveName('authorisation'));
  assert.equal(r.redactUrlsInText('Basic Auth login', false, true), 'Basic Auth login');
  assert.equal(r.redactUrlsInText('{{baseUrl}}/items?ids=1,2&token=abc123456', false, true), `{{baseUrl}}/items?ids=1,2&token=${r.REDACTED}`);
  const from = Date.now();
  for (const part of ['${', '{', '${}', '&a', '/', '{{', '?a=', '@:', '//', '/?', '&a=', 'a://', 'a:']) r.redactUrlsInCode(part.repeat(50000), false);
  for (const closers of [')', '])', '}])']) r.redactUrlsInText(`//${closers.repeat(50000)}`, false);
  assert.ok(Date.now() - from < 2000);
});
