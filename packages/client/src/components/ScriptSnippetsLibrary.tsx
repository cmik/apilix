import { useEffect, useRef, useState } from 'react';
import { filterSnippetCategories } from '../utils/snippetFilter';
import { CUSTOM_SNIPPETS_CHANGED, loadCustomSnippets, removeCustomSnippet } from '../utils/customSnippets';

export interface Snippet {
  id: string;
  name: string;
  description: string;
  code: string;
}

interface SnippetCategory {
  label: string;
  snippets: Snippet[];
}

const DATABASE_REQUEST_SNIPPETS: Snippet[] = [
  {
    id: 'db-mysql-query',
    name: 'MySQL Query',
    description: 'Run a MySQL query with positional parameters and store rows',
    code: `const connectionId = apx.environment.get('mysqlConnectionId') ?? 'mysql-connection-id';
apx.db.query(
  connectionId,
  'SELECT id, email FROM users WHERE status = ? LIMIT 20',
  ['active']
).then(result => {
  if (!result.success) throw new Error(result.error || 'MySQL query failed');
  apx.environment.set('mysqlRows', JSON.stringify(result.rows ?? []));
}).catch(err => console.error('Query failed:', err));`,
  },
  {
    id: 'db-postgres-query',
    name: 'PostgreSQL Query',
    description: 'Run a PostgreSQL query using $1 placeholders',
    code: `const connectionId = apx.environment.get('postgresConnectionId') ?? 'postgres-connection-id';
const role = apx.environment.get('role') ?? 'user';

apx.db.query(
  connectionId,
  'SELECT id, username FROM accounts WHERE role = $1 ORDER BY created_at DESC LIMIT 10',
  [role]
).then(result => {
  if (!result.success) throw new Error(result.error || 'PostgreSQL query failed');
  apx.environment.set('postgresRows', JSON.stringify(result.rows ?? []));
}).catch(err => console.error('Query failed:', err));`,
  },
  {
    id: 'db-sqlite-query',
    name: 'SQLite Query',
    description: 'Run a SQLite query and cache the first row id',
    code: `const connectionId = apx.environment.get('sqliteConnectionId') ?? 'sqlite-connection-id';
apx.db.query(
  connectionId,
  'SELECT id, name FROM projects WHERE archived = ? ORDER BY updated_at DESC LIMIT 1',
  [0]
).then(result => {
  if (!result.success) throw new Error(result.error || 'SQLite query failed');
  const first = (result.rows ?? [])[0];
  if (first?.id != null) apx.environment.set('sqliteProjectId', String(first.id));
}).catch(err => console.error('Query failed:', err));`,
  },
  {
    id: 'db-mssql-query',
    name: 'MSSQL Query',
    description: 'Run a Microsoft SQL Server query and store row count',
    code: `const connectionId = apx.environment.get('mssqlConnectionId') ?? 'mssql-connection-id';
apx.db.query(
  connectionId,
  'SELECT TOP 50 id, status FROM jobs WHERE status = ? ORDER BY id DESC',
  ['queued']
).then(result => {
  if (!result.success) throw new Error(result.error || 'MSSQL query failed');
  apx.environment.set('mssqlRowCount', String(result.rowCount ?? 0));
}).catch(err => console.error('Query failed:', err));`,
  },
  {
    id: 'db-oracle-query',
    name: 'Oracle Query',
    description: 'Run an Oracle query and capture a value for downstream requests',
    code: `const connectionId = apx.environment.get('oracleConnectionId') ?? 'oracle-connection-id';
apx.db.query(
  connectionId,
  'SELECT id, status FROM tasks WHERE ROWNUM <= 10'
).then(result => {
  if (!result.success) throw new Error(result.error || 'Oracle query failed');
  const first = (result.rows ?? [])[0];
  if (first?.status != null) apx.environment.set('oracleTaskStatus', String(first.status));
}).catch(err => console.error('Query failed:', err));`,
  },
  {
    id: 'db-cassandra-query',
    name: 'Cassandra CQL',
    description: 'Run a Cassandra CQL statement through apx.db.query',
    code: `const connectionId = apx.environment.get('cassandraConnectionId') ?? 'cassandra-connection-id';
apx.db.query(
  connectionId,
  'SELECT id, email FROM users_by_tenant WHERE tenant_id = ? LIMIT 25',
  [apx.environment.get('tenantId') ?? 'default-tenant']
).then(result => {
  if (!result.success) throw new Error(result.error || 'Cassandra query failed');
  apx.environment.set('cassandraRows', JSON.stringify(result.rows ?? []));
}).catch(err => console.error('Query failed:', err));`,
  },
  {
    id: 'db-mongo-find',
    name: 'MongoDB find',
    description: 'Run a MongoDB find operation and store matched documents',
    code: `const connectionId = apx.environment.get('mongoConnectionId') ?? 'mongo-connection-id';
apx.db.mongoQuery(
  connectionId,
  'find',
  {
    database: apx.environment.get('mongoDatabase') ?? 'app',
    collection: apx.environment.get('mongoCollection') ?? 'users',
    query: { status: 'active' },
  },
  { limit: 20, sort: { createdAt: -1 } }
).then(result => {
  if (!result.success) throw new Error(result.error || 'MongoDB query failed');
  apx.environment.set('mongoDocs', JSON.stringify(result.data ?? []));
}).catch(err => console.error('Query failed:', err));`,
  },
  {
    id: 'db-mongo-update-one',
    name: 'MongoDB updateOne',
    description: 'Update the first document that matches a filter and store how many matched and changed',
    code: `const connectionId = apx.environment.get('mongoConnectionId') ?? 'mongo-connection-id';
// Reset first, so a failed run never leaves the counts of the previous one.
apx.environment.set('mongoMatched', '0');
apx.environment.set('mongoModified', '0');
const result = await apx.db.mongoQuery(
  connectionId,
  'updateOne',
  {
    database: apx.environment.get('mongoDatabase') ?? 'app',
    collection: apx.environment.get('mongoCollection') ?? 'users',
    query: { email: apx.environment.get('userEmail') ?? 'user@example.com' },
    update: { $set: { status: 'verified', verified: true } },
  },
  { upsert: false }
);
// Awaited, so a failed write fails the script instead of being only logged.
if (!result.success) throw new Error(result.error || 'MongoDB updateOne failed');
// result.data: { acknowledged, matchedCount, modifiedCount, upsertedId }
apx.environment.set('mongoMatched', String(result.data?.matchedCount ?? 0));
apx.environment.set('mongoModified', String(result.data?.modifiedCount ?? 0));`,
  },
  {
    id: 'db-mongo-update-many',
    name: 'MongoDB updateMany',
    description: 'Update every document that matches a filter and store how many matched and changed',
    code: `const connectionId = apx.environment.get('mongoConnectionId') ?? 'mongo-connection-id';
// Reset first, so a failed run never leaves the counts of the previous one.
apx.environment.set('mongoMatched', '0');
apx.environment.set('mongoModified', '0');
const result = await apx.db.mongoQuery(
  connectionId,
  'updateMany',
  {
    database: apx.environment.get('mongoDatabase') ?? 'app',
    collection: apx.environment.get('mongoCollection') ?? 'users',
    // An empty filter would match the whole collection: keep it specific.
    query: { status: 'pending', tenantId: apx.environment.get('tenantId') ?? 'default-tenant' },
    update: { $set: { status: 'expired' }, $inc: { updateCount: 1 } },
  }
);
// Awaited, so a failed write fails the script instead of being only logged.
if (!result.success) throw new Error(result.error || 'MongoDB updateMany failed');
// result.data: { acknowledged, matchedCount, modifiedCount, upsertedId }
apx.environment.set('mongoMatched', String(result.data?.matchedCount ?? 0));
apx.environment.set('mongoModified', String(result.data?.modifiedCount ?? 0));`,
  },
];

