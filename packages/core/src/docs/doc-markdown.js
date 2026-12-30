'use strict';

const { buildSnippets } = require('./doc-model');
const { parseAttrs, decodeAttrEntities } = require('./doc-attrs');

const AUTH_LABELS = {
  bearer: 'Bearer token', basic: 'Basic auth', apikey: 'API key', oauth2: 'OAuth 2.0',
  digest: 'Digest', oauth1: 'OAuth 1.0', hawk: 'Hawk', awsv4: 'AWS Signature', ntlm: 'NTLM',
};
const FIELD_LABELS = {
  token: 'Token', username: 'Username', password: 'Password', value: 'Value',
  clientId: 'Client ID', clientSecret: 'Client secret', accessToken: 'Access token',
};

const LANG_MAP = { json: 'json', xml: 'xml', html: 'html', javascript: 'javascript', text: '' };

function cell(text) {
  return String(text == null ? '' : text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>');
}

function escHtml(text) {
  return String(text == null ? '' : text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Single-line, HTML-escaped text for headings, code spans and list entries. */
function inline(text) {
  return escHtml(text).replace(/\s*[\r\n]+\s*/g, ' ').replace(/\\/g, '\\\\').replace(/`/g, '\\`');
}

/** Text inside a code span: no HTML escaping (code spans are literal), single line, no backtick breakout. */
function span(text) {
  return String(text == null ? '' : text).replace(/\s*[\r\n]+\s*/g, ' ').replace(/`/g, "'");
}

const IMG_TAG_RE = /<img\b([^<>]*)>/gi;
const SAFE_IMG_SRC_RE = /^(https?:\/\/|data:image\/(png|jpe?g|gif|webp);base64,)/i;

/** Convert a raw <img> tag with a safe src to Markdown image syntax; null when the src is not allowed. */
function imgTagToMarkdown(rawAttrs) {
  let src = null;
  let alt = '';
  for (const a of parseAttrs(rawAttrs)) {
    if (a.name === 'src' && src == null) src = a.value;
    else if (a.name === 'alt' && alt === '') alt = decodeAttrEntities(a.value);
  }
  if (src == null) return null;
  const url = src.replace(/[\u0000-\u0020]+/g, '');
  if (!SAFE_IMG_SRC_RE.test(url)) return null;
  const label = alt.replace(/[\[\]\\\r\n]+/g, ' ').trim();
  return `![${escHtml(label)}](${escHtml(url.replace(/\(/g, '%28').replace(/\)/g, '%29'))})`;
}

/** Escape HTML in one text run, keeping <img> tags with a safe src as Markdown images. */
function escapeKeepingImages(text) {
  let out = '';
  let last = 0;
  let m;
  IMG_TAG_RE.lastIndex = 0;
  while ((m = IMG_TAG_RE.exec(text)) !== null) {
    const md = imgTagToMarkdown(m[1]);
    out += escHtml(text.slice(last, m.index)) + (md != null ? md : escHtml(m[0]));
    last = m.index + m[0].length;
  }
  return out + escHtml(text.slice(last));
}

/**
 * Reads a Markdown text line by line: is this line in a code fence? When in doubt it is not, so that its HTML is escaped:
 * a fence of a list item ends with it, one with a backtick after its mark is a code span.
 */
function fenceReader() {
  let open = null;
  const read = (line) => {
    const indent = line.length - line.trimStart().length;
    let body = line.slice(indent);
    if (open) {
      if (body === '') return true;
      if (indent >= open.at) {
        const end = /^(`{3,}|~{3,})\s*$/.exec(body);
        if (end && end[1][0] === open.mark[0] && end[1].length >= open.mark.length && indent <= open.at + 3) open = null;
        return true;
      }
      open = null;
    }
    if (indent > 3 || line.slice(0, indent).includes('\t')) return false;
    const item = /^(?:[-*+]|\d{1,9}[.)]) {1,4}(?=\S)/.exec(body);
    if (item) body = body.slice(item[0].length);
    const start = /^(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(body);
    if (start) open = { mark: start[1] || start[2], at: indent + (item ? item[0].length : 0) };
    return !!start;
  };
  return { read, open: () => open };
}

/** Where the spans of a text are not sure, one with a tag in it is written as HTML: read as code or not, the tag stays a text. */
const codeSpan = (span) => (/<[a-z/!?]/i.test(span) ? `<code>${escHtml(span.slice(1, -1)).replace(/[*_[\]\\]/g, (c) => `&#${c.charCodeAt(0)};`)}</code>` : span);

/** Escape raw HTML in markdown prose, leaving fenced blocks and code spans intact. Safe <img> tags become Markdown images. */
function prose(text) {
  const fences = fenceReader();
  const lines = String(text == null ? '' : text).split(/\r?\n/).map(line => ({ line, code: fences.read(line) }));
  // spans that all end on their line cannot be read in another way: they stay as they are written
  const plain = lines.every(({ line, code }) => code || (!/``|\\`/.test(line) && line.split('`').length % 2 === 1));
  return lines
    .map(({ line, code }) => (code ? line : line.split(/(`[^`]*`)/).map((part, i) => (i % 2 ? (plain ? part : codeSpan(part)) : escapeKeepingImages(part))).join('')))
    .join('\n');
}

/** A text whose last code fence is closed: what comes after it is not code. */
function closed(text) {
  const fences = fenceReader();
  for (const line of text.split('\n')) fences.read(line);
  return fences.open() ? `${text}\n${' '.repeat(fences.open().at)}${fences.open().mark}` : text;
}

/** Fenced code block whose fence is longer than any backtick run inside. */
function fence(code, lang) {
  const runs = String(code).match(/`+/g) || [];
  const len = Math.max(3, ...runs.map(r => r.length + 1));
  const f = '`'.repeat(len);
  return `${f}${lang || ''}\n${code}\n${f}`;
}

function table(headers, rows) {
  if (!rows.length) return '';
  const lines = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`];
  for (const r of rows) lines.push(`| ${r.map(cell).join(' | ')} |`);
  return lines.join('\n');
}

const AI_NOTE = '_Description generated by AI._';
const aiSuffix = (e, markAi) => (markAi && e.descriptionSource === 'ai' ? ' _(AI)_' : '');

function kvTable(list, markAi = false) {
  const hasDesc = list.some(e => e.description);
  return hasDesc
    ? table(['Name', 'Value', 'Description'], list.map(e => [e.key, e.value, e.description ? `${e.description}${aiSuffix(e, markAi)}` : '']))
    : table(['Name', 'Value'], list.map(e => [e.key, e.value]));
}

function authLines(auth) {
  if (!auth || auth.type === 'noauth') return [];
  const lines = [`**Authentication:** ${AUTH_LABELS[auth.type] || auth.type}${auth.source !== 'request' ? ` (inherited from ${auth.source})` : ''}`];
  if (auth.type === 'apikey') lines.push('', `Sent in ${auth.in}: \`${span(auth.name)}\``);
  if (auth.oauth2) {
    const o = auth.oauth2;
    lines.push('', `Grant type: \`${span(o.grantType)}\``);
    if (o.authorizationUrl) lines.push(`Authorization URL: \`${span(o.authorizationUrl)}\``);
    if (o.tokenUrl) lines.push(`Token URL: \`${span(o.tokenUrl)}\``);
    if (o.scopes && o.scopes.length) lines.push(`Scopes: ${o.scopes.map(s => `\`${span(s)}\``).join(', ')}`);
  }
  if (auth.fields && auth.fields.length) {
    lines.push('', table(['Field', 'Value'], auth.fields.map(f => [FIELD_LABELS[f.key] || f.key, f.value])));
  }
  return lines;
}

function bodyLines(body, markAi = false) {
  if (!body) return [];
  const lines = ['**Body**', ''];
  if (body.mode === 'raw') {
    lines.push(`Mode: raw (${body.language || 'text'})`, '', fence(body.raw || '', LANG_MAP[body.language] || ''));
  } else if (body.mode === 'urlencoded' || body.mode === 'formdata') {
    lines.push(`Mode: ${body.mode}`, '', kvTable(body.fields || [], markAi) || '_No fields_');
  } else if (body.mode === 'graphql') {
    lines.push('Mode: GraphQL', '', fence(body.graphql.query, 'graphql'));
    if (body.graphql.variables) lines.push('', '**Variables**', '', fence(body.graphql.variables, 'json'));
  } else if (body.mode === 'file') {
    lines.push('Mode: binary file');
  }
  return lines;
}

function exampleLines(examples) {
  const lines = [];
  for (const ex of examples) {
    lines.push(`**Example: ${inline(ex.name)}**${ex.status || ex.code ? ` (${[ex.code, ex.status].filter(Boolean).join(' ')})` : ''}`, '');
    if (ex.originalRequest && (ex.originalRequest.method || ex.originalRequest.url)) {
      lines.push(`Request: \`${span([ex.originalRequest.method, ex.originalRequest.url].filter(Boolean).join(' '))}\``, '');
    }
    if (ex.headers.length) lines.push(kvTable(ex.headers), '');
    if (ex.body) lines.push(fence(ex.body, LANG_MAP[ex.language] || ''), '');
  }
  return lines;
}

function requestLines(req, level, options, deps, warnings) {
  const h = '#'.repeat(Math.min(level, 6));
  const lines = [`${h} ${inline(req.name)}`, '', `\`${span(req.method)} ${span(req.fullUrl)}\``, ''];
  const markAi = options.markAiContent !== false;
  if (req.description) lines.push(prose(req.description), '', ...(markAi && req.descriptionSource === 'ai' ? [AI_NOTE, ''] : []));
  const auth = authLines(req.auth);
  if (auth.length) lines.push(...auth, '');
  if (req.pathVariables.length) lines.push('**Path variables**', '', kvTable(req.pathVariables, markAi), '');
  if (req.query.length) lines.push('**Query parameters**', '', kvTable(req.query, markAi), '');
  if (req.headers.length) lines.push('**Headers**', '', kvTable(req.headers, markAi), '');
  const body = bodyLines(req.body, markAi);
  if (body.length) lines.push(...body, '');
  const ex = exampleLines(req.examples);
  if (ex.length) lines.push(...ex);
  for (const s of buildSnippets(req, options, deps, warnings)) {
    lines.push(`**${inline(s.label)}**`, '', fence(s.code, ''), '');
  }
  return lines;
}

function renderNodes(nodes, level, options, deps, warnings) {
  const lines = [];
  for (const n of nodes) {
    if (n.type === 'folder') {
      lines.push(`${'#'.repeat(Math.min(level, 6))} ${inline(n.name)}`, '');
      if (n.description) lines.push(prose(n.description), '', ...(options.markAiContent !== false && n.descriptionSource === 'ai' ? [AI_NOTE, ''] : []));
      lines.push(...renderNodes(n.children || [], level + 1, options, deps, warnings));
    } else {
      lines.push(...requestLines(n.request, level, options, deps, warnings));
    }
  }
  return lines;
}

function toc(nodes, depth, lines) {
  for (const n of nodes) {
    lines.push(`${'  '.repeat(depth)}- ${n.type === 'request' ? `\`${span(n.request.method)}\` ` : ''}${inline(n.name)}`);
    if (n.children) toc(n.children, depth + 1, lines);
  }
}

function renderMarkdown(model, options, deps) {
  const warnings = [];
  const lines = [`# ${inline(model.title)}`, ''];
  if (model.description) lines.push(prose(model.description), '', ...(options.markAiContent !== false && model.descriptionSource === 'ai' ? [AI_NOTE, ''] : []));
  const auth = authLines(model.auth);
  if (auth.length) lines.push(...auth, '');
  if (model.variables.length) lines.push('## Variables', '', kvTable(model.variables), '');
  if (model.tree.length) {
    lines.push('## Contents', '');
    toc(model.tree, 0, lines);
    lines.push('');
  }
  lines.push(...renderNodes(model.tree, 2, options, deps, warnings));
  return { content: `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`, warnings };
}

module.exports = { renderMarkdown, fence, inline, span, prose, closed, table };
