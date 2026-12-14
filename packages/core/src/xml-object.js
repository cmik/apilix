'use strict';

/**
 * XML text -> plain JSON value, so a response schema can check an XML response.
 * Pure. The text is untrusted, so the parser is written by hand and strict:
 *  - no DTD, no `<!ENTITY>`: a document that declares a DOCTYPE is refused (no external entity, no entity that expands);
 *  - only the five predefined entities and numeric character references are decoded;
 *  - the size, the depth, the number of elements and of attributes are bounded;
 *  - linear scan with indexOf and plain loops, no regular expression on the input.
 *
 * Shape (documented in the wiki):
 *  - the document becomes `{ "<root name>": <value of the root> }`;
 *  - an element with only text is that text, as a string (XML has no types: `<id>7</id>` is `"7"`);
 *  - an empty element is `""`;
 *  - attributes become `"@name"` keys; with attributes and text the text is `"#text"`;
 *  - children with the same name become an array, a single child stays a value;
 *  - text next to child elements goes to `"#text"` (trimmed, dropped when blank).
 */

const MAX_CHARS = 5 * 1024 * 1024;
const MAX_DEPTH = 100;
const MAX_ELEMENTS = 50000;
const MAX_ATTRIBUTES = 100;
const MAX_NAME = 200;

class XmlError extends Error {}

const WHITESPACE = ' \t\r\n';
const isSpace = (c) => c !== undefined && WHITESPACE.includes(c);
const NAME_STOP = ' \t\r\n<>&\'"=/!?';

/** Does this text look like an XML document (and not JSON or plain text)? */
function looksLikeXml(text) {
  if (typeof text !== 'string') return false;
  let i = 0;
  while (i < text.length && (isSpace(text[i]) || text.charCodeAt(i) === 0xFEFF)) i++;
  if (text[i] !== '<') return false;
  // An HTML page (an error page from a proxy, for example) is not XML: say "not JSON", not "DOCTYPE refused".
  const head = text.slice(i, i + 15).toLowerCase();
  return !(head.startsWith('<!doctype html') || head.startsWith('<html'));
}

function decodeText(raw, at) {
  if (!raw.includes('&')) return raw;
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf('&', i);
    if (amp < 0) { out += raw.slice(i); break; }
    out += raw.slice(i, amp);
    const semi = raw.indexOf(';', amp + 1);
    if (semi < 0 || semi - amp > 12) throw new XmlError(`Bad entity near position ${at + amp}`);
    const name = raw.slice(amp + 1, semi);
    if (name === 'lt') out += '<';
    else if (name === 'gt') out += '>';
    else if (name === 'amp') out += '&';
    else if (name === 'quot') out += '"';
    else if (name === 'apos') out += '\'';
    else if (name[0] === '#') {
      const hex = name[1] === 'x' || name[1] === 'X';
      const digits = name.slice(hex ? 2 : 1);
      let code = 0;
      let ok = digits.length > 0;
      for (const ch of digits) {
        const d = parseInt(ch, hex ? 16 : 10);
        if (Number.isNaN(d)) { ok = false; break; }
        code = code * (hex ? 16 : 10) + d;
      }
      if (!ok || code < 1 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) throw new XmlError(`Bad character reference near position ${at + amp}`);
      out += String.fromCodePoint(code);
    } else {
      throw new XmlError(`The entity "&${name.slice(0, 20)};" is not allowed`);
    }
    i = semi + 1;
  }
  return out;
}

// XML names: a letter, "_" or ":" first, then also digits, "-" and ".". Anything above ASCII is accepted as a letter.
function isNameStart(c) { return c > 127 || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 58; }
function isNameChar(c) { return isNameStart(c) || (c >= 48 && c <= 57) || c === 45 || c === 46; }

function readName(text, i) {
  let j = i;
  while (j < text.length && !NAME_STOP.includes(text[j])) j++;
  if (j === i) throw new XmlError(`A name is expected at position ${i}`);
  if (j - i > MAX_NAME) throw new XmlError('A name is too long');
  if (!isNameStart(text.charCodeAt(i))) {
    // "@" and "#" start the keys this shape uses for attributes and text.
    if (text[i] === '@' || text[i] === '#') throw new XmlError(`A name cannot start with "${text[i]}"`);
    throw new XmlError(`"${text.slice(i, i + 1)}" cannot start a name`);
  }
  for (let k = i + 1; k < j; k++) if (!isNameChar(text.charCodeAt(k))) throw new XmlError(`"${text[k]}" is not allowed in a name`);
  return [text.slice(i, j), j];
}