const PRE_REQUEST_CATEGORIES: SnippetCategory[] = [
  {
    label: 'Variables & Environment',
    snippets: [
      {
        id: 'timestamp',
        name: 'Inject Timestamp',
        description: 'Set current Unix timestamp as environment variable',
        code: `// Inject current Unix timestamp (ms)
apx.environment.set('timestamp', Date.now().toString());`,
      },
      {
        id: 'uuid',
        name: 'Generate UUID',
        description: 'Generate a random UUID v4 and store it',
        code: `// Generate a random UUID v4
const uuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
  const r = Math.random() * 16 | 0;
  return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
});
apx.environment.set('uuid', uuid);`,
      },
      {
        id: 'random-int',
        name: 'Random Integer',
        description: 'Generate a random integer in a range',
        code: `// Random integer between min (inclusive) and max (exclusive)
const min = 1;
const max = 1000;
const rand = Math.floor(Math.random() * (max - min)) + min;
apx.environment.set('randomInt', rand.toString());`,
      },
      {
        id: 'iso-date',
        name: 'ISO Date String',
        description: 'Set current UTC date-time as ISO 8601 string',
        code: `// Set current UTC date-time in ISO 8601 format
apx.environment.set('isoDate', new Date().toISOString());`,
      },
      {
        id: 'jwt-decode',
        name: 'Decode JWT Payload',
        description: 'Decode a JWT payload and store claims for reuse',
        code: `// Decode JWT payload from environment and store useful fields
const token = apx.environment.get('jwt') ?? '';
if (!token) throw new Error('jwt environment variable is not set');

function decodeBase64Url(input) {
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4 || 4)) % 4);
  return decodeURIComponent(escape(atob(padded)));
}

const parts = token.split('.');
if (parts.length < 2) throw new Error('Invalid JWT format');

const payload = JSON.parse(decodeBase64Url(parts[1]));
apx.environment.set('jwtPayload', JSON.stringify(payload));
if (payload.sub != null) apx.environment.set('jwtSub', String(payload.sub));`,
      },
      {
        id: 'random-string',
        name: 'Random String',
        description: 'Generate a random alphanumeric string',
        code: `// Generate a random string and store it in environment
const length = 24;
const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
let out = '';
for (let i = 0; i < length; i++) {
  out += charset.charAt(Math.floor(Math.random() * charset.length));
}
apx.environment.set('randomString', out);`,
      },
      {
        id: 'formatted-date',
        name: 'Formatted Date (UTC)',
        description: 'Generate YYYY-MM-DD HH:mm:ss date format in UTC',
        code: `// Build a UTC timestamp in YYYY-MM-DD HH:mm:ss format
const now = new Date();
const pad = n => String(n).padStart(2, '0');
const formatted = [
  now.getUTCFullYear(),
  pad(now.getUTCMonth() + 1),
  pad(now.getUTCDate()),
].join('-') + ' ' + [
  pad(now.getUTCHours()),
  pad(now.getUTCMinutes()),
  pad(now.getUTCSeconds()),
].join(':');
apx.environment.set('formattedDate', formatted);`,
      },
    ],
  },
  {
    label: 'Hashing & Encoding',
    snippets: [
      {
        id: 'base64-encode',
        name: 'Base64 Encode',
        description: 'Base64-encode a value and store it',
        code: `// Base64-encode a value
const value = apx.environment.get('myValue') ?? 'hello';
const encoded = btoa(unescape(encodeURIComponent(value)));
apx.environment.set('base64Value', encoded);`,
      },
      {
        id: 'base64-decode',
        name: 'Base64 Decode',
        description: 'Decode a Base64 environment variable',
        code: `// Base64-decode an environment variable
const encoded = apx.environment.get('base64Value') ?? '';
try {
  const decoded = decodeURIComponent(escape(atob(encoded)));
  apx.environment.set('decodedValue', decoded);
} catch (e) {
  console.error('Base64 decode failed:', e.message);
}`,
      },
      {
        id: 'hmac-sha256',
        name: 'HMAC-SHA256 Signature',
        description: 'Sign a message with HMAC-SHA256 using the Web Crypto API',
        code: `// HMAC-SHA256 signature using the Web Crypto API
const secret = apx.environment.get('hmacSecret') ?? 'my-secret';
const message = apx.environment.get('timestamp') ?? Date.now().toString();

const key = await crypto.subtle.importKey(
  'raw',
  new TextEncoder().encode(secret),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign']
);
const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
apx.environment.set('hmacSignature', hex);`,
      },
      {
        id: 'md5-hash',
        name: 'MD5 Hash (simple)',
        description: 'Compute a simple MD5 hash (pure JS, no external lib)',
        code: `// Simple MD5 implementation (pure JS)
function md5(str) {
  function safeAdd(x, y) { const lsw=(x&0xFFFF)+(y&0xFFFF); return (((x>>16)+(y>>16)+(lsw>>16))<<16)|(lsw&0xFFFF); }
  function bitRotateLeft(num, cnt) { return (num<<cnt)|(num>>>(32-cnt)); }
  function md5cmn(q,a,b,x,s,t) { return safeAdd(bitRotateLeft(safeAdd(safeAdd(a,q),safeAdd(x,t)),s),b); }
  function md5ff(a,b,c,d,x,s,t) { return md5cmn((b&c)|((~b)&d),a,b,x,s,t); }
  function md5gg(a,b,c,d,x,s,t) { return md5cmn((b&d)|(c&(~d)),a,b,x,s,t); }
  function md5hh(a,b,c,d,x,s,t) { return md5cmn(b^c^d,a,b,x,s,t); }
  function md5ii(a,b,c,d,x,s,t) { return md5cmn(c^(b|(~d)),a,b,x,s,t); }
  const utf8 = unescape(encodeURIComponent(str));
  const bytes = Array.from(utf8).map(c => c.charCodeAt(0));
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const bitLen = (utf8.length * 8);
  bytes.push(bitLen & 0xff, (bitLen>>8)&0xff, (bitLen>>16)&0xff, (bitLen>>24)&0xff, 0,0,0,0);
  let [a,b,c,d] = [0x67452301,-0x10325477,-0x67452302,0x10325476];
  for (let i=0;i<bytes.length;i+=64) {
    const w=[];for(let j=0;j<16;j++)w[j]=bytes[i+j*4]|(bytes[i+j*4+1]<<8)|(bytes[i+j*4+2]<<16)|(bytes[i+j*4+3]<<24);
    let [aa,bb,cc,dd]=[a,b,c,d];
    [a,b,c,d]=[md5ff(a,b,c,d,w[0],7,-680876936),md5ff(d,a,b,c,w[1],12,-389564586),md5ff(c,d,a,b,w[2],17,606105819),md5ff(b,c,d,a,w[3],22,-1044525330),md5ff(a,b,c,d,w[4],7,-176418897),md5ff(d,a,b,c,w[5],12,1200080426),md5ff(c,d,a,b,w[6],17,-1473231341),md5ff(b,c,d,a,w[7],22,-45705983),md5ff(a,b,c,d,w[8],7,1770031416),md5ff(d,a,b,c,w[9],12,-1958414417),md5ff(c,d,a,b,w[10],17,-42063),md5ff(b,c,d,a,w[11],22,-1990404162),md5ff(a,b,c,d,w[12],7,1804603682),md5ff(d,a,b,c,w[13],12,-40341101),md5ff(c,d,a,b,w[14],17,-1502002290),md5ff(b,c,d,a,w[15],22,1236535329)];
    [a,b,c,d]=[md5gg(a,b,c,d,w[1],5,-165796510),md5gg(d,a,b,c,w[6],9,-1069501632),md5gg(c,d,a,b,w[11],14,643717713),md5gg(b,c,d,a,w[0],20,-373897302),md5gg(a,b,c,d,w[5],5,-701558691),md5gg(d,a,b,c,w[10],9,38016083),md5gg(c,d,a,b,w[15],14,-660478335),md5gg(b,c,d,a,w[4],20,-405537848),md5gg(a,b,c,d,w[9],5,568446438),md5gg(d,a,b,c,w[14],9,-1019803690),md5gg(c,d,a,b,w[3],14,-187363961),md5gg(b,c,d,a,w[8],20,1163531501),md5gg(a,b,c,d,w[13],5,-1444681467),md5gg(d,a,b,c,w[2],9,-51403784),md5gg(c,d,a,b,w[7],14,1735328473),md5gg(b,c,d,a,w[12],20,-1926607734)];
    [a,b,c,d]=[md5hh(a,b,c,d,w[5],4,-378558),md5hh(d,a,b,c,w[8],11,-2022574463),md5hh(c,d,a,b,w[11],16,1839030562),md5hh(b,c,d,a,w[14],23,-35309556),md5hh(a,b,c,d,w[1],4,-1530992060),md5hh(d,a,b,c,w[4],11,1272893353),md5hh(c,d,a,b,w[7],16,-155497632),md5hh(b,c,d,a,w[10],23,-1094730640),md5hh(a,b,c,d,w[13],4,681279174),md5hh(d,a,b,c,w[0],11,-358537222),md5hh(c,d,a,b,w[3],16,-722521979),md5hh(b,c,d,a,w[6],23,76029189),md5hh(a,b,c,d,w[9],4,-640364487),md5hh(d,a,b,c,w[12],11,-421815835),md5hh(c,d,a,b,w[15],16,530742520),md5hh(b,c,d,a,w[2],23,-995338651)];
    [a,b,c,d]=[md5ii(a,b,c,d,w[0],6,-198630844),md5ii(d,a,b,c,w[7],10,1126891415),md5ii(c,d,a,b,w[14],15,-1416354905),md5ii(b,c,d,a,w[5],21,-57434055),md5ii(a,b,c,d,w[12],6,1700485571),md5ii(d,a,b,c,w[3],10,-1894986606),md5ii(c,d,a,b,w[10],15,-1051523),md5ii(b,c,d,a,w[1],21,-2054922799),md5ii(a,b,c,d,w[8],6,1873313359),md5ii(d,a,b,c,w[15],10,-30611744),md5ii(c,d,a,b,w[6],15,-1560198380),md5ii(b,c,d,a,w[13],21,1309151649),md5ii(a,b,c,d,w[4],6,-145523070),md5ii(d,a,b,c,w[11],10,-1120210379),md5ii(c,d,a,b,w[2],15,718787259),md5ii(b,c,d,a,w[9],21,-343485551)];
    [a,b,c,d]=[safeAdd(a,aa),safeAdd(b,bb),safeAdd(c,cc),safeAdd(d,dd)];
  }
  return [a,b,c,d].map(n=>[n&0xff,(n>>8)&0xff,(n>>16)&0xff,(n>>24)&0xff]).flat().map(b=>b.toString(16).padStart(2,'0')).join('');
}

const hash = md5(apx.environment.get('myValue') ?? 'hello');
apx.environment.set('md5Hash', hash);`,
      },
    ],
  },
  {
    label: 'Authentication',
    snippets: [
      {
        id: 'jwt-hs256',
        name: 'Generate JWT (HS256)',
        description: 'Create a signed JWT using HMAC-SHA256',
        code: `// Generate a signed JWT (HS256) using Web Crypto API
const secret = apx.environment.get('jwtSecret') ?? 'my-secret';
const payload = {
  sub: apx.environment.get('userId') ?? '1234567890',
  name: 'John Doe',
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 3600, // 1 hour
};

function base64url(data) {
  return btoa(JSON.stringify(data))
    .replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=/g, '');
}

const header = base64url({ alg: 'HS256', typ: 'JWT' });
const body = base64url(payload);
const signingInput = \`\${header}.\${body}\`;

const key = await crypto.subtle.importKey(
  'raw',
  new TextEncoder().encode(secret),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign']
);
const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput));
const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
  .replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=/g, '');

apx.environment.set('jwt', \`\${signingInput}.\${sigB64}\`);`,
      },
      {
        id: 'bearer-from-env',
        name: 'Set Bearer from Env',
        description: 'Read a token from env and set the Authorization header',
        code: `// Set Authorization header from environment token
const token = apx.environment.get('accessToken');
if (!token) {
  throw new Error('accessToken environment variable is not set');
}
apx.request.headers.upsert({ key: 'Authorization', value: \`Bearer \${token}\` });`,
      },
      {
        id: 'basic-auth-header',
        name: 'Basic Auth Header',
        description: 'Build and set a Basic Authorization header',
        code: `// Build Basic Authorization header from credentials
const username = apx.environment.get('username') ?? '';
const password = apx.environment.get('password') ?? '';
const credentials = btoa(\`\${username}:\${password}\`);
apx.request.headers.upsert({ key: 'Authorization', value: \`Basic \${credentials}\` });`,
      },
      {
        id: 'api-key-header',
        name: 'API Key Header',
        description: 'Set a custom API key header from environment',
        code: `// Set custom API key header from environment
const apiKey = apx.environment.get('apiKey');
if (!apiKey) {
  throw new Error('apiKey environment variable is not set');
}
apx.request.headers.upsert({ key: 'X-API-Key', value: apiKey });`,
      },
    ],
  },
  {
    label: 'Apilix Functions',
    snippets: [
      {
        id: 'pm-get-env',
        name: 'Get environment variable',
        description: 'Read an environment variable with a fallback',
        code: `const value = apx.environment.get('myVar') ?? 'default';`,
      },
      {
        id: 'pm-set-env',
        name: 'Set environment variable',
        description: 'Write a value to the current environment',
        code: `apx.environment.set('myVar', 'myValue');`,
      },
      {
        id: 'pm-unset-env',
        name: 'Unset environment variable',
        description: 'Remove a variable from the current environment',
        code: `apx.environment.unset('myVar');`,
      },
      {
        id: 'pm-get-global',
        name: 'Get / set global variable',
        description: 'Read and write apx.globals',
        code: `// Read global
const g = apx.globals.get('myGlobal') ?? '';

// Write global
apx.globals.set('myGlobal', 'value');`,
      },
      {
        id: 'pm-get-collection-var',
        name: 'Get / set collection variable',
        description: 'Read and write apx.collection',
        code: `// Read collection variable
const v = apx.collection.get('myVar') ?? '';

// Write collection variable
apx.collection.set('myVar', 'value');`,
      },
      {
        id: 'pm-send-request',
        name: 'apx.sendRequest()',
        description: 'Make an additional HTTP call from a script',
        code: `// Make an extra HTTP request
apx.sendRequest(
  {
    url: 'https://api.example.com/token',
    method: 'POST',
    header: [{ key: 'Content-Type', value: 'application/json' }],
    body: {
      mode: 'raw',
      raw: JSON.stringify({ grant_type: 'client_credentials' }),
    },
  },
  (err, response) => {
    if (err) {
      console.error('Token request failed:', err);
      return;
    }

    apx.environment.set('accessToken', response.json().access_token);
  }
);`,
      },
      {
        id: 'pm-add-header',
        name: 'Add / upsert request header',
        description: 'Dynamically add or overwrite a header before sending',
        code: `apx.request.headers.upsert({ key: 'X-Correlation-Id', value: apx.environment.get('uuid') ?? '' });`,
      },
      {
        id: 'pm-log',
        name: 'Console log',
        description: 'Log a value to the Apilix console for debugging',
        code: `console.log('Debug value:', apx.environment.get('myVar'));`,
      },
    ],
  },
  {
    label: 'MongoDB',
    snippets: [
      {
        id: 'mongo-timestamp-window',
        name: 'MongoDB Timestamp Window',
        description: 'Calculate a time window for MongoDB range queries ($gte, $lt)',
        code: `// Calculate timestamp window for MongoDB range queries
const now = Date.now();
const pastMs = 24 * 60 * 60 * 1000; // 24 hours
const startTime = new Date(now - pastMs);
const endTime = new Date(now);

apx.environment.set('mongoStartTime', startTime.toISOString());
apx.environment.set('mongoEndTime', endTime.toISOString());`,
      },
      {
        id: 'mongo-objectid',
        name: 'Generate MongoDB ObjectId',
        description: 'Create a new MongoDB ObjectId (client-side)',
        code: `// Generate a MongoDB-like ObjectId (24-char hex string)
function generateObjectId() {
  const timestamp = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
  const random = Math.random().toString(16).slice(2).padStart(16, '0');
  return timestamp + random.slice(0, 16);
}

const newId = generateObjectId();
apx.environment.set('newObjectId', newId);`,
      },
      {
        id: 'mongo-set-filter',
        name: 'Set MongoDB Filter from Env',
        description: 'Build a MongoDB query filter with real BSON Date range comparisons from environment variables',
        code: `// Build a MongoDB filter from environment variables.
// Use the $date form when the target field is stored as a real BSON Date
// (this is the common case); use a plain ISO string only if the field
// itself is stored as a string in your documents.
const filter = {
  status: apx.environment.get('filterStatus') ?? 'active',
  createdAt: {
    $gte: { $date: apx.environment.get('mongoStartTime') ?? '2024-01-01T00:00:00.000Z' },
    $lt: { $date: apx.environment.get('mongoEndTime') ?? new Date().toISOString() },
  },
};

// Store as JSON string for use in MongoDB request body
apx.environment.set('mongoFilter', JSON.stringify(filter));`,
      },
      {
        id: 'mongo-set-update',
        name: 'Set MongoDB Update from Env',
        description: 'Build a MongoDB update document that sets a real BSON Date field from environment variables',
        code: `// Build a MongoDB update document.
// Wrap the timestamp in $date so it becomes a real BSON Date rather than
// a string — use a plain ISO string only if the field itself is
// string-typed in your documents.
const updateDoc = {
  $set: {
    status: apx.environment.get('updateStatus') ?? 'updated',
    updatedAt: { $date: new Date().toISOString() },
    updatedBy: apx.environment.get('userId') ?? 'system',
  },
};

apx.environment.set('mongoUpdate', JSON.stringify(updateDoc));`,
      },
    ],
  },
  {
    label: 'SQL Databases',
    snippets: [
      {
        id: 'sql-date-range-vars',
        name: 'Set SQL Date Range Variables',
        description: 'Prepare start/end timestamps for SQL WHERE filters',
        code: `const now = new Date();
const start = new Date(now.getTime() - 24 * 60 * 60 * 1000);

apx.environment.set('sqlStartAt', start.toISOString());
apx.environment.set('sqlEndAt', now.toISOString());`,
      },
      {
        id: 'sql-pagination-vars',
        name: 'Set Pagination Variables',
        description: 'Compute LIMIT/OFFSET placeholders from page + pageSize',
        code: `const page = Number(apx.environment.get('page') ?? '1');
const pageSize = Number(apx.environment.get('pageSize') ?? '50');
const offset = Math.max(0, (page - 1) * pageSize);

apx.environment.set('sqlLimit', String(pageSize));
apx.environment.set('sqlOffset', String(offset));`,
      },
      {
        id: 'sql-in-clause',
        name: 'Build IN Clause Fragment',
        description: 'Generate a quoted CSV fragment for SQL IN (...) clauses',
        code: `const raw = apx.environment.get('userIds') ?? '1,2,3';
const ids = raw.split(',').map(x => x.trim()).filter(Boolean);
      const quoted = ids.map(id => "'" + id.replace(/'/g, "''") + "'").join(', ');

apx.environment.set('sqlInClause', quoted);`,
      },
      {
        id: 'sql-tenant-schema',
        name: 'Set Tenant Schema/Table',
        description: 'Compose schema-qualified table names for multi-tenant SQL',
        code: `const tenant = apx.environment.get('tenant') ?? 'public';
      const safeTenant = tenant.replace(/[^a-zA-Z0-9_]/g, '');
      apx.environment.set('tenantSchema', safeTenant);
      apx.environment.set('tenantUsersTable', safeTenant + '.users');`,
      },
    ],
  },
  {
    label: 'Database Requests',
    snippets: DATABASE_REQUEST_SNIPPETS,
  },
];

