import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import type { CollectionItem } from '../types';
import { validatePostmanCollection } from './postmanValidator';
import {
  analyzeDocs, buildCollection, dedupeItems, endpointKey, endpointsToItems, extractCurl, extractOpenApi, flattenRequests, htmlToText,
  itemKey, looksLikeHtml, MAX_INPUT_CHARS, MAX_SECTIONS, MAX_SENT_CHARS, proposeEnvironment, protectSecrets, referencedVariables, sectionChars, splitSections,
} from './smartImport';

const TOKEN = 'abcdef1234567890abcdef1234567890';
const PASS = 'hunter2-Secret!';

const CURLS = `
# Examples

$ curl -X POST https://api.shop.test/v1/orders \\
  -H 'Authorization: Bearer ${TOKEN}' \\
  -H 'Content-Type: application/json' \\
  -d '{"sku": "A1", "qty": 2}'

curl https://api.shop.test/v1/orders/42 -H "X-API-Key: ${TOKEN}"

curl -u alice:${PASS} https://api.shop.test/v1/me

curl "https://api.shop.test/v1/search?q=shoes&api_key=${TOKEN}"

curl -X PUT https://api.shop.test/v1/orders/7 -H 'Content-Type: application/json' -d '{
  "status": "shipped"
}'
`;

const SPEC_YAML = `openapi: 3.0.0
info:
  title: Shop
  version: 1.0.0
paths:
  /products:
    get:
      summary: List products
      tags: [Products]
  /products/{id}:
    get:
      summary: Get a product
      tags: [Products]
`;

const PROSE = `# Shop API

Welcome to the shop API. This text documents the endpoints in plain language so a person can read it.

## Customers

GET /v1/customers lists customers. POST /v1/customers creates one; the body has name and email fields.
`;

