'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { generateFlowDocs } = require('../src/docs');
const { workspaceSecrets } = require('../src/flow-model');

const n = (id, type, data = {}, extra = {}) => ({ id, type, x: 0, y: 0, data, ...extra });
const e = (from, out, to) => ({ id: `${from}.${out}`, from, out, to });
const collections = [{ _id: 'c', info: { name: 'Shop' }, item: [{ name: 'Folder', item: [
  { id: 'login', name: 'Login', request: { method: 'POST', url: { raw: 'https://api.test/login?token=abc123def&u={{user}}' } } },
] }, { id: 'sql', name: 'Rows', request: { requestType: 'postgres', url: '' } }] }];
const environments = [{ _id: 'e1', name: 'Dev', values: [{ key: 'pin', value: 'tr0ub4dor & <3', secret: true }] }];
const sub = { id: 'f2', name: 'Pay', description: '# Pays\n\nthe **order**', version: 1, nodes: [n('s', 'start', { inputs: [{ name: 'order', value: '' }] })], edges: [] };
const flow = {
  id: 'f1', name: 'Checkout', version: 1, description: 'Buys **one** thing.\n\n<script>alert(1)</script>',
  nodes: [
    n('s', 'start', { inputs: [{ name: 'user', value: 'ada', description: 'Who buys' }, { name: 'password', value: 'hunter2hunter2' }], environmentId: 'e1' }),
    n('a', 'request', { collectionId: 'c', requestId: 'login', name: 'Login', retries: 2, retryDelay: 500 }, { note: 'Signs in' }),
    n('v', 'variable', { name: 'token', mode: 'response', path: 'data.token', from: 'a' }),
    n('w', 'variable', { name: 'api_key', mode: 'value', value: 'LITERAL-KEY-1' }),
    n('q', 'condition', { match: 'any', rules: [{ on: 'variable', name: 'user', op: 'equals', value: 'ada' }, { on: 'response', from: 'a', assertion: { type: 'status', op: 'equals', value: '200' } }] }),
    n('l', 'loop', { mode: 'list', from: 'a', path: 'ids', max: 5, together: 2 }),
    n('p', 'flow', { flowId: 'f2', name: 'Pay', inputs: [{ name: 'order', value: '{{item}}' }] }),
    n('o', 'end', { status: 'success', message: 'done', values: [{ name: 'total', value: '{{total}}', description: 'Paid' }] }),
    n('x', 'delay', { ms: 1500 }, { label: 'Alone' }),
  ],
  edges: [e('s', 'next', 'a'), e('a', 'success', 'v'), e('v', 'next', 'w'), e('w', 'next', 'q'), e('q', 'true', 'l'), e('l', 'each', 'p'), e('l', 'done', 'o'), e('q', 'false', 'o')],
};
const context = { collections, environments, flows: [flow, sub] };
const make = (format, f = flow, options = {}) => generateFlowDocs(f, context, { format, secretValues: workspaceSecrets(context), ...options });

