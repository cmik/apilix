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
  while (i < text.length && (isSpace(text[i]) || text[i] === '﻿')) i++;
  return text[i] === '<';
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

function readName(text, i) {
  let j = i;
  while (j < text.length && !NAME_STOP.includes(text[j])) j++;
  if (j === i) throw new XmlError(`A name is expected at position ${i}`);
  if (j - i > MAX_NAME) throw new XmlError('A name is too long');
  // "@" and "#" start the keys this shape uses for attributes and text.
  if (text[i] === '@' || text[i] === '#') throw new XmlError(`A name cannot start with "${text[i]}"`);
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

    const finish = (frame) => {
      const { node, attrs, textParts, hasChildren } = frame;
      const joined = textParts.join('');
      const hasAttrs = Object.keys(attrs).length > 0;
      if (!hasChildren && !hasAttrs) return joined.trim();
      const out = Object.create(null);
      for (const k of Object.keys(attrs)) out[`@${k}`] = attrs[k];
      for (const k of Object.keys(node)) out[k] = node[k];
      const t = joined.trim();
      if (t !== '') out['#text'] = t;
      return out;
    };

    while (i < text.length) {
      const lt = text.indexOf('<', i);
      const chunk = text.slice(i, lt < 0 ? text.length : lt);
      if (chunk !== '') {
        if (stack.length === 0) {
          if (chunk.trim() !== '') throw new XmlError('Text outside the root element');
        } else {
          stack[stack.length - 1].textParts.push(decodeText(chunk, i));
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
        stack[stack.length - 1].textParts.push(text.slice(i + 9, end));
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

module.exports = { xmlToObject, looksLikeXml, MAX_CHARS };