describe('protectSecrets', () => {
  it('replaces credentials by variables and keeps the values locally', () => {
    const { text, variables } = protectSecrets(CURLS);
    for (const leaked of [TOKEN, PASS, 'alice']) expect(text).not.toContain(leaked);
    expect(text).toContain('Authorization: Bearer {{token}}');
    expect(text).toContain('X-API-Key: {{apiKey}}');
    expect(text).toContain('-u {{username}}:{{password}}');
    expect(text).toContain('api_key={{api_key}}');
    const byName = Object.fromEntries(variables.map(v => [v.name, v]));
    expect(byName.token).toMatchObject({ value: TOKEN, secret: true });
    expect(byName.password).toMatchObject({ value: PASS, secret: true });
  });

  it('handles quoted and bare key/value pairs, URL credentials, cookies and token shapes', () => {
    const src = [
      '{"user": "bob", "password": "p4ss word!", "client_secret": "s3cr3t-xyz"}',
      'password=abcd1234&grant_type=password',
      'access_token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdefghijk',
      'curl https://admin:topsecret@api.test/x',
      "Cookie: session=abc123def456; theme=dark",
      'key ghp_abcdefghijklmnopqrstuvwxyz0123456789 and AKIAABCDEFGHIJKLMNOP',
    ].join('\n');
    const { text } = protectSecrets(src);
    for (const leaked of ['p4ss word!', 's3cr3t-xyz', 'abcd1234', 'eyJhbGci', 'topsecret', 'abc123def456', 'ghp_abcdef', 'AKIAABCDEFGHIJKLMNOP']) expect(text, leaked).not.toContain(leaked);
    expect(text).toContain('"user": "bob"');
    expect(text).toContain('grant_type=password');
  });

  it('covers Authorization and Cookie in every written form: quoted, JSON/JS keys, any scheme, Digest', () => {
    const forms: Array<[string, string]> = [
      ['{"Authorization": "Bearer SECRETAAA1111bbbb"}', 'SECRETAAA1111bbbb'],
      ["{'Authorization': 'Bearer SECRETBBB2222cccc'}", 'SECRETBBB2222cccc'],
      ['headers: { "authorization": "Token SECRETCCC3333dddd" }', 'SECRETCCC3333dddd'],
      ['Authorization: "Negotiate SECRETDDD4444eeee"', 'SECRETDDD4444eeee'],
      ['Authorization: NTLM SECRETEEE5555ffff', 'SECRETEEE5555ffff'],
      ['Authorization: Digest username="u", realm="r", nonce="SECRETFFF6666gggg", response="SECRETGGG7777hhhh"', 'SECRETGGG7777hhhh'],
      ["curl -H 'Authorization: Basic SECRETHHH8888iiii' https://x.test", 'SECRETHHH8888iiii'],
      ['curl -H "Authorization: Bearer SECRETIII9999jjjj" https://x.test', 'SECRETIII9999jjjj'],
      ['{"Authorization": "Digest response=\\"SECRETJJJ0000kkkk\\", nonce=\\"n\\""}', 'SECRETJJJ0000kkkk'],
      ['{"Proxy-Authorization": "Basic SECRETKKK1212llll"}', 'SECRETKKK1212llll'],
      ['{"Cookie": "sid=SECRETLLL3434mmmm; a=b"}', 'SECRETLLL3434mmmm'],
      ["'Set-Cookie': 'sid=SECRETMMM5656nnnn'", 'SECRETMMM5656nnnn'],
    ];
    for (const [src, secret] of forms) {
      const { text, variables } = protectSecrets(src);
      expect(text, src).not.toContain(secret);
      expect(variables.some(v => v.value.includes(secret) && v.secret), src).toBe(true);
    }
    expect(protectSecrets('{"Authorization": "Bearer SECRETAAA1111bbbb"}').text).toBe('{"Authorization": "Bearer {{token}}"}');
    expect(protectSecrets('Authorization: Bearer {{token}}').variables).toEqual([]);
  });

  it('covers Markdown, table, "=" and prose forms of the header name', () => {
    const forms: Array<[string, string]> = [
      ['**Authorization**: Bearer MDSECRET1111aaaa', 'MDSECRET1111aaaa'],
      ['* `Authorization`: `Bearer MDSECRET2222bbbb`', 'MDSECRET2222bbbb'],
      ['__Authorization__: Bearer MDSECRET3333cccc', 'MDSECRET3333cccc'],
      ['Authorization = Bearer MDSECRET4444dddd', 'MDSECRET4444dddd'],
      ['| Authorization | Bearer MDSECRET5555eeee |', 'MDSECRET5555eeee'],
      ['| `Authorization` | `Basic MDSECRET6666ffff` | required |', 'MDSECRET6666ffff'],
      ['Send the header Authorization with value Bearer MDSECRET7777gggg to authenticate.', 'MDSECRET7777gggg'],
      ['The Authorization value is Bearer MDSECRET8888hhhh.', 'MDSECRET8888hhhh'],
      ['**Cookie**: sid=MDSECRET9999iiii; a=b', 'MDSECRET9999iiii'],
      ['| Cookie | sid=MDSECRET0000jjjj |', 'MDSECRET0000jjjj'],
    ];
    for (const [src, secret] of forms) {
      const { text, variables } = protectSecrets(src);
      expect(text, src).not.toContain(secret);
      expect(variables.some(v => v.value.includes(secret)), src).toBe(true);
    }
    expect(protectSecrets('**Authorization**: Bearer MDSECRET1111aaaa').text).toBe('**Authorization**: Bearer {{token}}');
    expect(protectSecrets('| Authorization | Bearer MDSECRET5555eeee |').text).toBe('| Authorization | Bearer {{token}} |');
  });

  it('a long value is never cut at a cap: nothing of the tail is left', () => {
    const cookie = `session=${'A1b2'.repeat(375)}END-OF-COOKIE`;
    const { text } = protectSecrets(`Cookie: ${cookie}\nnext line`);
    expect(text).not.toContain('END-OF-COOKIE');
    expect(text).not.toMatch(/A1b2A1b2/);
    expect(text.endsWith('\nnext line')).toBe(true);
    const bearer = `Bearer ${'xYz9'.repeat(400)}TAILMARK`;
    expect(protectSecrets(`Authorization: ${bearer}`).text).not.toContain('TAILMARK');
    expect(protectSecrets(`{"Authorization": "${bearer}"}`).text).not.toContain('TAILMARK');
  });

  it('a bare value stops after the credential token: trailing text, templates and comments are untouched', () => {
    expect(protectSecrets('Authorization: Bearer abcDEF123456 # the token\nnext').text).toBe('Authorization: Bearer {{token}} # the token\nnext');
    expect(protectSecrets('Authorization: Bearer abcDEF123456, then retry the call').text).toBe('Authorization: Bearer {{token}}, then retry the call');
    expect(protectSecrets('Authorization: Bearer abcDEF123456 for admins').text).toBe('Authorization: Bearer {{token}} for admins');
    expect(protectSecrets('const h = `Authorization: Bearer ${token}`;').text).toBe('const h = `Authorization: Bearer ${token}`;');
    expect(protectSecrets("headers: { Authorization: `Bearer ${token}`, Accept: 'x' }").text).toBe("headers: { Authorization: `Bearer ${token}`, Accept: 'x' }");
    expect(protectSecrets('Authorization: Bearer abcDEF123456&quot; tail').text).toBe('Authorization: Bearer {{token}}&quot; tail');
    // Cookie and Digest keep the whole line.
    expect(protectSecrets('Cookie: a=b; c=d e').text).toBe('Cookie: {{cookie}}');
    expect(protectSecrets('Authorization: Digest username="u", response="r1234567"').text).toBe('Authorization: Digest {{digestAuth}}');
  });

  it('an escaped quote inside a quoted or curl-argument header does not leak the tail', () => {
    for (const src of [
      '{"Authorization": "Bearer abc\\"LEAKTAIL12345"}',
      "curl -H \"Authorization: Bearer abc\\\"LEAKTAIL12345\" https://x.test",
      "{'Authorization': 'Bearer abc\\'LEAKTAIL12345'}",
    ]) expect(protectSecrets(src).text, src).not.toContain('LEAKTAIL12345');
  });

  it('is linear on hostile Markdown-style header input (1M characters)', () => {
    const inputs = ['**Authorization**:'.repeat(55000), '| Authorization |'.repeat(60000), ('`Authorization` `' + 'a'.repeat(30)).repeat(30000), 'Authorization with value '.repeat(40000), 'Cookie: ' + 'x'.repeat(990000), ('Authorization: "' + 'q'.repeat(10)).repeat(60000)];
    const t0 = Date.now();
    for (const i of inputs) protectSecrets(i.slice(0, 1_000_000));
    expect(Date.now() - t0).toBeLessThan(6000);
  });

  it('protects short passwords and values with escaped quotes', () => {
    const cases: Array<[string, string]> = [
      ['{"password":"abc"}', 'abc'],
      ["{'pwd': 'xy'}", 'xy'],
      ['{"client_secret": "pa\\"ss\\"word99"}', 'pa\\"ss\\"word99'],
      ["{'api_key': 'it\\'s-a-KEY-12345'}", "it\\'s-a-KEY-12345"],
    ];
    for (const [src, secret] of cases) {
      const { text } = protectSecrets(src);
      expect(text, src).not.toContain(secret);
      expect(text, src).toContain('{{');
    }
    // A short value under a non-password key is not a credential.
    expect(protectSecrets('{"token": "ab"}').text).toBe('{"token": "ab"}');
  });

  it('turns documentation placeholders into empty, non-secret variables and leaves type words alone', () => {
    const { text, variables } = protectSecrets('Authorization: Bearer <your-token>\nX-API-Key: YOUR_API_KEY\n"token": "string"\ntoken_type: bearer\n"password": "required"');
    expect(text).toContain('Bearer {{token}}');
    expect(text).toContain('X-API-Key: {{apiKey}}');
    expect(variables.every(v => v.value === '' && !v.secret)).toBe(true);
    expect(text).toContain('"token": "string"');
    expect(text).toContain('token_type: bearer');
    expect(text).toContain('"password": "required"');
  });

  it('does not touch what is already a variable, nor ordinary pairs', () => {
    const src = 'Authorization: Bearer {{token}}\n"password": "{{pwd}}"\nname: alice\nkey: color\n"key": "name", "value": "red"';
    const { text, variables } = protectSecrets(src);
    expect(text).toBe(src);
    expect(variables).toEqual([]);
  });

  it('caps the number of variables but still removes every credential from the text', () => {
    const src = Array.from({ length: 700 }, (_, i) => `?token=distinct${String(i).padStart(4, '0')}value`).join(' ');
    const { text, variables } = protectSecrets(src);
    expect(variables.length).toBeLessThanOrEqual(501);
    expect(text).not.toMatch(/distinct\d{4}value/);
    expect(variables.find(v => v.name === 'redacted')).toMatchObject({ value: '', secret: false });
  });

  it('reuses one variable for one value and numbers a different value', () => {
    const { text, variables } = protectSecrets('Authorization: Bearer aaaa1111bbbb2222\nAuthorization: Bearer aaaa1111bbbb2222\nAuthorization: Bearer cccc3333dddd4444');
    expect(text.match(/\{\{token\}\}/g)).toHaveLength(2);
    expect(text).toContain('{{token_2}}');
    expect(variables.map(v => v.name)).toEqual(['token', 'token_2']);
  });

  it('is linear on hostile input', () => {
    const hostile = [
      'a'.repeat(200000), 'password' + ' '.repeat(100000) + ':', ('a:' + ' '.repeat(50)).repeat(5000), 'Authorization:' + ' '.repeat(100000) + 'Bearer',
      '"' + 'password"'.repeat(20000), 'eyJ' + 'a'.repeat(100000), '?token=' + 'x'.repeat(100000), 'http://' + 'a:'.repeat(50000) + '@', '-u ' + 'a'.repeat(100000),
      ('token=' + 'x'.repeat(10) + '&').repeat(20000), 'Cookie:' + 'a=b; '.repeat(40000),
      '"Authorization": "' + 'a'.repeat(100000), 'Authorization:'.repeat(20000), ('"password": "' + 'a\\"').repeat(20000),
      Array.from({ length: 30000 }, (_, i) => `?token=distinct${i}secret`).join(' '),
    ];
    const t0 = Date.now();
    for (const h of hostile) protectSecrets(h);
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});

describe('extractCurl', () => {
  it('parses continuation lines, prompts and multi-line quoted bodies, and removes them from the text', () => {
    const { items, remainder, found } = extractCurl(protectSecrets(CURLS).text);
    expect(found).toBe(5);
    expect(items.map(i => i.name)).toEqual(['POST /v1/orders', 'GET /v1/orders/42', 'GET /v1/me', 'GET /v1/search', 'PUT /v1/orders/7']);
    expect(remainder).not.toMatch(/curl/);
    expect(remainder).toContain('# Examples');
    const post = items[0].request!;
    expect(post.method).toBe('POST');
    expect(post.header!.find(h => h.key === 'Authorization')!.value).toBe('Bearer {{token}}');
    expect(post.body!.raw).toContain('"sku"');
    expect(items[4].request!.body!.raw).toContain('shipped');
    expect(items[2].request!.auth).toMatchObject({ type: 'basic' });
  });

  it('keeps an unparseable command in the text and says so', () => {
    const r = extractCurl('before\ncurl --silent\nafter');
    expect(r.items).toEqual([]);
    expect(r.remainder).toContain('curl --silent');
    expect(r.notes[0]).toMatch(/could not be parsed/);
  });

  it('does not run away on an unbalanced quote or a huge command', () => {
    const t0 = Date.now();
    extractCurl(`curl https://x.test -d '${'{"a":1}\n'.repeat(5000)}`);
    extractCurl('curl ' + "'".repeat(50000));
    extractCurl(('curl https://x.test \\\n').repeat(20000));
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe('worst cases on a million characters (the documented bound)', () => {
  it('curl extraction and the whole analysis stay within a few seconds on hostile 1M inputs', () => {
    const inputs = [
      'curl https://x.test \\\n'.repeat(50000),
      "curl https://x.test -d '\n".repeat(40000),
      ('curl ' + 'a'.repeat(380) + ' \\\n').repeat(2600),
      'curl https://x.test/a\n'.repeat(45000),
    ];
    const t0 = Date.now();
    for (const raw of inputs) { const i = raw.slice(0, MAX_INPUT_CHARS); extractCurl(i); analyzeDocs(i); }
    expect(Date.now() - t0).toBeLessThan(8000);
  });
});

describe('OpenAPI documents with credential-looking property names are never rewritten', () => {
  const spec = {
    openapi: '3.0.0', info: { title: 'Auth', version: '1' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'opaque' } } },
    paths: {
      '/login': { post: { summary: 'Log in', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { username: { type: 'string' }, password: { type: 'string' }, token: { type: 'string' }, secret: { type: 'object' } } } } } }, responses: { '200': { description: 'ok' } } } },
      '/me': { get: { summary: 'Me', responses: { '200': { description: 'ok' } } } },
    },
  };
  const yaml = "openapi: 3.0.0\ninfo: {title: t, version: '1'}\ncomponents:\n  securitySchemes:\n    b: {type: http, scheme: bearer, bearerFormat: opaque}\npaths:\n  /login:\n    post:\n      requestBody:\n        content:\n          application/json:\n            schema:\n              type: object\n              properties:\n                password: {type: string}\n                token: {type: string}\n                secret:\n                  type: string\n      responses:\n        '200': {description: ok}\n  /me:\n    get:\n      responses:\n        '200': {description: ok}\n";
  it('imports every operation from pretty JSON, minified JSON and YAML (flow and block)', () => {
    for (const [label, text] of [['pretty', JSON.stringify(spec, null, 2)], ['minified', JSON.stringify(spec)], ['yaml', yaml], ['fenced', '# Docs\n\n```yaml\n' + yaml + '```\n']] as const) {
      const a = analyzeDocs(text);
      expect(flattenRequests(a.openApiItems).length, label).toBe(2);
      expect(a.variables, label).toEqual([]);
    }
  });
  it('the secret pass itself leaves schema-shaped values alone', () => {
    for (const src of ['"password": {"type":"string"}', 'password: {type: string}', 'token: {type: string}', 'bearerFormat: opaque', 'password: [a, b]', 'secret: |\n  text', 'password: >\n  text', 'password: -']) {
      const { text, variables } = protectSecrets(src);
      expect(text, src).toBe(src);
      expect(variables, src).toEqual([]);
    }
  });
  it('a short quoted password is still protected', () => {
    const { text } = protectSecrets('{"password":"abc"}');
    expect(text).toBe('{"password":"{{password}}"}');
  });
});

