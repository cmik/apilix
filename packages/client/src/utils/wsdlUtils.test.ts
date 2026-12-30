// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { buildEnvelope, parseWsdl, parseWsdlToCollection, type WsdlOperation } from './wsdlUtils';

const SOAP11 = 'http://schemas.xmlsoap.org/wsdl/soap/';
const SOAP12 = 'http://schemas.xmlsoap.org/wsdl/soap12/';

function wsdl({ prefix = 'soap', ns = SOAP11, extraNs = '', field = '<xs:element name="id" type="xs:int"/>' } = {}): string {
  return `<?xml version="1.0"?>
<definitions xmlns="http://schemas.xmlsoap.org/wsdl/" xmlns:${prefix}="${ns}" ${extraNs} xmlns:tns="urn:x" xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:x">
  <types><xs:schema><xs:element name="GetUser"><xs:complexType><xs:sequence>${field}</xs:sequence></xs:complexType></xs:element></xs:schema></types>
  <message name="In"><part name="p" element="tns:GetUser"/></message>
  <portType name="P"><operation name="GetUser"><input message="tns:In"/></operation></portType>
  <binding name="B" type="tns:P"><${prefix}:binding transport="http"/><operation name="GetUser"><${prefix}:operation soapAction="urn:get"/></operation></binding>
  <service name="Users"><port name="Q" binding="tns:B"><${prefix}:address location="https://x.test/soap"/></port></service>
</definitions>`;
}

const versionOf = (xml: string) => parseWsdlToCollection(xml).items[0].request?.body?.soap?.version;
const operation = (over: Partial<WsdlOperation>): WsdlOperation =>
  ({ name: 'GetUser', soapAction: '', namespace: 'urn:x', bodyElement: 'GetUser', inputParts: [], ...over });
const isXml = (text: string) => !new DOMParser().parseFromString(text, 'text/xml').querySelector('parsererror');

describe('WSDL import', () => {
  it('builds one request per operation', () => {
    const { collectionName, items } = parseWsdlToCollection(wsdl());
    expect(collectionName).toBe('Users');
    expect(items).toHaveLength(1);
    expect(items[0].request?.url).toEqual({ raw: 'https://x.test/soap' });
    expect(items[0].request?.body?.raw).toContain('<id>int</id>');
  });

  it('finds SOAP 1.2 from the binding, whatever its prefix', () => {
    expect(versionOf(wsdl())).toBe('1.1');
    expect(versionOf(wsdl({ prefix: 'soap12', ns: SOAP12 }))).toBe('1.2');
    expect(versionOf(wsdl({ prefix: 's', ns: SOAP12 }))).toBe('1.2');
  });

  it('stays on SOAP 1.1 when the 1.2 namespace is only declared', () => {
    expect(versionOf(wsdl({ extraNs: `xmlns:soap12="${SOAP12}"` }))).toBe('1.1');
  });

  it('writes a valid envelope from a namespace with special characters', () => {
    const op = operation({ namespace: 'http://x.test/?a=1&b="2"' });
    for (const v of ['1.1', '1.2'] as const) {
      const text = buildEnvelope(op, v);
      expect(text).toContain('xmlns:tns="http://x.test/?a=1&amp;b=&quot;2&quot;"');
      expect(isXml(text)).toBe(true);
    }
  });

  it('does not let a name of the file add elements', () => {
    const op = operation({ inputParts: [{ name: 'a><b', type: 'x<y' }] });
    const text = buildEnvelope(op, '1.1');
    expect(text).toContain('<a__b>x&lt;y</a__b>');
    expect(isXml(text)).toBe(true);
  });

  it('keeps every valid name and repairs the others', () => {
    const cases = [['col\u00b7lecci\u00f3', 'col\u00b7lecci\u00f3'], ['a\u200cb', 'a\u200cb'], ['x-1.y', 'x-1.y'], ['1a', '_1a'], ['a:b', 'a_b'], ['a\u00bd', 'a_']];
    for (const [name, expected] of cases) {
      const text = buildEnvelope(operation({ inputParts: [{ name, type: 'int' }] }), '1.1');
      expect(text).toContain(`<${expected}>int</${expected}>`);
      expect(isXml(text)).toBe(true);
    }
  });

  it('accepts types named like object members', () => {
    for (const type of ['constructor', '__proto__', 'toString']) {
      const [op] = parseWsdl(wsdl({ field: `<xs:element name="a" type="${type}"/>` }));
      expect(buildEnvelope(op, '1.1')).toContain(`<a>${type}</a>`);
    }
  });

  it('bounds the envelope when types multiply', () => {
    const complexTypes = Object.fromEntries(Array.from({ length: 40 }, (_, i) =>
      [`T${i}`, [{ name: 'a', type: `T${i + 1}` }, { name: 'b', type: `T${i + 1}` }]]));
    const op = operation({ complexTypes, inputParts: [{ name: 'r', type: 'T0' }] });
    const text = buildEnvelope(op, '1.1');
    expect(text.split('\n').length).toBeLessThan(5000);
    expect(text).toContain('not expanded, the envelope is too large');
    expect(isXml(text)).toBe(true);
  });
});