const TEST_CATEGORIES: SnippetCategory[] = [
  {
    label: 'Status Code',
    snippets: [
      {
        id: 'status-200',
        name: 'Status is 200',
        description: 'Assert the response status is 200 OK',
        code: `pm.test("Status is 200 OK", () => {
  pm.response.to.have.status(200);
});`,
      },
      {
        id: 'status-2xx',
        name: 'Status is 2xx',
        description: 'Assert the response is a success (2xx)',
        code: `pm.test("Status is 2xx", () => {
  pm.expect(pm.response.code).to.be.within(200, 299);
});`,
      },
      {
        id: 'status-created',
        name: 'Status is 201 Created',
        description: 'Assert the response status is 201',
        code: `pm.test("Status is 201 Created", () => {
  pm.response.to.have.status(201);
});`,
      },
    ],
  },
  {
    label: 'Response Time',
    snippets: [
      {
        id: 'response-time-500',
        name: 'Response time < 500ms',
        description: 'Assert the response was received within 500ms',
        code: `pm.test("Response time is less than 500ms", () => {
  pm.expect(pm.response.responseTime).to.be.below(500);
});`,
      },
      {
        id: 'response-time-1s',
        name: 'Response time < 1s',
        description: 'Assert the response was received within 1 second',
        code: `pm.test("Response time is less than 1s", () => {
  pm.expect(pm.response.responseTime).to.be.below(1000);
});`,
      },
    ],
  },
  {
    label: 'JSON Body',
    snippets: [
      {
        id: 'json-body',
        name: 'Response is JSON',
        description: 'Assert the response body is valid JSON',
        code: `pm.test("Response body is JSON", () => {
  pm.response.to.be.json;
  pm.response.json(); // throws if not valid JSON
});`,
      },
      {
        id: 'json-property-exists',
        name: 'Property exists',
        description: 'Assert a top-level property exists in the JSON response',
        code: `pm.test("Response has 'id' property", () => {
  const json = pm.response.json();
  pm.expect(json).to.have.property('id');
});`,
      },
      {
        id: 'json-property-value',
        name: 'Property equals value',
        description: 'Assert a property has an expected value',
        code: `pm.test("Response 'status' is 'active'", () => {
  const json = pm.response.json();
  pm.expect(json.status).to.equal('active');
});`,
      },
      {
        id: 'json-array-not-empty',
        name: 'Array is not empty',
        description: 'Assert the response body is a non-empty array',
        code: `pm.test("Response is a non-empty array", () => {
  const json = pm.response.json();
  pm.expect(json).to.be.an('array').that.is.not.empty;
});`,
      },
      {
        id: 'store-json-value',
        name: 'Store value from response',
        description: 'Extract a value from the JSON body and save it as an env variable',
        code: `// Parse the response and store a value for the next request
const json = pm.response.json();
pm.environment.set('capturedId', json.id?.toString() ?? '');`,
      },
    ],
  },
  {
    label: 'Apilix apx.* functions',
    snippets: [
      {
        id: 'test-apx-get-env',
        name: 'Get environment variable',
        description: 'Read an environment variable inside a test',
        code: `const value = apx.environment.get('myVar') ?? 'default';`,
      },
      {
        id: 'test-apx-set-env',
        name: 'Set env variable from response',
        description: 'Extract a JSON value and store it for the next request',
        code: `const json = apx.response.json();
apx.environment.set('capturedToken', json.token ?? '');`,
      },
      {
        id: 'test-apx-unset-env',
        name: 'Unset environment variable',
        description: 'Clean up a variable after the test run',
        code: `apx.environment.unset('temporaryVar');`,
      },
      {
        id: 'test-apx-response-json',
        name: 'Parse response JSON',
        description: 'Parse the response body and access properties',
        code: `const json = apx.response.json();
console.log('id:', json.id);
console.log('status:', json.status);`,
      },
      {
        id: 'test-apx-response-text',
        name: 'Get response text',
        description: 'Access the raw response body as a string',
        code: `const text = apx.response.text();
console.log('body:', text);`,
      },
      {
        id: 'test-jwt-decode',
        name: 'Decode JWT Payload',
        description: 'Decode a JWT payload and store the parsed payload for later checks',
        code: `const token = apx.environment.get('jwt') ?? '';
if (!token) throw new Error('jwt environment variable is not set');

function decodeBase64Url(input) {
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4 || 4)) % 4);
  return decodeURIComponent(escape(atob(padded)));
}

const parts = token.split('.');
if (parts.length < 2) throw new Error('Invalid JWT format');

const payload = JSON.parse(decodeBase64Url(parts[1]));
apx.test('JWT payload can be decoded', () => {
  apx.expect(payload).to.be.an('object');
});
apx.environment.set('jwtPayload', JSON.stringify(payload));`,
      },
      {
        id: 'test-random-string',
        name: 'Generate Random String',
        description: 'Generate a random alphanumeric string for downstream steps',
        code: `const length = 24;
const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
let out = '';
for (let i = 0; i < length; i++) {
  out += charset.charAt(Math.floor(Math.random() * charset.length));
}
apx.environment.set('randomString', out);
apx.test('random string has expected length', () => {
  apx.expect(out.length).to.equal(length);
});`,
      },
      {
        id: 'test-formatted-date',
        name: 'Generate Formatted Date (UTC)',
        description: 'Generate and validate YYYY-MM-DD HH:mm:ss format in UTC',
        code: `const now = new Date();
const pad = n => String(n).padStart(2, '0');
const formatted = [
  now.getUTCFullYear(),
  pad(now.getUTCMonth() + 1),
  pad(now.getUTCDate()),
].join('-') + ' ' + [
  pad(now.getUTCHours()),
  pad(now.getUTCMinutes()),
  pad(now.getUTCSeconds()),
].join(':');

apx.environment.set('formattedDate', formatted);
apx.test('formatted date matches YYYY-MM-DD HH:mm:ss', () => {
  apx.expect(/^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/.test(formatted)).to.be.true;
});`,
      },
      {
        id: 'test-apx-skip-request',
        name: 'Skip this request (runner)',
        description: 'Conditionally skip the request in a collection run',
        code: `// Skip this request in the runner if condition is not met
if (!apx.environment.get('runThis')) {
  apx.execution.skipRequest();
}`,
      },
      {
        id: 'test-apx-next-request',
        name: 'Set next request (runner)',
        description: 'Jump to a named request in the collection runner',
        code: `// Jump to a specific request by name in the runner
apx.execution.setNextRequest('Login');`,
      },
      {
        id: 'test-apx-next-request-by-id',
        name: 'Set next request by ID (runner)',
        description: 'Jump to a specific request ID in the collection runner',
        code: `// Jump to a specific request by ID in the runner
apx.execution.setNextRequestById('request-id-here');`,
      },
    ],
  },
  {
    label: 'Headers',
    snippets: [
      {
        id: 'header-content-type',
        name: 'Content-Type is JSON',
        description: 'Assert the Content-Type header contains application/json',
        code: `pm.test("Content-Type is application/json", () => {
  pm.expect(pm.response.headers.get('Content-Type')).to.include('application/json');
});`,
      },
      {
        id: 'header-exists',
        name: 'Header exists',
        description: 'Assert a specific response header is present',
        code: `pm.test("X-Request-Id header is present", () => {
  pm.expect(pm.response.headers.has('X-Request-Id')).to.be.true;
});`,
      },
      {
        id: 'store-header',
        name: 'Store header value',
        description: 'Save a response header value as an environment variable',
        code: `// Store a response header for use in subsequent requests
const value = pm.response.headers.get('X-Request-Id');
if (value) {
  pm.environment.set('capturedRequestId', value);
}`,
      },
    ],
  },
  {
    label: 'Advanced Assertions',
    snippets: [
      {
        id: 'schema-validation',
        name: 'JSON Schema validation',
        description: 'Validate the response body against a JSON Schema',
        code: `pm.test("Response matches schema", () => {
  const json = pm.response.json();
  pm.expect(json).to.matchSchema({
    type: 'object',
    required: ['id', 'email'],
    properties: {
      id:    { type: 'integer' },
      email: { type: 'string', format: 'email' },
      role:  { type: 'string', enum: ['admin', 'user'] },
    },
    additionalProperties: false,
  });
});`,
      },
      {
        id: 'partial-object-match',
        name: 'Partial object match',
        description: 'Assert the response contains at least these fields (ignores extras)',
        code: `pm.test("Response contains expected fields", () => {
  const json = pm.response.json();
  pm.expect(json).to.subset({
    status: 'active',
    role: 'user',
  });
});`,
      },
      {
        id: 'deep-property',
        name: 'Deep property check',
        description: 'Assert a nested property exists and optionally has a value',
        code: `pm.test("Nested property exists", () => {
  const json = pm.response.json();
  // Assert existence
  pm.expect(json).to.deepProperty('user.address.city');
  // Assert value
  pm.expect(json).to.deepProperty('user.address.city', 'Paris');
});`,
      },
      {
        id: 'array-members',
        name: 'Array has exact members',
        description: 'Assert an array contains exactly these items (order-independent)',
        code: `pm.test("Array has exact members", () => {
  const json = pm.response.json();
  pm.expect(json.roles).to.members(['admin', 'user', 'viewer']);
});`,
      },
      {
        id: 'include-members',
        name: 'Array includes members',
        description: 'Assert an array is a superset of the expected items',
        code: `pm.test("Array includes required roles", () => {
  const json = pm.response.json();
  pm.expect(json.roles).to.includeMembers(['admin', 'user']);
});`,
      },
      {
        id: 'one-of',
        name: 'Value is one of',
        description: 'Assert a value is one of a fixed set of options',
        code: `pm.test("Status is one of expected values", () => {
  const json = pm.response.json();
  pm.expect(json.status).to.oneOf(['active', 'pending', 'archived']);
});`,
      },
      {
        id: 'every-item',
        name: 'Every array item satisfies predicate',
        description: 'Assert all items in an array pass a custom check',
        code: `pm.test("All items have id and name", () => {
  const json = pm.response.json();
  pm.expect(json).to.everyItem(item => item.id && item.name);
});`,
      },
      {
        id: 'satisfy',
        name: 'Custom predicate assertion',
        description: 'Assert a value passes a custom function',
        code: `pm.test("Discount is valid", () => {
  const json = pm.response.json();
  pm.expect(json.discount).to.satisfy(v => v >= 0 && v <= 100);
});`,
      },
      {
        id: 'number-guards',
        name: 'Number type guards',
        description: 'Assert a number is positive, integer, or finite',
        code: `pm.test("Count is a positive integer", () => {
  const json = pm.response.json();
  pm.expect(json.count).to.be.positive;
  pm.expect(json.count).to.be.integer;
  pm.expect(json.total).to.be.finite;
});`,
      },
      {
        id: 'string-boundaries',
        name: 'String starts / ends with',
        description: 'Assert a string starts or ends with a specific substring',
        code: `pm.test("URL has expected shape", () => {
  const json = pm.response.json();
  pm.expect(json.avatarUrl).to.startWith('https://');
  pm.expect(json.filename).to.endWith('.pdf');
});`,
      },
      {
        id: 'soft-assertions',
        name: 'Soft assertions block',
        description: 'Collect multiple assertion failures before reporting — all checks run even if one fails',
        code: `pm.test("All fields are valid", () => {
  const json = pm.response.json();

  // Use softExpect — failures are collected, not thrown immediately
  pm.softExpect(json.id).to.be.positive;
  pm.softExpect(json.email).to.be.a('string');
  pm.softExpect(json.status).to.oneOf(['active', 'inactive']);

  // assertAll flushes the buffer — throws if any soft assertion failed
  pm.assertAll('field validation');
});`,
      },
    ],
  },
  {
    label: 'Test Control',
    snippets: [
      {
        id: 'test-skip',
        name: 'Skip a test',
        description: 'Mark a test as skipped — it appears in results but does not run',
        code: `// Skipped tests appear with a ~ indicator and don't count as failures
pm.test.skip("Feature not yet released");`,
      },
      {
        id: 'conditional-skip',
        name: 'Conditionally skip test',
        description: 'Skip a test based on an environment variable or response value',
        code: `const isV2 = pm.environment.get('apiVersion') === 'v2';

if (isV2) {
  pm.test("New pagination format", () => {
    const json = pm.response.json();
    pm.expect(json).to.have.property('cursor');
  });
} else {
  pm.test.skip("New pagination format (v2 only)");
}`,
      },
    ],
  },
  {
    label: 'SQL Result Assertions',
    snippets: [
      {
        id: 'sql-row-count-positive',
        name: 'Row count > 0',
        description: 'Assert query returned at least one row',
        code: `apx.test('SQL query returned rows', () => {
  const json = apx.response.json();
  apx.expect(json.rowCount).to.be.above(0);
});`,
      },
      {
        id: 'sql-column-exists',
        name: 'Column exists in result',
        description: 'Assert a specific column is present in the result set',
        code: `apx.test('Result contains expected column', () => {
  const json = apx.response.json();
  apx.expect(Array.isArray(json.columns)).to.be.true;
  apx.expect(json.columns).to.include('id');
});`,
      },
      {
        id: 'sql-first-row-to-env',
        name: 'Store first row field',
        description: 'Capture first-row id (or field) to environment for next request',
        code: `const json = apx.response.json();
if (Array.isArray(json.rows) && json.rows.length > 0) {
  const first = json.rows[0];
  apx.environment.set('firstRowId', String(first.id ?? ''));
}

apx.test('First row id captured', () => {
  apx.expect(apx.environment.get('firstRowId')).to.exist;
});`,
      },
      {
        id: 'sql-assert-cell-value',
        name: 'Assert first row field value',
        description: 'Validate a specific field value from the first returned row',
        code: `apx.test('First row status is active', () => {
  const json = apx.response.json();
  apx.expect(Array.isArray(json.rows) && json.rows.length > 0).to.be.true;
  apx.expect(json.rows[0].status).to.equal('active');
});`,
      },
    ],
  },
  {
    label: 'Database Request Assertions',
    snippets: [
      {
        id: 'db-query-success-test',
        name: 'SQL-family query succeeds',
        description: 'Execute apx.db.query and assert successful execution',
        code: `const connectionId = apx.environment.get('sqlConnectionId') ?? 'sql-connection-id';
const result = await apx.db.query(connectionId, 'SELECT 1 AS ok');

apx.test('SQL-family query succeeds', () => {
  apx.expect(result.success).to.equal(true);
  apx.expect(result.error ?? '').to.equal('');
});`,
      },
      {
        id: 'db-query-row-count-test',
        name: 'SQL-family rowCount assertion',
        description: 'Assert returned rowCount matches expected value',
        code: `const connectionId = apx.environment.get('sqlConnectionId') ?? 'sql-connection-id';
const expected = Number(apx.environment.get('expectedRowCount') ?? '1');
const result = await apx.db.query(connectionId, 'SELECT 1 AS ok');

apx.test('SQL-family rowCount matches expected', () => {
  apx.expect(result.success).to.equal(true);
  apx.expect(Number(result.rowCount ?? 0)).to.equal(expected);
});`,
      },
      {
        id: 'db-mongo-success-test',
        name: 'MongoDB operation succeeds',
        description: 'Execute apx.db.mongoQuery and assert success flag',
        code: `const connectionId = apx.environment.get('mongoConnectionId') ?? 'mongo-connection-id';
const result = await apx.db.mongoQuery(
  connectionId,
  'find',
  {
    database: apx.environment.get('mongoDatabase') ?? 'app',
    collection: apx.environment.get('mongoCollection') ?? 'users',
    query: {},
  },
  { limit: 5 }
);

apx.test('MongoDB operation succeeds', () => {
  apx.expect(result.success).to.equal(true);
});`,
      },
      {
        id: 'db-mongo-array-result-test',
        name: 'MongoDB returns array data',
        description: 'Assert MongoDB find result data is an array',
        code: `const connectionId = apx.environment.get('mongoConnectionId') ?? 'mongo-connection-id';
const result = await apx.db.mongoQuery(
  connectionId,
  'find',
  {
    database: apx.environment.get('mongoDatabase') ?? 'app',
    collection: apx.environment.get('mongoCollection') ?? 'users',
    query: { status: 'active' },
  }
);

apx.test('MongoDB returns array data', () => {
  apx.expect(result.success).to.equal(true);
  apx.expect(Array.isArray(result.data)).to.equal(true);
});`,
      },
      {
        id: 'db-mongo-update-test',
        name: 'MongoDB update matched documents',
        description: 'Run updateOne or updateMany and assert the update was acknowledged and its counts are consistent',
        code: `const connectionId = apx.environment.get('mongoConnectionId') ?? 'mongo-connection-id';
const result = await apx.db.mongoQuery(
  connectionId,
  'updateMany', // or 'updateOne'
  {
    database: apx.environment.get('mongoDatabase') ?? 'app',
    collection: apx.environment.get('mongoCollection') ?? 'users',
    // Keep the filter specific: an updateMany changes every document it matches.
    query: { tenantId: apx.environment.get('tenantId') ?? 'default-tenant', status: 'pending' },
    update: { $set: { status: 'processed' } },
  }
);

apx.test('MongoDB update succeeds', () => {
  apx.expect(result.success).to.equal(true);
  apx.expect(result.data?.acknowledged).to.equal(true);
  // A re-run matches nothing once the documents are updated: set the expected count for your data.
  apx.expect(result.data?.modifiedCount).to.be.at.most(result.data?.matchedCount);
});`,
      },
    ],
  },
  {
    label: 'Database Requests',
    snippets: DATABASE_REQUEST_SNIPPETS,
  },
  {
    label: 'XML / SOAP Responses',
    snippets: [
      {
        id: 'xml-parse',
        name: 'Parse XML response',
        description: 'Parse the response body as an XML DOM document and run an XPath query',
        code: `apx.test("XML token is present", () => {
  const doc = apx.response.xml();
  apx.expect(doc != null).to.be.true;
  const token = xpath.value('//token', doc);
  apx.expect(token).to.be.a('string').and.not.empty;
  apx.environment.set('authToken', token);
});`,
      },
      {
        id: 'xml-path-oneliner',
        name: 'Extract XML value (one-liner)',
        description: 'Shorthand: parse XML and return the first XPath match as a string, or null',
        code: `// Returns the text content of the first matching node, or null
const token = apx.response.xmlPath('//token');
apx.expect(token).to.not.be.null;
apx.environment.set('authToken', token);`,
      },
      {
        id: 'xml-path-all',
        name: 'Extract all XML values',
        description: 'Return the text content of every XPath match as an array of strings',
        code: `// Returns an array of text values for every matching node
const items = apx.response.xmlPathAll('//item/id');
apx.test("At least one item returned", () => {
  apx.expect(items.length).to.be.above(0);
});
// Store the first item id
apx.environment.set('firstItemId', items[0]);`,
      },
      {
        id: 'xml-attribute',
        name: 'Extract XML element attribute',
        description: 'Read the value of an attribute from an XML element using XPath @attr syntax',
        code: `// XPath: use @attributeName to target an attribute
// Example XML: <user id="42" status="active"><name>Alice</name></user>

const doc = apx.response.xml();

// Extract attribute via xmlPath shorthand
const userId = apx.response.xmlPath('//user/@id');
apx.expect(userId).to.not.be.null;
apx.environment.set('userId', userId);

// Or via full XPath on the DOM document
const statusNode = xpath.select1('//user/@status', doc);
const status = statusNode ? statusNode.value : null;
apx.expect(status).to.equal('active');`,
      },
    ],
  },
  {
    label: 'MongoDB',
    snippets: [
      {
        id: 'mongo-status-success',
        name: 'MongoDB Status is 2200',
        description: 'Assert the MongoDB request succeeded with status 2200',
        code: `apx.test("MongoDB status is 2200", () => {
  apx.expect(apx.response.status).to.equal(2200);
});`,
      },
      {
        id: 'mongo-response-not-empty',
        name: 'MongoDB Response Not Empty',
        description: 'Assert the MongoDB operation returned documents',
        code: `apx.test("MongoDB response is not empty", () => {
  const json = apx.response.json();
  apx.expect(json).to.be.an('array');
  apx.expect(json.length).to.be.greaterThan(0);
});`,
      },
      {
        id: 'mongo-response-count',
        name: 'MongoDB Response Count',
        description: 'Assert the number of documents returned',
        code: `apx.test("MongoDB returned expected document count", () => {
  const json = apx.response.json();
  const expected = parseInt(apx.environment.get('expectedCount') ?? '1', 10);
  apx.expect(json.length).to.equal(expected);
});`,
      },
      {
        id: 'mongo-document-has-field',
        name: 'MongoDB Document Has Field',
        description: 'Assert a specific field exists in the returned documents',
        code: `apx.test("MongoDB documents have required fields", () => {
  const json = apx.response.json();
  apx.expect(json.length).to.be.greaterThan(0);
  const doc = json[0];
  apx.expect(doc).to.have.property('_id');
  apx.expect(doc).to.have.property('name');
});`,
      },
      {
        id: 'mongo-store-id',
        name: 'Store MongoDB Document ID',
        description: 'Extract the first document ID from MongoDB response',
        code: `apx.test("Capture MongoDB document ID", () => {
  const json = apx.response.json();
  apx.expect(json.length).to.be.greaterThan(0);
  const docId = json[0]._id?.toString() ?? json[0]._id ?? '';
  apx.expect(docId).to.not.be.empty;
  apx.environment.set('lastDocumentId', docId);
});`,
      },
      {
        id: 'mongo-partial-response',
        name: 'MongoDB Response Truncated',
        description: 'Check if the MongoDB response was truncated (status 2400)',
        code: `apx.test("MongoDB response is complete (not truncated)", () => {
  const status = apx.response.status;
  apx.expect(status).to.not.equal(2400);
  apx.expect([2200, 2300]).to.include(status);
});`,
      },
      {
        id: 'mongo-error-check',
        name: 'Check for MongoDB Error',
        description: 'Assert the MongoDB operation did not error',
        code: `apx.test("MongoDB operation succeeded", () => {
  apx.expect(apx.response.status).to.not.equal(0);
  apx.expect(apx.response.statusText).to.not.include('ERROR');
});`,
      },
    ],
  },
];