describe('extractOpenApi', () => {
  it('parses a whole spec', () => {
    const r = extractOpenApi(SPEC_YAML);
    expect(r.found).toBe(2);
    expect(r.remainder).toBe('');
  });

  it('parses fenced blocks (complete spec and bare paths fragment) and leaves the prose and other code', () => {
    const md = `${PROSE}\n\`\`\`yaml\n${SPEC_YAML}\`\`\`\n\nMore text.\n\n\`\`\`yaml\npaths:\n  /health:\n    get:\n      summary: Health\n\`\`\`\n\n\`\`\`bash\nnpm install\n\`\`\`\n`;
    const r = extractOpenApi(md);
    expect(r.found).toBe(3);
    expect(r.remainder).toContain('Welcome to the shop API');
    expect(r.remainder).toContain('npm install');
    expect(r.remainder).not.toContain('openapi: 3.0.0');
    expect(r.remainder).not.toContain('/health');
  });

  it('parses a JSON paths fragment', () => {
    const md = '```json\n{"paths": {"/ping": {"get": {"summary": "Ping"}}}}\n```';
    expect(extractOpenApi(md).found).toBe(1);
  });

  it('leaves a block that is not a spec in the text', () => {
    const md = '```yaml\nname: my-app\nversion: 1\n```\n';
    const r = extractOpenApi(md);
    expect(r.found).toBe(0);
    expect(r.remainder).toContain('name: my-app');
  });
});

