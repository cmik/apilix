'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { xmlToObject, looksLikeXml } = require('../src/xml-object');

const ok = (xml) => { const r = xmlToObject(xml); assert.equal(r.ok, true, JSON.stringify(r)); return r.data; };
const bad = (xml) => { const r = xmlToObject(xml); assert.equal(r.ok, false, JSON.stringify(r)); return r.error; };

test('text elements are strings, nesting is objects, the root name is kept', () => {
  assert.deepEqual(ok('<?xml version="1.0"?><order><id>7</id><name> Rex </name><empty/><blank></blank></order>'), { order: { id: '7', name: 'Rex', empty: '', blank: '' } });
});

test('attributes are @keys, with text it is #text', () => {
  assert.deepEqual(ok('<a id="1" kind=\'x\'><b n="2">hi</b><c n="3"/></a>'), { a: { '@id': '1', '@kind': 'x', b: { '@n': '2', '#text': 'hi' }, c: { '@n': '3' } } });
});

test('repeated children become an array, one child stays a value, order is kept', () => {
  assert.deepEqual(ok('<l><i>1</i><i>2</i><i>3</i></l>'), { l: { i: ['1', '2', '3'] } });
  assert.deepEqual(ok('<l><i>1</i></l>'), { l: { i: '1' } });
});

test('mixed content: text beside children goes to #text, blank text is dropped', () => {
  assert.deepEqual(ok('<p>Hello <b>big</b> world</p>'), { p: { b: 'big', '#text': 'Hello  world' } });
  assert.deepEqual(ok('<p>\n  <b>x</b>\n</p>'), { p: { b: 'x' } });
});

test('entities, character references, CDATA, comments and the declaration', () => {
  assert.deepEqual(ok('<a><!-- note --><b>&lt;x&gt; &amp; &quot;q&quot; &apos;s&apos; &#65;&#x42;</b><c><![CDATA[<raw> & stuff]]></c></a>'), { a: { b: '<x> & "q" \'s\' AB', c: '<raw> & stuff' } });
});

test('namespaces are kept as written', () => {
  assert.deepEqual(ok('<s:Envelope xmlns:s="http://x"><s:Body><m:Get xmlns:m="http://y">1</m:Get></s:Body></s:Envelope>'),
    { 's:Envelope': { '@xmlns:s': 'http://x', 's:Body': { 'm:Get': { '@xmlns:m': 'http://y', '#text': '1' } } } });
});

test('a DOCTYPE or an entity declaration is refused: no external entity, no entity expansion', () => {
  assert.match(bad('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>'), /DOCTYPE or an entity declaration/);
  assert.match(bad('<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol">]><lolz>&lol;</lolz>'), /not allowed/);
  assert.match(bad('<a>&custom;</a>'), /not allowed/);
  assert.match(bad('<a>&#0;</a>'), /character reference/);
  assert.match(bad('<a>&#xD800;</a>'), /character reference/);
  assert.match(bad('<a>&unterminated</a>'), /Bad entity/);
});

test('malformed documents say what is wrong', () => {
  assert.match(bad('<a><b></a>'), /does not match/);
  assert.match(bad('<a>'), /not closed/);
  assert.match(bad('<a/><b/>'), /More than one root/);
  assert.match(bad('text<a/>'), /Text outside/);
  assert.match(bad(''), /No root/);
  assert.match(bad('<a x=1/>'), /not quoted/);
  assert.match(bad('<a x="1" x="2"/>'), /repeated/);
  assert.match(bad('<a x="<"/>'), /holds a "<"/);
  assert.match(bad('<a><!-- open'), /comment is not closed/);
  assert.match(bad('<@a/>'), /cannot start with/);
});

test('limits: depth, number of elements, attributes, size', () => {
  assert.match(bad('<a>'.repeat(150) + '</a>'.repeat(150)), /too deeply/);
  assert.match(bad(`<r>${'<i/>'.repeat(50001)}</r>`), /too many elements/);
  assert.match(bad(`<a ${Array.from({ length: 101 }, (_, i) => `x${i}="1"`).join(' ')}/>`), /too many attributes/);
  assert.match(bad(`<a>${'x'.repeat(5 * 1024 * 1024)}</a>`), /too large/);
});

test('a hostile document: __proto__ names are plain keys and pollute nothing; a long run of "<" is fast', () => {
  const data = ok('<__proto__><__proto__>x</__proto__><y/></__proto__>');
  assert.deepEqual(Object.keys(data), ['__proto__']);
  assert.equal(Object.getPrototypeOf(data), Object.prototype);
  assert.equal({}.x, undefined);
  const t0 = Date.now();
  bad('<'.repeat(200000));
  bad('<a ' + 'x="1" '.repeat(50) + '<'.repeat(100000));
  assert.ok(Date.now() - t0 < 1000);
});

test('looksLikeXml', () => {
  assert.equal(looksLikeXml('  \n<a/>'), true);
  assert.equal(looksLikeXml('﻿<a/>'), true);
  assert.equal(looksLikeXml('{"a":1}'), false);
  assert.equal(looksLikeXml('hello <b>'), false);
  assert.equal(looksLikeXml(undefined), false);
});