const MOCK_CATEGORIES: SnippetCategory[] = [
  {
    label: 'Persistent Mock DB',
    snippets: [
      {
        id: 'mock-crud-users-full',
        name: 'CRUD Router (users)',
        description: 'Single-script CRUD flow for /api/users and /api/users/:id',
        code: `// CRUD template for users
// Works with routes like:
//   GET/POST   /api/users
//   GET/PATCH/DELETE /api/users/:id

const storeKey = 'users';
const id = req.params.id;

if (req.method === 'GET' && !id) {
  respond(200, db.list(storeKey));
  return;
}

if (req.method === 'POST' && !id) {
  const created = db.push(storeKey, {
    id: Date.now().toString(),
    ...req.body,
  });
  respond(201, created);
  return;
}

if (req.method === 'GET' && id) {
  const found = db.findById(storeKey, id);
  if (!found) {
    respond(404, { error: 'Not found' });
    return;
  }
  respond(200, found);
  return;
}

if ((req.method === 'PATCH' || req.method === 'PUT') && id) {
  const updated = db.upsertById(storeKey, id, req.body || {});
  respond(200, updated);
  return;
}

if (req.method === 'DELETE' && id) {
  const removed = db.removeById(storeKey, id);
  if (!removed) {
    respond(404, { error: 'Not found' });
    return;
  }
  respond(204, '');
  return;
}

respond(405, { error: 'Method not allowed' });`,
      },
      {
        id: 'mock-create-list',
        name: 'Create + List',
        description: 'POST creates and GET lists entities in a shared array store',
        code: `const key = 'items';

if (req.method === 'POST') {
  const created = db.push(key, { id: Date.now().toString(), ...req.body });
  respond(201, created);
  return;
}

if (req.method === 'GET') {
  respond(200, db.list(key));
  return;
}

respond(405, { error: 'Method not allowed' });`,
      },
      {
        id: 'mock-read-update-delete',
        name: 'Read + Update + Delete by Id',
        description: 'Handle /:id routes using db.findById, db.upsertById, db.removeById',
        code: `const key = 'items';
const id = req.params.id;

if (!id) {
  respond(400, { error: 'Missing id param' });
  return;
}

if (req.method === 'GET') {
  const found = db.findById(key, id);
  respond(found ? 200 : 404, found ?? { error: 'Not found' });
  return;
}

if (req.method === 'PATCH' || req.method === 'PUT') {
  const updated = db.upsertById(key, id, req.body || {});
  respond(200, updated);
  return;
}

if (req.method === 'DELETE') {
  const removed = db.removeById(key, id);
  respond(removed ? 204 : 404, removed ? '' : { error: 'Not found' });
  return;
}

respond(405, { error: 'Method not allowed' });`,
      },
      {
        id: 'mock-reset-state',
        name: 'Reset State Endpoint',
        description: 'Clear all persisted state for test setup/teardown endpoints',
        code: `if (req.method !== 'POST') {
  respond(405, { error: 'Method not allowed' });
  return;
}

db.clear();
respond(200, { ok: true, message: 'Mock state cleared' });`,
      },
    ],
  },
];