describe('html', () => {
  const HTML = '<html><head><style>body{}</style><script>alert(1)</script></head><body><h2>Orders</h2><p>GET /v1/orders &amp; more</p><pre>curl https://x.test/a</pre><ul><li>one</li></ul></body></html>';
  it('detects HTML and converts it to text with cues, dropping scripts and styles', () => {
    expect(looksLikeHtml(HTML)).toBe(true);
    expect(looksLikeHtml('GET /x')).toBe(false);
    const t = htmlToText(HTML);
    expect(t).toContain('## Orders');
    expect(t).toContain('GET /v1/orders & more');
    expect(t).toContain('curl https://x.test/a');
    expect(t).not.toMatch(/alert|<|body\{/);
  });
  it('script and style blocks are dropped even after characters whose lower-case form is longer (U+0130)', () => {
    const t = htmlToText('<p>İİİİİ</p><script>alert("x")</script><p>GET /v1/users</p>');
    expect(t).toContain('GET /v1/users');
    expect(t).not.toContain('alert');
    expect(t).not.toContain('script');
    const u = htmlToText('<style>p{}</style><p>İİİİİİİİİİ</p><SCRIPT>steal()</SCRIPT><p>POST /v1/orders</p>');
    expect(u).toContain('POST /v1/orders');
    expect(u).not.toContain('steal');
  });

  it('only a real <script>/<style> tag starts a dropped block (<scripture> is kept)', () => {
    const t = htmlToText('<p>x</p><scripture>keep me</scripture><p>y</p><style>p{}</style><stylesheet>and me</stylesheet>');
    expect(t).toContain('keep me');
    expect(t).toContain('and me');
    expect(t).not.toContain('p{}');
  });

  it('decodes named and numeric entities, once, and leaves invalid ones alone', () => {
    expect(htmlToText('<p>a&#39;b &#x27;c&#X27; &#65;&#x42; &lt;x&gt; &amp;amp; &quot;q&quot;</p>')).toBe(`a'b 'c' AB <x> &amp; "q"`);
    expect(htmlToText('<p>&#0; &#xD800; &#1114112; &#12345678; &#x;</p>')).toBe('&#0; &#xD800; &#1114112; &#12345678; &#x;');
  });

  it('is linear on hostile HTML', () => {
    const t0 = Date.now();
    htmlToText('<'.repeat(100000));
    htmlToText('<script>' + 'a'.repeat(100000));
    htmlToText('<p'.repeat(50000));
    htmlToText('<!--' + 'x'.repeat(100000));
    htmlToText('<a '.repeat(30000) + '>');
    htmlToText('<!--'.repeat(40000));
    htmlToText('<'.repeat(300000));
    htmlToText('<p>' + ' '.repeat(200000) + 'x');
    htmlToText('<p>' + '\t'.repeat(200000) + 'x');
    htmlToText('<p>' + ' \t'.repeat(100000) + 'x');
    htmlToText('<a'.repeat(100000));
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe('endpointKey / dedupe', () => {
  it('ignores host, query, parameter names and case', () => {
    const keys = [['GET', 'https://a.test/v1/users/42'], ['get', '{{baseUrl}}/v1/users/:id'], ['GET', '/v1/Users/{uid}?x=1']].map(([m, u]) => endpointKey(m, u));
    expect(new Set(keys).size).toBe(1);
    expect(endpointKey('POST', '/v1/users')).not.toBe(endpointKey('GET', '/v1/users'));
  });
  it('treats long opaque segments and e-mails as values, like the server key', () => {
    expect(endpointKey('GET', 'https://x.test/v1/sessions/a1b2c3d4e5f6g7h8i9j0k1l2m3')).toBe('GET /v1/sessions/:id');
    expect(endpointKey('GET', '/v1/users/john.doe@corp.test/profile')).toBe('GET /v1/users/:id/profile');
    expect(endpointKey('GET', '/v1/authentication-and-authorization')).toBe('GET /v1/authentication-and-authorization');
  });
  const KEY_VECTORS: Array<[string, string, string]> = [["GET", "https://x.test/users/@me", "GET /users/@me"], ["GET", "/users/{id}", "GET /users/:id"], ["GET", "/users/john.doe@corp.test/profile", "GET /users/:id/profile"], ["GET", "/rest/api/2/issue", "GET /rest/api/2/issue"], ["GET", "/rest/api/3/issue", "GET /rest/api/3/issue"], ["GET", "/v2/items/7", "GET /v2/items/:id"], ["GET", "/reports/2023", "GET /reports/2023"], ["GET", "/reports/2024", "GET /reports/2024"], ["GET", "/orders/12345", "GET /orders/:id"], ["GET", "/orders/42", "GET /orders/:id"], ["GET", "/blog/how-to-build-an-api-in-2024-the-complete-guide", "GET /blog/how-to-build-an-api-in-2024-the-complete-guide"], ["GET", "/blog/authentication-and-authorization-2", "GET /blog/authentication-and-authorization-2"], ["GET", "/sessions/a1b2c3d4e5f6g7h8i9j0k1l2m3", "GET /sessions/:id"], ["GET", "/files/123e4567-e89b-12d3-a456-426614174000", "GET /files/:id"], ["GET", "/objects/507f1f77bcf86cd799439011", "GET /objects/:id"], ["POST", "{{baseUrl}}/Users/<id>/[x]/:y?q=1#z", "POST /users/:id/:id/:id"], ["GET", "/a/00000000000000000000000000000001", "GET /a/:id"]];
  it('endpointKey: the documented masking rules, identical to the server vectors', () => {
    for (const [method, url, expected] of KEY_VECTORS) expect(endpointKey(method, url), `${method} ${url}`).toBe(expected);
    expect(endpointKey('GET', '/users/@me')).not.toBe(endpointKey('GET', '/users/{id}'));
    expect(endpointKey('GET', '/rest/api/2/issue')).not.toBe(endpointKey('GET', '/rest/api/3/issue'));
    expect(endpointKey('GET', '/reports/2023')).not.toBe(endpointKey('GET', '/reports/2024'));
  });

  it('client and server keys agree on a large generated corpus', () => {
    const server = createRequire(import.meta.url)('../../../ai/src/import-docs.js') as { endpointKey: (m: string, u: string) => string };
    const parts = ['users', 'api', 'rest', 'v1', 'v2', '2', '42', '123', '2023', '1999', '@me', 'a@b.co', 'x@y', '{id}', ':id', '<id>', '{{id}}', 'a1b2c3d4e5f6g7h8i9j0', 'some-long-slug-name-here', 'REPORTS', '123e4567-e89b-12d3-a456-426614174000', '507f1f77bcf86cd799439011', 'token_ABC123xyz789QWE456r', '12345678901234567890123456789012', ''];
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let i = 0; i < 3000; i++) {
      const segs = Array.from({ length: 1 + rnd(5) }, () => parts[rnd(parts.length)]);
      const prefix = ['', 'https://h.test', '{{baseUrl}}', 'http://localhost:3000'][rnd(4)];
      const url = `${prefix}/${segs.join('/')}${rnd(3) === 0 ? '?q=1' : ''}`;
      const m = ['GET', 'post', 'DELETE'][rnd(3)];
      expect(endpointKey(m, url), url).toBe(server.endpointKey(m, url));
    }
  });

  it('keeps the first of each endpoint, inside folders too', () => {
    const mk = (name: string, url: string, method = 'GET'): CollectionItem => ({ id: name, name, request: { method, url: { raw: url } } } as CollectionItem);
    const a = [mk('curl list', 'https://a.test/v1/users')];
    const b = [{ id: 'f', name: 'F', item: [mk('ai list', '{{baseUrl}}/v1/users'), mk('ai get', '{{baseUrl}}/v1/users/{id}')] } as CollectionItem];
    const r = dedupeItems([a, b]);
    expect(r.removed).toBe(1);
    expect(flattenRequests(r.items).map(x => x.item.name)).toEqual(['curl list', 'ai get']);
    expect(itemKey(a[0])).toBe('GET /v1/users');
  });
  it('is linear on hostile urls', () => {
    const t0 = Date.now();
    for (const u of ['{{' + 'a'.repeat(100000), '/' + 'a/'.repeat(50000), 'http://' + 'a'.repeat(100000)]) endpointKey('GET', u);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('splitSections', () => {
  it('cuts at headings and blank lines, never above the limit, and loses nothing', () => {
    const text = Array.from({ length: 30 }, (_, i) => `## Section ${i}\n${'line of documentation text\n'.repeat(12)}`).join('\n');
    const parts = splitSections(text, 1200);
    expect(parts.length).toBeGreaterThan(5);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(1200);
    expect(parts.filter(p => p.startsWith('## Section')).length).toBeGreaterThan(5);
    expect(parts.join('\n')).toContain('## Section 29');
    expect(parts.join('').replace(/\s/g, '').length).toBe(text.replace(/\s/g, '').length);
  });
  it('hard-splits a single huge line and handles empty text', () => {
    const parts = splitSections('x'.repeat(5000), 1000);
    expect(parts).toHaveLength(5);
    expect(splitSections('', 1000)).toEqual([]);
  });
  it('a context limit too small for any section sends nothing and says why', () => {
    const prose = 'The orders service lets a client create and list orders. '.repeat(40);
    const small = analyzeDocs(prose, 500);
    expect(small.sections).toEqual([]);
    expect(small.notes.join(' ')).toMatch(/context limit.*too small/i);
    const ok = analyzeDocs(prose, 8000);
    expect(ok.sections.length).toBeGreaterThan(0);
    expect(ok.notes.join(' ')).not.toMatch(/too small/i);
  });
  it('the section size follows the context limit', () => {
    expect(sectionChars(8000)).toBe(7200);
    expect(sectionChars(1000)).toBe(0);
    expect(sectionChars(2500)).toBe(600);
    expect(sectionChars(200000)).toBe(60000);
  });
});

describe('analyzeDocs', () => {
  const doc = `${PROSE}\n${CURLS}\n\`\`\`yaml\n${SPEC_YAML}\`\`\`\n`;

  it('extracts deterministically first, replaces secrets before anything is sent, and keeps only the rest for the model', () => {
    const a = analyzeDocs(doc);
    expect(a.curlItems).toHaveLength(5);
    expect(a.openApiItems.length).toBeGreaterThan(0);
    expect(flattenRequests(a.openApiItems)).toHaveLength(2);
    const sent = a.sections.join('\n');
    for (const leaked of [TOKEN, PASS, 'curl ', 'openapi:', '/products']) expect(sent, leaked).not.toContain(leaked);
    expect(sent).toContain('Welcome to the shop API');
    expect(a.variables.map(v => v.name)).toEqual(expect.arrayContaining(['token', 'apiKey', 'username', 'password']));
    expect(JSON.stringify([...a.curlItems, ...a.openApiItems])).not.toContain(TOKEN);
    expect(a.truncated).toBe(false);
    expect(a.sentChars).toBe(a.sections.reduce((n, s) => n + s.length, 0));
  });

  it('sends nothing when the deterministic pass explains everything', () => {
    const a = analyzeDocs(`${CURLS}\n`);
    expect(a.sections).toEqual([]);
    expect(a.remainder).toBe('');
    expect(a.curlItems).toHaveLength(5);
  });

  it('caps what would be sent and says it was truncated', () => {
    const big = Array.from({ length: 3000 }, (_, i) => `## Topic ${i}\nThis topic explains how the endpoint number ${i} behaves in detail, with prose only.\n`).join('\n');
    const a = analyzeDocs(big, 8000);
    expect(a.truncated).toBe(true);
    expect(a.sections.length).toBeLessThanOrEqual(MAX_SECTIONS);
    expect(a.sentChars).toBeLessThanOrEqual(MAX_SENT_CHARS);
    expect(a.remainderChars).toBeGreaterThan(a.sentChars);
  });

  it('converts HTML first and refuses an input above the hard limit', () => {
    const a = analyzeDocs('<html><body><h1>API</h1><p>' + 'The orders endpoint lists orders for a customer. '.repeat(5) + '</p><pre>curl https://x.test/a -H "Authorization: Bearer ' + TOKEN + '"</pre></body></html>');
    expect(a.curlItems).toHaveLength(1);
    expect(JSON.stringify([a.protectedText, a.sections, a.curlItems])).not.toContain(TOKEN);
    expect(a.sections.join('')).not.toMatch(/```\s*```/);
    expect(() => analyzeDocs('x'.repeat(MAX_INPUT_CHARS + 1))).toThrow(/larger than/);
  });
});

describe('from model output to a valid collection', () => {
  const eps = [
    { name: 'List customers', method: 'GET' as const, url: '{{baseUrl}}/v1/customers', folder: 'Customers' },
    { name: 'Create customer', method: 'POST' as const, url: '{{baseUrl}}/v1/customers', folder: 'Customers', headers: [{ key: 'Content-Type', value: 'application/json' }, { key: 'Authorization', value: 'Bearer {{token}}' }], body: { mode: 'raw' as const, language: 'json' as const, raw: '{"name":"x","email":"y@z.test"}' }, description: 'Creates one.' },
    { name: 'Bad', method: 'GET' as const, url: 'javascript:alert(1)' },
    { name: 'Form', method: 'POST' as const, url: '/v1/login', body: { mode: 'urlencoded' as const, urlencoded: [{ key: 'user', value: '{{username}}' }, { key: 'password', value: '{{password}}' }] }, auth: { type: 'bearer' as const, token: 'literal-secret-token' } },
  ];

  it('always yields items that pass the Postman v2.1 validator, with folders', () => {
    const items = endpointsToItems(eps as never);
    const built = buildCollection('Docs', [items], 'col1');
    expect(validatePostmanCollection(built.collection).valid).toBe(true);
    expect(built.rejected).toEqual([]);
    expect(built.count).toBe(4);
    expect(built.collection.item.find(i => i.name === 'Customers')!.item).toHaveLength(2);
    expect(JSON.stringify(built.collection)).not.toContain('literal-secret-token');
  });

  it('rejects a request that does not pass the schema, lists it with the reason, and keeps the rest', () => {
    const good = endpointsToItems(eps.slice(0, 1) as never);
    const broken = { id: 'x', name: 'Broken one', request: { method: 'GET', url: 42, header: 'nope' } } as unknown as CollectionItem;
    const built = buildCollection('Docs', [good, [broken]], 'col2');
    expect(built.rejected).toHaveLength(1);
    expect(built.rejected[0].name).toBe('Broken one');
    expect(built.rejected[0].errors.length).toBeGreaterThan(0);
    expect(built.count).toBe(1);
    expect(validatePostmanCollection(built.collection).valid).toBe(true);
  });

  it('deterministic items win over the model for the same endpoint, and ids are fresh', () => {
    const det = extractCurl('curl https://api.shop.test/v1/customers').items;
    const ai = endpointsToItems(eps.slice(0, 2) as never);
    const built = buildCollection('Docs', [det, ai], 'col3');
    const names = flattenRequests(built.collection.item).map(x => x.item.name);
    expect(names).toContain('GET /v1/customers');
    expect(names).not.toContain('List customers');
    expect(names).toContain('Create customer');
    const ids = flattenRequests(built.collection.item).map(x => x.item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('a collection that fails the whole-collection validation is flagged invalid, and duplicates are counted', () => {
    const det = extractCurl('curl https://api.shop.test/v1/customers').items;
    const ai = endpointsToItems(eps.slice(0, 2) as never);
    const real = buildCollection('Docs', [det, ai], 'col4');
    expect(real.valid).toBe(true);
    expect(real.duplicates).toBe(1);
    const failing = buildCollection('Docs', [det, ai], 'col5', (json) => (((json as { info: { name: string } }).info.name === 'check') ? validatePostmanCollection(json) : { version: '2.1', valid: false, errors: ['boom'] }));
    expect(failing.valid).toBe(false);
    expect(failing.rejected.some(r => r.name === 'collection' && r.errors[0] === 'boom')).toBe(true);
  });

  it('proposes an environment with detected credentials as secrets and any other referenced variable empty', () => {
    const items = endpointsToItems(eps as never);
    const { variables } = protectSecrets('Authorization: Bearer abcdef1234567890abcdef');
    const env = proposeEnvironment(variables, items);
    expect(env.find(v => v.key === 'token')).toMatchObject({ value: 'abcdef1234567890abcdef', secret: true });
    expect(env.find(v => v.key === 'baseUrl')).toMatchObject({ value: '' });
    expect(env.find(v => v.key === 'baseUrl')!.secret).toBeUndefined();
    expect(referencedVariables(items)).toEqual(expect.arrayContaining(['baseUrl', 'token', 'username', 'password']));
  });
});