/** Add `value` under `key`; a second value under the same key turns into an array. Own properties only. */
function addChild(target, key, value) {
  if (!Object.prototype.hasOwnProperty.call(target, key)) { target[key] = value; return; }
  if (Array.isArray(target[key]) && target[key].__many) target[key].push(value);
  else {
    const list = [target[key], value];
    Object.defineProperty(list, '__many', { value: true, enumerable: false });
    target[key] = list;
  }
}

/**
 * @param {string} text
 * @returns {{ ok: true, data: any } | { ok: false, error: string }}
 */
function xmlToObject(text) {
  try {
    if (typeof text !== 'string') throw new XmlError('The body is not text');
    if (text.length > MAX_CHARS) throw new XmlError('The document is too large');
    let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
    const stack = []; // { name, node, attrs, text, hasChildren }
    let elements = 0;
    let root = null;

    // Whitespace that was literal text around the content is dropped; what came from CDATA or a character
    // reference (`&#32;`) is kept as written. Each part says how much literal whitespace sits at each end.
    const trimmed = (parts) => {
      const list = parts.map(p => ({ ...p }));
      for (const p of list) {
        if (p.lead === undefined) break; // CDATA: stops the trim
        if (p.lead >= p.s.length) { p.s = ''; continue; }
        p.s = p.s.slice(p.lead);
        break;
      }
      for (let k = list.length - 1; k >= 0; k--) {
        const p = list[k];
        if (p.lead === undefined) break;
        if (p.s === '') continue;
        if (p.trail >= p.s.length) { p.s = ''; continue; }
        p.s = p.s.slice(0, p.s.length - p.trail);
        break;
      }
      return list.map(p => p.s).join('');
    };

    const finish = (frame) => {
      const { node, attrs, textParts, hasChildren } = frame;
      const joined = trimmed(textParts);
      const hasAttrs = Object.keys(attrs).length > 0;
      if (!hasChildren && !hasAttrs) return joined;
      const out = Object.create(null);
      for (const k of Object.keys(attrs)) out[`@${k}`] = attrs[k];
      for (const k of Object.keys(node)) out[k] = node[k];
      if (joined.trim() !== '') out['#text'] = joined;
      return out;
    };

    while (i < text.length) {
      const lt = text.indexOf('<', i);
      const chunk = text.slice(i, lt < 0 ? text.length : lt);
      if (chunk !== '') {
        if (stack.length === 0) {
          if (chunk.trim() !== '') throw new XmlError('Text outside the root element');
        } else {
          const raw = chunk;
          let lead = 0;
          while (lead < raw.length && isSpace(raw[lead])) lead++;
          let trail = 0;
          while (trail < raw.length - lead && isSpace(raw[raw.length - 1 - trail])) trail++;
          if (lead === raw.length) trail = raw.length; // only whitespace: it can go from either end
          stack[stack.length - 1].textParts.push({ s: decodeText(raw, i), lead, trail });
        }
      }
      if (lt < 0) break;
      i = lt;
      if (text.startsWith('<!--', i)) {
        const end = text.indexOf('-->', i + 4);
        if (end < 0) throw new XmlError('A comment is not closed');
        i = end + 3;
      } else if (text.startsWith('<![CDATA[', i)) {
        const end = text.indexOf(']]>', i + 9);
        if (end < 0) throw new XmlError('A CDATA section is not closed');
        if (stack.length === 0) throw new XmlError('Text outside the root element');
        stack[stack.length - 1].textParts.push({ s: text.slice(i + 9, end) });
        i = end + 3;
      } else if (text.startsWith('<?', i)) {
        const end = text.indexOf('?>', i + 2);
        if (end < 0) throw new XmlError('A processing instruction is not closed');
        i = end + 2;
      } else if (text.startsWith('<!', i)) {
        throw new XmlError('A DOCTYPE or an entity declaration is not allowed');
      } else if (text.startsWith('</', i)) {
        const [name, j] = readName(text, i + 2);
        let k = j;
        while (isSpace(text[k])) k++;
        if (text[k] !== '>') throw new XmlError(`The closing tag </${name}> is malformed`);
        const frame = stack.pop();
        if (!frame || frame.name !== name) throw new XmlError(`The closing tag </${name}> does not match`);
        const value = finish(frame);
        if (stack.length === 0) root = { name, value };
        else {
          const parent = stack[stack.length - 1];
          parent.hasChildren = true;
          addChild(parent.node, name, value);
        }
        i = k + 1;
      } else {
        if (++elements > MAX_ELEMENTS) throw new XmlError('The document has too many elements');
        const [name, j] = readName(text, i + 1);
        if (stack.length >= MAX_DEPTH) throw new XmlError('The document is nested too deeply');
        if (stack.length === 0 && root) throw new XmlError('More than one root element');
        const attrs = Object.create(null);
        let count = 0;
        let k = j;
        let selfClosing = false;
        for (;;) {
          while (isSpace(text[k])) k++;
          if (k >= text.length) throw new XmlError(`The tag <${name}> is not closed`);
          if (text[k] === '>') { k++; break; }
          if (text[k] === '/' && text[k + 1] === '>') { selfClosing = true; k += 2; break; }
          if (++count > MAX_ATTRIBUTES) throw new XmlError('An element has too many attributes');
          const [attr, afterName] = readName(text, k);
          k = afterName;
          while (isSpace(text[k])) k++;
          if (text[k] !== '=') throw new XmlError(`The attribute "${attr}" has no value`);
          k++;
          while (isSpace(text[k])) k++;
          const quote = text[k];
          if (quote !== '"' && quote !== '\'') throw new XmlError(`The value of "${attr}" is not quoted`);
          const end = text.indexOf(quote, k + 1);
          if (end < 0) throw new XmlError(`The value of "${attr}" is not closed`);
          const raw = text.slice(k + 1, end);
          if (raw.includes('<')) throw new XmlError(`The value of "${attr}" holds a "<"`);
          if (Object.prototype.hasOwnProperty.call(attrs, attr)) throw new XmlError(`The attribute "${attr}" is repeated`);
          attrs[attr] = decodeText(raw, k + 1);
          k = end + 1;
        }
        const frame = { name, node: Object.create(null), attrs, textParts: [], hasChildren: false };
        i = k;
        if (selfClosing) {
          const value = finish(frame);
          if (stack.length === 0) root = { name, value };
          else {
            const parent = stack[stack.length - 1];
            parent.hasChildren = true;
            addChild(parent.node, name, value);
          }
        } else {
          stack.push(frame);
        }
      }
    }
    if (stack.length > 0) throw new XmlError(`The element <${stack[stack.length - 1].name}> is not closed`);
    if (!root) throw new XmlError('No root element');
    // A plain-object copy: names such as __proto__ become ordinary keys and nothing downstream sees a null prototype.
    return { ok: true, data: JSON.parse(JSON.stringify({ [root.name]: root.value })) };
  } catch (err) {
    if (err instanceof XmlError) return { ok: false, error: err.message };
    return { ok: false, error: 'The document could not be read' };
  }
}

/**
 * A schema inferred from XML samples, made to accept an element once or repeated. In the converted object one
 * `<item>` is a value and two are an array, so a schema inferred from a response with one of them would
 * reject the next response with two. Every child element (not the root, not `@attributes`, not `#text`)
 * becomes `anyOf: [T, { type: 'array', items: T }]`.
 */
function widenInferredSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || depth > MAX_DEPTH + 2) return schema;
  const out = { ...schema };
  if (out.properties && typeof out.properties === 'object') {
    const props = {};
    for (const [key, sub] of Object.entries(out.properties)) {
      const inner = widenInferredSchema(sub, depth + 1);
      const isElement = depth > 0 && key[0] !== '@' && key[0] !== '#';
      if (!isElement) { props[key] = inner; continue; }
      const item = inner && inner.type === 'array' && inner.items ? inner.items : inner;
      props[key] = { anyOf: [item, { type: 'array', items: item }] };
    }
    out.properties = props;
  }
  if (out.items) out.items = widenInferredSchema(out.items, depth + 1);
  return out;
}

module.exports = { xmlToObject, looksLikeXml, widenInferredSchema, MAX_CHARS };