interface ScriptSnippetsLibraryProps {
  target: 'prerequest' | 'test' | 'mock';
  onInsert: (code: string) => void;
}

export default function ScriptSnippetsLibrary({ target, onInsert }: ScriptSnippetsLibraryProps) {
  const [open, setOpen] = useState(false);
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set());
  const [previewSnippet, setPreviewSnippet] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const filterRef = useRef<HTMLInputElement>(null);
  // "My snippets": saved by the user (for example from the AI scripting assistant). Not available for mock scripts.
  const [mine, setMine] = useState<Snippet[]>(() => (target === 'mock' ? [] : loadCustomSnippets(target)));
  useEffect(() => {
    if (target === 'mock') return;
    const refresh = () => setMine(loadCustomSnippets(target));
    refresh();
    document.addEventListener(CUSTOM_SNIPPETS_CHANGED, refresh);
    return () => document.removeEventListener(CUSTOM_SNIPPETS_CHANGED, refresh);
  }, [target]);

  const categories = [...(
    target === 'prerequest'
      ? PRE_REQUEST_CATEGORIES
      : target === 'test'
        ? TEST_CATEGORIES
        : MOCK_CATEGORIES
  )]
    .sort((a, b) => a.label.localeCompare(b.label));
  if (mine.length > 0) categories.unshift({ label: 'My snippets', snippets: mine });
  const isFiltering = filter.trim() !== '';
  const visibleCategories = filterSnippetCategories(categories, filter);

  useEffect(() => {
    if (open) filterRef.current?.focus();
    else setFilter('');
  }, [open]);

  function toggleCategory(label: string) {
    setExpandedCategories(prev => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  }

  function handleInsert(snippet: Snippet) {
    onInsert(snippet.code);
    setOpen(false);
  }

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        title="Open snippet library"
        className={`flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-colors ${
          open
            ? 'bg-orange-600 text-white'
            : 'bg-slate-700 text-slate-300 hover:bg-slate-600 hover:text-slate-100'
        }`}
      >
        <svg className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor">
          <path d="M9 4.804A7.968 7.968 0 005.5 4c-1.255 0-2.443.29-3.5.804v10A7.969 7.969 0 015.5 14c1.396 0 2.703.387 3.8 1.052A7.97 7.97 0 0114.5 14c1.255 0 2.443.29 3.5.804v-10A7.968 7.968 0 0014.5 4c-1.255 0-2.443.29-3.5.804V12a1 1 0 11-2 0V4.804z" />
        </svg>
        Snippets
      </button>

      {open && (
        <div
          className="absolute right-0 top-full mt-1 z-50 w-80 bg-slate-800 border border-slate-600 rounded-lg shadow-2xl flex flex-col"
          style={{ maxHeight: '480px' }}
        >
          {/* Header */}
          <div className="flex items-center justify-between px-3 py-2 border-b border-slate-700">
            <span className="text-xs font-semibold text-slate-200 uppercase tracking-wider">
              {target === 'prerequest'
                ? 'Pre-request Snippets'
                : target === 'test'
                  ? 'Test Snippets'
                  : 'Mock Script Snippets'}
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="text-slate-500 hover:text-slate-200 transition-colors"
            >
              <svg className="w-4 h-4" viewBox="0 0 20 20" fill="currentColor">
                <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
              </svg>
            </button>
          </div>

          {/* Filter */}
          <div className="px-3 py-2 border-b border-slate-700">
            <input
              ref={filterRef}
              type="search"
              value={filter}
              onChange={e => setFilter(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  if (filter) setFilter('');
                  else setOpen(false);
                }
              }}
              placeholder="Filter snippets…"
              aria-label="Filter snippets"
              className="w-full bg-slate-900 border border-slate-600 rounded px-2 py-1 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-orange-500"
            />
          </div>

          {/* Category list */}
          <div className="overflow-y-auto flex-1 divide-y divide-slate-700">
            {isFiltering && visibleCategories.length === 0 && (
              <p className="px-3 py-4 text-xs text-slate-500 text-center">No snippet matches “{filter.trim()}”</p>
            )}
            {visibleCategories.map(cat => (
              <div key={cat.label}>
                <button
                  type="button"
                  onClick={() => toggleCategory(cat.label)}
                  className="w-full flex items-center justify-between px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-700 transition-colors"
                >
                  <span>{cat.label}</span>
                  <svg
                    className={`w-3.5 h-3.5 text-slate-500 transition-transform ${isFiltering || expandedCategories.has(cat.label) ? 'rotate-180' : ''}`}
                    viewBox="0 0 20 20"
                    fill="currentColor"
                  >
                    <path fillRule="evenodd" d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" clipRule="evenodd" />
                  </svg>
                </button>

                {(isFiltering || expandedCategories.has(cat.label)) && (
                  <div className="bg-slate-850">
                    {cat.snippets.map(snippet => (
                      <div key={snippet.id}>
                        <div
                          className="flex items-start justify-between gap-2 px-3 py-2 hover:bg-slate-700 transition-colors group"
                        >
                          <div className="flex-1 min-w-0">
                            <p className="text-xs text-slate-200 font-medium truncate">{snippet.name}</p>
                            <p className="text-xs text-slate-500 truncate">{snippet.description}</p>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {/* Preview toggle */}
                            <button
                              type="button"
                              onClick={() => setPreviewSnippet(prev => prev === snippet.id ? null : snippet.id)}
                              className={`p-1 transition-colors opacity-0 group-hover:opacity-100 ${previewSnippet === snippet.id ? 'text-orange-400' : 'text-slate-500 hover:text-slate-300'}`}
                              title="Preview code"
                            >
                              <svg className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor">
                                <path d="M10 12a2 2 0 100-4 2 2 0 000 4z" />
                                <path fillRule="evenodd" d="M.458 10C1.732 5.943 5.522 3 10 3s8.268 2.943 9.542 7c-1.274 4.057-5.064 7-9.542 7S1.732 14.057.458 10zM14 10a4 4 0 11-8 0 4 4 0 018 0z" clipRule="evenodd" />
                              </svg>
                            </button>
                            {cat.label === 'My snippets' && (
                              <button
                                type="button"
                                onClick={() => removeCustomSnippet(target as 'prerequest' | 'test', snippet.id)}
                                className="p-1 text-slate-500 hover:text-red-400 transition-colors opacity-0 group-hover:opacity-100"
                                title="Delete this snippet"
                                aria-label={`Delete snippet ${snippet.name}`}
                              >
                                <svg className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor">
                                  <path fillRule="evenodd" d="M9 2a1 1 0 00-.894.553L7.382 4H4a1 1 0 000 2v10a2 2 0 002 2h8a2 2 0 002-2V6a1 1 0 100-2h-3.382l-.724-1.447A1 1 0 0011 2H9zM7 8a1 1 0 012 0v6a1 1 0 11-2 0V8zm4 0a1 1 0 112 0v6a1 1 0 11-2 0V8z" clipRule="evenodd" />
                                </svg>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleInsert(snippet)}
                              className="px-2 py-0.5 text-xs bg-orange-600 hover:bg-orange-500 text-white rounded transition-colors"
                            >
                              Insert
                            </button>
                          </div>
                        </div>

                        {/* Inline code preview */}
                        {previewSnippet === snippet.id && (
                          <div className="mx-3 mb-2 rounded bg-slate-900 border border-slate-600 p-2">
                            <pre className="text-xs text-slate-300 whitespace-pre-wrap font-mono leading-relaxed" style={{ maxHeight: '180px', overflow: 'auto' }}>
                              {snippet.code}
                            </pre>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="px-3 py-2 border-t border-slate-700 text-xs text-slate-500">
            Click <span className="text-orange-400 font-medium">Insert</span> to append at cursor
          </div>
        </div>
      )}
    </div>
  );
}