test('flow docs: the steps in sentences, in the order they are read, and what the flow uses', () => {
  const { content, extension, mimeType, warnings } = make('markdown');
  assert.deepEqual([extension, mimeType], ['md', 'text/markdown']);
  for (const wanted of [
    /^# Checkout\n\nBuys \*\*one\*\* thing\./, /## Inputs\n\n\| Name \| Default value \| Description \|/, /\| user \| ada \| Who buys \|/,
    /\| total \| {{total}} \| Paid \| 8\. End \|/, /### 2\. Login\n\n> Signs in\n\nSends `POST https:\/\/api\.test\/login\?token=<redacted>&u={{user}}` \("Login" of the collection "Shop"\)\. When it fails, it is sent again up to 2 times, 0\.5 s apart\./,
    /failure → the flow fails/, /Sets `{{token}}` to `data\.token` in the response of \*\*2\. Login\*\*\./, /Checks that one of these is true:\n\n- `{{user}}` equals "ada"\n- Status is 200, in the response of \*\*2\. Login\*\*/,
    /for each item of `ids` in the response of \*\*2\. Login\*\*, 5 turns at most, 2 at the same time/, /### 7\. Pay\n\nRuns the flow "Pay" with these values:/, /Ends the flow as a success: done/,
    /These blocks do not run: Alone\./, /\| Login \| POST https:\/\/api\.test/, /\| Pay \| Pays the order \| 7\. Pay \|/, /## Environment\n\nDev/,
    /```mermaid\nflowchart LR\n {2}n1\(\["1 · Start"\]\)\n/, /n1 --> n2\n {2}n2 -->\|success\| n3/, /n6 -->\|each item\| n7/,
  ]) assert.match(content, wanted);
  assert.doesNotMatch(content, /hunter2|LITERAL-KEY|<script/);
  assert.match(warnings.join('\n'), /"Alone" is not linked to the start/);
  const html = make('html').content;
  assert.match(html, /<figure class="flow"/);
  assert.match(html, /<a href="#s2">2\. Login<\/a>/);
  assert.match(html, /<section class="req" id="s7">/);
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /hunter2|LITERAL-KEY|<script/);
  assert.match(make('html', flow, { includeCredentials: true }).content, /hunter2hunter2/);
  assert.throws(() => make('openapi'), /Unsupported format/);
  assert.throws(() => make('html', { ...flow, version: 9 }), /newer version/);
});

test('flow docs: a secret of the workspace is masked wherever it is copied, even with the credentials', () => {
  const secret = 'tr0ub4dor & <3';
  const copied = { ...flow, name: `N ${secret}`, description: `${'d'.repeat(9990)} ${secret} end`, nodes: [n('s', 'start', { inputs: [{ name: 'x', value: `a${encodeURIComponent(secret)}`, description: secret }] }, { note: secret, label: secret }), n('d', 'end', { message: secret, values: [{ name: 'y', value: JSON.stringify({ a: secret }) }] })], edges: [e('s', 'next', 'd')] };
  for (const format of ['html', 'markdown']) for (const includeCredentials of [false, true]) {
    const { content } = make(format, copied, { includeCredentials });
    assert.doesNotMatch(content, /tr0ub/);
    assert.match(content, /••••••/);
  }
});

test('flow docs: untrusted texts stay texts, and odd flows are drawn', () => {
  const bad = '"]) --> x\n```\n<img src=x onerror=alert(1)> | `a` #quot; </svg><script>';
  const nodes = [n('s', 'start', { inputs: [{ name: 'i', value: bad, description: bad }] }, { label: bad, note: bad }), n('c', 'variable', { name: 'v', value: bad }, { x: 1e6, y: -1e6, label: 'far' }), n('z', 'parallel', { branches: 8 })];
  const f = { id: 'x', name: bad, version: 1, nodes, edges: [e('s', 'next', 'c'), e('c', 'next', 'c')] };
  const html = make('html', f).content;
  assert.equal((html.match(/<\/svg>/g) || []).length, 1);
  assert.doesNotMatch(html, /<script|<img/);
  const [, width] = html.match(/viewBox="0 0 (\d+) /);
  assert.ok(Number(width) < 2000, width);
  const md = make('markdown', f).content;
  const drawn = md.slice(md.indexOf('```mermaid'), md.indexOf('```', md.indexOf('```mermaid') + 5));
  assert.equal(drawn.split('\n').length, 2 + 3 + 2 + 1);
  assert.doesNotMatch(drawn, /<|--> x/);
  assert.match(make('markdown', { id: 'y', name: 'Empty', version: 1, nodes: [], edges: [] }).content, /^# Empty\n$/);
  assert.match(make('html', { id: 'y', name: 'Empty', version: 1, nodes: [], edges: [] }).content, /<h1>Empty<\/h1>/);
  assert.match(generateFlowDocs(flow, {}, { format: 'markdown' }).content, /a request that is not in this workspace/);
});

test('flow docs: a description is a text, not a URL; a password goes before a text is cut', () => {
  const only = (more, nodes = [n('s', 'start')], edges = []) => ({ id: 'd', name: 'D', version: 1, nodes, edges, ...more });
  const prose = '# Login\n\nGets a token. Succeeds when status = 200.\n\n## Then\n\nPays the order?  key = value';
  assert.match(make('markdown', only({ description: prose })).content, /status = 200\.\n\n## Then\n\nPays the order\?  key = value/);
  assert.match(make('markdown', only({ description: 'Sign in & get a token = ok, then pay' })).content, /Sign in &amp; get a token = ok, then pay/);
  assert.doesNotMatch(make('markdown', only({ description: 'user=a&password=hunter2hunter2' })).content, /hunter2/);
  const url = 'https://ada:hunter2hunter2@api.test/x';
  const padded = (max) => `${'w '.repeat(Math.ceil(max / 2)).slice(0, max - url.indexOf('@'))}${url}`;
  const cut = only({}, [n('s', 'start', {}, { note: padded(2000) }), n('p', 'flow', { flowId: 'x' }), n('e', 'end', { message: padded(500) })], [e('s', 'next', 'p'), e('p', 'success', 'e')]);
  const inner = only({ id: 'x', description: padded(160) });
  assert.doesNotMatch(generateFlowDocs(cut, { flows: [cut, inner] }, { format: 'markdown' }).content, /hunter2/);
  assert.doesNotMatch(make('markdown', only({}, [n('s', 'start'), n('e', 'end', { message: '{"password":"hunter2hunter2"}' })], [e('s', 'next', 'e')])).content, /hunter2/);
  const secret = 'p@ss word/1-x';
  const doc = generateFlowDocs(only({}, [n('s', 'start'), n('a', 'request', { collectionId: 'c', requestId: 'r' })], [e('s', 'next', 'a')]), { collections: [{ _id: 'c', info: { name: 'C' }, item: [{ id: 'r', name: 'R', request: { method: 'GET', url: `https://api.test/find/${encodeURI(secret)}/a` } }] }] }, { format: 'markdown', secretValues: [secret] });
  assert.match(doc.content, /find\/••••••\/a/);
});

test('flow docs: a block that is gone, a branch that fails, a check of a type, an open fence', () => {
  const rules = [{ on: 'response', from: 'gone', assertion: { type: 'json', path: 'data.token', op: 'type', value: 'string' } }, { on: 'variable', name: 'token', op: 'length-gt', value: '10' }, { on: 'variable', name: 'token', op: 'equals', value: 'abc-123-xyz' }];
  const f = { id: 'g', name: 'G', version: 1, description: 'Example:\n````\ncurl x\n```', nodes: [n('s', 'start'), n('p', 'parallel', { branches: 2 }), n('a', 'request', { collectionId: 'c', requestId: 'login' }), n('q', 'condition', { rules }), n('z', 'request', { collectionId: 'c', requestId: 'login' })], edges: [e('s', 'next', 'p'), e('p', 'b1', 'a'), e('p', 'done', 'q'), e('q', 'true', 'z')] };
  const { content } = make('markdown', f);
  assert.match(content, /JSON data\.token is a string, in the response of a block that is no longer there/);
  assert.match(content, /has length &gt; 10/);
  assert.doesNotMatch(content, /undefined|abc-123/);
  assert.match(content, /### 3\. Request[\s\S]*?failure → the branch fails[\s\S]*### 5\. Request[\s\S]*?failure → the flow fails/);
  assert.match(content, /```\n````\n\n```mermaid/);
  assert.match(make('html', f).content, /in the response of a block that is no longer there/);
});

test('flow docs: a Wait until block', () => {
  const rules = [{ on: 'response', from: '', assertion: { type: 'json', path: 'state', op: 'equals', value: 'done' } }];
  const f = { id: 'w', name: 'W', version: 1, nodes: [n('s', 'start'), n('w', 'wait', { collectionId: 'c', requestId: 'login', rules, interval: 2000, timeout: 60000 })], edges: [e('s', 'next', 'w')] };
  const { content } = make('markdown', f);
  assert.match(content, /\("Login" of the collection "Shop"\)\. It is sent every 2 s, for 60 s at most, until this is true:\n\n- JSON state equals "done"\n\nThen:\n\n- timeout → the flow fails\n- failure → the flow fails/);
  assert.match(content, /\| Login \| POST/);
});

test('flow docs: a query or a form in a sentence, fences of every kind, a branch that goes back', () => {
  const { redactSentence } = require('../src/docs/flow-text');
  for (const text of ['GET /login?ids=1,2&token=abc123def failed', 'GET /login?name=a b&token=abc123def', 'ada:hunt,abc123def@api.test/x is down', 'see /x#token=abc123def now']) assert.doesNotMatch(redactSentence(text), /abc123def/, text);
  assert.equal(redactSentence('# Is token = 5 ? yes'), '# Is token = 5 ? yes');
  const only = (more, nodes = [n('s', 'start')], edges = []) => ({ id: 'd', name: 'D', version: 1, nodes, edges, ...more });
  const md = (description) => make('markdown', only({ description })).content;
  assert.match(md('Log in with user=ada&password=hunter2hunter2 then pay'), /user=ada&amp;password=&lt;redacted&gt; then pay/);
  for (const [text, before] of [['```npm start``` runs the app', '```npm start``` runs the app'], ['- ```\n  code\n  ```', '  ```'], ['- ```\n  code', '  ```'], ['~~~\ncode', '~~~']]) assert.ok(md(text).includes(`${before}\n\n\`\`\`mermaid`), md(text));
  for (const text of ['```npm start``` x\n\n<script>1</script>', '- ```\n  a\n\nb <script>1</script>', '``` <script>1</script>`', 'a `b\nc` <script>1</script> `', '\\`<script>1</script>`', '> ```\n> a\n\n<script>1</script>']) assert.doesNotMatch(md(text), /<script/, text);
  assert.match(md('```\n<b>kept</b>\n```'), /<b>kept/);
  const f = only({}, [n('s', 'start'), n('p', 'parallel', { branches: 2 }), n('a', 'delay', { ms: 1 }), n('z', 'request', { collectionId: 'c', requestId: 'login' })], [e('s', 'next', 'p'), e('p', 'b1', 'a'), e('a', 'next', 'p'), e('p', 'done', 'z')]);
  assert.doesNotMatch(make('markdown', f).content, /the branch fails/);
});

test('flow docs: a code of a list is not changed, a credential in a sentence, one the flow repeats', () => {
  const only = (more, nodes = [n('s', 'start')], edges = []) => ({ id: 'd', name: 'D', version: 1, nodes, edges, ...more });
  const md = (description) => make('markdown', only({ description })).content;
  const list = '1. ```\n   npm i && a > b\n   ```\n2. ```\n   npm start\n   ```';
  assert.ok(md(list).includes(`${list}\n\n\`\`\`mermaid`), md(list));
  assert.ok(md('- a\n\n  ```\n  x').includes('  x\n  ```\n\n```mermaid'));
  assert.doesNotMatch(md('Header X-Api-Key: abcdef123456, password: hunter2hunter2, **token** = "abc123def"'), /abcdef|hunter2|abc123/);
  assert.match(md('The token: see the wiki. A password = something secret. status: 200000'), /The token: see the wiki\. A password = something secret\. status: 200000/);
  const two = md('See https://docs.test/x. The database is ada:hunter2hunter2@db.test/x now, http://localhost:3000/users/ada@example.com too.');
  assert.match(two, /https:\/\/docs\.test\/x\. The database is &lt;redacted&gt;@db\.test\/x now, http:\/\/localhost:3000\/users\/ada@example\.com too/);
  assert.match(md('Set `api_key=abc123def` in the header, then **pay** with `POST /pay`.'), /Set `api_key=<redacted>` in the header, then \*\*pay\*\* with `POST \/pay`\./);
  const f = only({}, [n('s', 'start', { inputs: [{ name: 'password', value: 'hunter2hunter2' }] }, { note: 'uses hunter2hunter2' }), n('v', 'variable', { name: 'login', mode: 'value', value: 'ada/hunter2hunter2' })], [e('s', 'next', 'v')]);
  assert.doesNotMatch(make('markdown', f).content, /hunter2/);
  assert.match(generateFlowDocs(f, {}, { format: 'markdown', includeCredentials: true }).content, /ada\/hunter2hunter2/);
});

test('flow docs: fences that are not sure, credentials of every kind, long texts, a branch that goes back', () => {
  const { redactSentence } = require('../src/docs/flow-text');
  const { workspaceSecrets } = require('../src/flow-model');
  const only = (more, nodes = [n('s', 'start')], edges = []) => ({ id: 'd', name: 'D', version: 1, nodes, edges, ...more });
  const md = (description, more = {}) => make('markdown', only({ description, ...more })).content;
  const tag = '<script>1</script>';
  for (const text of [`  \`\`\`\ncode\n\`\`\`\n${tag}`, `para\n2. \`\`\`\n   ${tag}`, `| a | b |\n|---|---|\n| \` ${tag} | \` |`, `\`\`\`\nfoo\r\`\`\`\r${tag}`, `\`\`\`\n\`\`\`\u00a0\n\`\`\`\n${tag}`, `> \`\`\`\n${tag}`, `- a\n\n  \`\`\`\n${tag}`]) assert.doesNotMatch(md(text), /<script/, JSON.stringify(text));
  assert.ok(md('  ```\ncode\n```').includes('code\n```\n\n```mermaid'));
  for (const text of ['username=ada password=hunter2hunter2', 'user=ada\npassword=hunter2hunter2', 'password=hunter2hunter2 x']) assert.doesNotMatch(md(text), /hunter2/, text);
  assert.doesNotMatch(md('', { name: `${'n '.repeat(50)} https://ada:hunter2hunter2@api.test` }), /hunter2/);
  assert.doesNotMatch(redactSentence('GET /login?password=ab,cd12345 failed'), /cd12345/);
  const secrets = workspaceSecrets({ environments: [{ values: [{ key: 't', value: 'typedsecret1', type: 'secret' }, { key: 'pin', value: 12345678, secret: true }, { key: 'no', value: 'shown', type: 'secret', secret: false }] }] });
  assert.deepEqual([...secrets], ['typedsecret1', '12345678']);
  assert.equal(make('markdown', only({ name: 'Login password=hunter2hunter2' })).title, 'Login password=<redacted>');
  const from = Date.now();
  md(`a b ${'x'.repeat(200000)}`);
  make('markdown', only({}, [n('s', 'start', { inputs: Array.from({ length: 50 }, (_, i) => ({ name: `i${i}`, value: `a b ${'x'.repeat(19000)}` })) })]));
  assert.ok(Date.now() - from < 3000);
  const back = (edges) => make('markdown', only({}, [n('s', 'start'), n('l', 'loop', { mode: 'count', count: '2' }), n('p', 'parallel', { branches: 2 }), n('a', 'request', { collectionId: 'c', requestId: 'login' }), n('z', 'request', { collectionId: 'c', requestId: 'login' })], edges)).content;
  assert.match(back([e('s', 'next', 'p'), e('p', 'b1', 'a'), e('a', 'success', 'p'), e('p', 'done', 'z')]), /### 3\. Request[\s\S]*?the branch fails[\s\S]*### 4\. Request[\s\S]*?the flow fails/);
  assert.equal(back([e('s', 'next', 'l'), e('l', 'each', 'p'), e('p', 'b1', 'a'), e('a', 'success', 'l'), e('l', 'done', 'z')]).match(/the branch fails/g).length, 1);
});

test('flow docs: what is not a credential stays, what is one goes, wherever it is written', () => {
  const { redactSentence } = require('../src/docs/flow-text');
  for (const t of ['Calls https://api.test/sessions?page=2 first', 'See [login](https://auth.test/?lang=fr)', '{{user}} signs in. The token: see the wiki for how to get it.', 'Say "hello": then the password: ask your admin please', 'sort_key=orders', 'a && b > c', '[see](x) the token: later'])
    assert.equal(redactSentence(t), t);
  for (const t of ['jdbc:postgresql://ada:hunter2hunter2@db.test/x is the base', 'jdbc:mysql://h/db?password=hunter2hunter2 now', '"URL:https://ada:hunter2hunter2@h/x"', 'The db (ada:hunter2hunter2@db.test) x', 'DB=ada:hunter2hunter2@db.test', 'DB=https://ada:hunter2hunter2@db.test,https://b:hunter2hunter2@c', 'https://h/?password=ab,hunter2 x', 'Bearer hunter2hunter2', 'a {"password": "hunter2 \\" hunter2", "pin": 123456} b', '{"a":{"token":"hunter2hunter2"}}', '[{"token":"{{x}} hunter2"}]'])
    assert.doesNotMatch(redactSentence(t), /hunter2|123456/, t);
  const from = Date.now();
  for (const c of ['"', '"a":"', 'a=', '&', '(', '[', '{', '{{', '//', 'a:', 'Basic ', '`', '=', '*', '\\', '"a":"\\']) redactSentence(c.repeat(Math.ceil(25000 / c.length)));
  assert.ok(Date.now() - from < 3000);
  const only = (more, nodes = [n('s', 'start')], edges = []) => ({ id: 'd', name: 'D', version: 1, nodes, edges, ...more });
  const pay = only({ id: 'pay', name: 'Pay token=hunter2hunter2', description: 'Signs in with hunter3hunter3' }, [n('s', 'start', { inputs: [{ name: 'password', value: 'hunter3hunter3' }] })]);
  const rules = [{ on: 'response', from: '', assertion: { type: 'json', path: 'error.code', op: 'equals', value: 'NOT_FOUND' } }, { on: 'variable', name: 'status_code', op: 'equals', value: '200' }];
  const f = only({ description: 'Lists the orders' }, [n('s', 'start', { inputs: [{ name: 'sort_key', value: 'orders' }] }), n('p', 'flow', { flowId: 'pay' }), n('a', 'request', { collectionId: 'c', requestId: 'r' }, { label: '![x](http://evil.test/a.png)' }), n('q', 'condition', { rules })], [e('s', 'next', 'p'), e('p', 'success', 'a'), e('a', 'success', 'q')]);
  const { content } = generateFlowDocs(f, { flows: [f, pay], collections: [{ _id: 'c', info: { name: 'C' }, item: [{ id: 'r', name: 'Login password=hunter2hunter2', request: { method: 'GET', url: 'https://h/x' } }] }] }, { format: 'markdown' });
  assert.doesNotMatch(content, /hunter[23]|!\[/);
  assert.match(content, /Lists the orders[\s\S]*error\.code equals "NOT&#95;FOUND"|error\.code equals "NOT_FOUND"/);
  assert.match(content, /equals "200"/);
});

test('flow docs: a variable is one word, a plain word is not masked everywhere, the links are apart from the rules', () => {
  const { redactSentence } = require('../src/docs/flow-text');
  for (const t of ['Bearer {{access token}}', 'https://h/x?token={{my token}}&a=1', 'password: {{a b}}', 'token: {{a}}.{{b}}', 'curl -u {{user}}:{{my pass}} x', '--password {{my pass}} x', 'Authorization: Token {{t}}', '{{__v0__}} {{__v7__}}', 'mkdir -p a, --page 2'])
    assert.equal(redactSentence(t), t);
  for (const t of ['password: {{x}}hunter2hunter2', 'Authorization: Token hunter2', 'curl -u ada:hunter2hunter2 https://h/x', '--password hunter2hunter2', "-u 'ada:hunter2'"]) assert.doesNotMatch(redactSentence(t), /hunter2/, t);
  const f = { id: 'd', name: 'D', version: 1, description: 'Lists the customers. Needs a password.', nodes: [n('s', 'start', { inputs: [{ name: 'password', value: 'password' }, { name: 'key', value: 'customers' }] }), n('q', 'condition', { rules: [{ on: 'variable', name: 'password', op: 'exists' }] }), n('z', 'end')], edges: [e('s', 'next', 'q'), e('q', 'true', 'z')] };
  const { content } = make('markdown', f);
  assert.match(content, /Lists the customers\. Needs a password\.[\s\S]*exists\n\nThen:\n\n- true → 3\. End/);
  assert.match(content, /\| password \| &lt;redacted&gt; \|/);
});

test('flow docs: the cases of a switch, whose names cannot add anything to the page', () => {
  const cases = [{ id: 'c1', op: 'equals', value: 'hunter2hunter2' }, { id: 'c2', op: 'gt', value: '5', name: '<img src=x> |"]; click n1 "javascript:alert(1)"' }, { id: 'c3', op: 'contains', value: 'z' }];
  const f = { ...flow, nodes: [n('s', 'start'), n('w', 'switch', { value: '{{password}}', cases }), n('y', 'end'), n('z', 'end')], edges: [e('s', 'next', 'w'), e('w', 'c2', 'y'), e('w', 'other', 'z')] };
  const md = make('markdown', f).content;
  assert.match(md, /Takes the way of the first case that is true for `{{password}}`, or “other”:\n\n- equals "[^"]*"\n- /);
  assert.match(md, /- contains "[^"]*"\n\nThen:/);
  assert.match(md, /n2 -->\|"[^"\n]*"\| n3\n {2}n2 -->\|other\| n4/);
  const html = make('html', f).content;
  assert.match(html, />other<\/text>/);
  for (const out of [md, html]) assert.doesNotMatch(out, /hunter2|<img/);
});

test('flow docs: the cleanup comes last, and a failure in it does not stop it', () => {
  const f = { ...flow, nodes: [n('k', 'cleanup'), n('b', 'request', { collectionId: 'c', requestId: 'login', name: 'Login' }), n('s', 'start'), n('d', 'delay', { ms: 5 })], edges: [e('s', 'next', 'd'), e('k', 'next', 'b')] };
  const { content, warnings } = make('markdown', f);
  assert.match(content, /### 1\. Start[\s\S]*### 2\. Delay[\s\S]*### 3\. Cleanup\n\nWhat comes next runs when the flow is over[\s\S]*### 4\. Login[\s\S]*failure → the cleanup goes on/);
  assert.deepEqual(warnings, []);
  assert.match(make('html', f).content, /id="s3"/);
  // one that has lost its Start
  assert.match(make('markdown', { ...f, nodes: f.nodes.filter((x) => x.id !== 's'), edges: f.edges.slice(1) }).content, /### 1\. Cleanup/);
});

test('flow docs: an AI block says what it sends and keeps, not its message', () => {
  const f = (data) => ({ id: 'f3', name: 'Sort', version: 1, nodes: [n('s', 'start'), n('i', 'ai', { name: 'kind', prompt: 'my long message', ...data })], edges: [e('s', 'next', 'i')] });
  const live = make('markdown', f({ attach: true, path: 'title', output: 'json', fields: [{ name: 'a' }, { name: 'b' }] })).content;
  assert.match(live, /Sends a message to the AI, with `title` in the last response, and keeps its answer in `\{\{kind\}\}`, with these fields: `a`, `b`\./);
  assert.ok(!live.includes('my long message'));
  assert.match(make('markdown', f({ mode: 'saved', saved: 'x' })).content, /Uses a saved answer of the AI, kept in `\{\{kind\}\}`\./);
  assert.match(make('html', f({})).content, /AI/);
});
