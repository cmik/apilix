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
      [`T${i}`, ['a', 'b'].map(name => ({ name, type: `T${i + 1}`, typeKey: `T${i + 1}` }))]));
    const op = operation({ complexTypes, inputParts: [{ name: 'r', type: 'T0', typeKey: 'T0' }] });
    const text = buildEnvelope(op, '1.1');
    expect(text.split('\n').length).toBeLessThan(5000);
    expect(text).toContain('not expanded, the envelope is too large');
    expect(isXml(text)).toBe(true);
  });
});

describe('WSDL import: ports, namespaces and references', () => {
  const NS = `xmlns="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="${SOAP11}" xmlns:soap12="${SOAP12}" xmlns:http="http://schemas.xmlsoap.org/wsdl/http/" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:tns="urn:svc" xmlns:t="urn:types" xmlns:o="urn:other"`;
  const service = (ports: string) => `<service name="S">${ports}</service>`;
  const binding = (name: string, prefix: string, action: string, type = 'P') =>
    `<binding name="${name}" type="tns:${type}"><${prefix}:binding/><operation name="Get"><${prefix}:operation ${prefix === 'http' ? 'location="/Get"' : `soapAction="${action}"`}/></operation></binding>`;
  const file = (schemas: string, rest: string) => `<definitions ${NS} targetNamespace="urn:svc"><types>${schemas}</types>
    <message name="In"><part name="p" element="t:Get"/></message>
    <portType name="P"><operation name="Get"><input message="tns:In"/></operation></portType>${rest}</definitions>`;
  const port = (b: string, prefix: string, url: string) => `<port name="${b}" binding="tns:${b}"><${prefix}:address location="${url}"/></port>`;
  const schema = (body: string, attrs = 'targetNamespace="urn:types"') => `<xs:schema ${attrs}>${body}</xs:schema>`;
  const get = (fields: string) => `<xs:element name="Get"><xs:complexType><xs:sequence>${fields}</xs:sequence></xs:complexType></xs:element>`;
  const envelope = (schemas: string) => buildEnvelope(parseWsdl(file(schemas, binding('B', 'soap', 'a')))[0], '1.1');
  const ID = '<xs:element name="id" type="xs:int"/>';

  it('takes version, address and action from the same port', () => {
    const bindings = binding('B12', 'soap12', 'a12') + binding('B11', 'soap', 'a11');
    const first11 = parseWsdlToCollection(file(schema(get(ID)), bindings + service(port('B11', 'soap', 'https://x.test/basic') + port('B12', 'soap12', 'https://x.test/ws'))));
    expect(first11.items).toHaveLength(1);
    expect(first11.items[0].request?.url).toEqual({ raw: 'https://x.test/basic' });
    expect(first11.items[0].request?.body?.soap).toMatchObject({ version: '1.1', action: 'a11' });
    const first12 = parseWsdlToCollection(file(schema(get(ID)), bindings + service(port('B12', 'soap12', 'https://x.test/ws') + port('B11', 'soap', 'https://x.test/basic'))));
    expect(first12.items[0].request?.url).toEqual({ raw: 'https://x.test/ws' });
    expect(first12.items[0].request?.body?.soap).toMatchObject({ version: '1.2', action: 'a12' });
  });

  it('ignores the HTTP bindings of a SOAP service', () => {
    const xml = file(schema(get(ID)), '<portType name="H"><operation name="Get"/></portType>' + binding('BH', 'http', '', 'H') + binding('B', 'soap', 'a')
      + service(port('BH', 'http', 'https://x.test/http') + port('B', 'soap', 'https://x.test/soap')));
    expect(parseWsdlToCollection(xml).items[0].request?.url).toEqual({ raw: 'https://x.test/soap' });
    expect(parseWsdl(xml)).toMatchObject([{ bodyElement: 'Get', actions: { '1.1': 'a' } }]);
  });

  it('uses the namespace of the schema that declares the body element', () => {
    const text = envelope(schema(get(ID)));
    expect(text).toContain('xmlns:tns="urn:types"');
    expect(text).toContain('<tns:Get>\n      <id>int</id>');
  });

  it('takes the namespace from the reference when the schema is in another file', () => {
    expect(envelope('')).toContain('xmlns:tns="urn:types"');
  });

  it('prefixes the fields when the schema or the element is qualified', () => {
    const qualified = 'targetNamespace="urn:types" elementFormDefault="qualified"';
    expect(envelope(schema(get(ID + '<xs:element name="raw" form="unqualified"/>'), qualified))).toMatch(/<tns:id>int<\/tns:id>\s+<raw>string<\/raw>/);
    expect(envelope(schema(get(ID + '<xs:element name="q" form="qualified"/>')))).toMatch(/<id>int<\/id>\s+<tns:q>string<\/tns:q>/);
  });

  it('writes no prefix without a namespace', () => {
    const text = buildEnvelope(operation({ namespace: '', inputParts: [{ name: 'id', type: 'int' }] }), '1.1');
    expect(text).toContain('<GetUser>\n      <id>int</id>');
    expect(isXml(text)).toBe(true);
  });

  it('expands references, types of other schemas and inline types', () => {
    const other = schema('<xs:complexType name="Address"><xs:sequence><xs:element name="city" type="xs:string"/></xs:sequence></xs:complexType><xs:element name="Address" type="o:Address"/>', 'targetNamespace="urn:other" elementFormDefault="qualified"');
    const text = envelope(schema(get('<xs:element ref="o:Address"/><xs:element ref="o:Missing"/><xs:element name="box"><xs:complexType><xs:sequence><xs:element name="w" type="xs:int"/></xs:sequence></xs:complexType></xs:element>')) + other);
    expect(text).toContain('xmlns:ns1="urn:other"');
    expect(text.replace(/\s+/g, '')).toContain('<ns1:Address><ns1:city>string</ns1:city></ns1:Address><ns1:Missing>string</ns1:Missing><box><w>int</w></box>');
  });

  it('does not mix two types with the same name', () => {
    const type = (field: string) => `<xs:complexType name="T"><xs:sequence><xs:element name="${field}" type="xs:int"/></xs:sequence></xs:complexType>`;
    const text = envelope(schema(type('mine') + get('<xs:element name="a" type="t:T"/><xs:element name="b" type="o:T"/>')) + schema(type('theirs'), 'targetNamespace="urn:other"'));
    expect(text.replace(/\s+/g, '')).toContain('<a><mine>int</mine></a><b><theirs>int</theirs></b>');
  });

  it('stops on a reference that contains itself', () => {
    const text = envelope(schema(get('<xs:element ref="t:Node"/>') + '<xs:element name="Node"><xs:complexType><xs:sequence><xs:element ref="t:Node"/></xs:sequence></xs:complexType></xs:element>'));
    expect(text.replace(/\s+/g, '')).toContain('<tns:Node><tns:Node>string</tns:Node></tns:Node>');
  });

  it('writes the parts of an RPC operation without a namespace', () => {
    const xml = `<definitions ${NS} targetNamespace="urn:svc"><message name="In"><part name="id" type="xs:int"/></message>
      <portType name="P"><operation name="Get"><input message="tns:In"/></operation></portType>
      <binding name="B" type="tns:P"><soap:binding style="rpc"/><operation name="Get"><soap:operation soapAction=""/><input><soap:body use="literal" namespace="urn:rpc"/></input></operation></binding></definitions>`;
    const text = buildEnvelope(parseWsdl(xml)[0], '1.1');
    expect(text).toContain('xmlns:tns="urn:rpc"');
    expect(text).toContain('<tns:Get>\n      <id/>');
  });

  const flat = (text: string) => text.replace(/\s+/g, '');

  it('gives the action of each version', () => {
    const [op] = parseWsdl(file(schema(get(ID)), binding('B11', 'soap', 'a11') + binding('B12', 'soap12', 'a12') + service(port('B12', 'soap12', 'https://x.test/ws') + port('B11', 'soap', 'https://x.test/basic'))));
    expect(op).toMatchObject({ version: '1.2', soapAction: 'a12', actions: { '1.1': 'a11', '1.2': 'a12' } });
  });

  it('does not take an element or a type of another namespace', () => {
    // t:Get is in a file that is not loaded; o:Get is another element
    const text = envelope(schema(get(ID), 'targetNamespace="urn:other"'));
    expect(text).toContain('xmlns:tns="urn:types"');
    expect(text).toContain('<!-- parameters -->');
    // a schema without a targetNamespace takes the one of the reference
    expect(flat(envelope(schema(get(ID), '')))).toContain('xmlns:tns="urn:types"><soap:Header/><soap:Body><tns:Get><id>int</id>');
  });

  it('uses the target namespace for an element without a prefix', () => {
    const xml = file('', binding('B', 'soap', 'a')).replace('element="t:Get"', 'element="Get"');
    expect(buildEnvelope(parseWsdl(xml)[0], '1.1')).toContain('xmlns:tns="urn:svc"');
  });

  it('writes the fields of the base type first', () => {
    const type = (name: string, base: string, field: string) => `<xs:complexType name="${name}"><xs:complexContent><xs:extension base="t:${base}"><xs:sequence>${field}</xs:sequence></xs:extension></xs:complexContent></xs:complexType>`;
    const animal = `<xs:complexType name="Animal"><xs:sequence>${ID}</xs:sequence></xs:complexType>`;
    expect(flat(envelope(schema(type('Dog', 'Animal', '<xs:element name="breed" type="xs:int"/>') + type('Puppy', 'Dog', '') + animal + get('<xs:element name="a" type="t:Puppy"/>'))))).toContain('<a><id>int</id><breed>int</breed></a>');
    expect(flat(envelope(schema(type('Loop', 'Loop', ID) + get('<xs:element name="a" type="t:Loop"/>'))))).toContain('<a><id>int</id></a>');
  });

  it('reads nested choices and groups', () => {
    const group = '<xs:group name="G"><xs:sequence><xs:element name="g" type="xs:int"/><xs:group ref="t:G"/></xs:sequence></xs:group>';
    expect(flat(envelope(schema(group + get(ID + '<xs:choice><xs:element name="b" type="xs:int"/></xs:choice><xs:group ref="t:G"/><xs:element name="z" type="xs:int"/>'))))).toContain('<id>int</id><b>int</b><g>int</g><z>int</z>');
  });

  it('bounds groups that multiply', () => {
    const groups = Array.from({ length: 60 }, (_, i) => `<xs:group name="G${i}"><xs:sequence><xs:group ref="t:G${i + 1}"/><xs:group ref="t:G${i + 1}"/></xs:sequence></xs:group>`).join('');
    expect(envelope(schema(groups + get('<xs:group ref="t:G0"/>')))).toContain('<!-- parameters -->');
  });

  it('leaves the header parts out of the body', () => {
    const op = (input: string) => file(schema(get(ID)), `<binding name="B" type="tns:P"><soap:binding/><operation name="Get"><soap:operation soapAction="a"/><input>${input}</input></operation></binding>`)
      .replace('element="t:Get"/>', 'element="t:Get"/><part name="auth" element="t:Auth"/>');
    for (const input of ['<soap:body parts="p"/>', '<soap:header message="tns:In" part="auth"/><soap:body/>']) {
      expect(flat(buildEnvelope(parseWsdl(op(input))[0], '1.1'))).toContain('<tns:Get><id>int</id></tns:Get>');
    }
  });

  it('keeps two different operations with the same name', () => {
    const xml = file(schema(get(ID)), `<message name="In2"><part name="p" element="o:Get"/></message><portType name="P2"><operation name="Get"><input message="tns:In2"/></operation></portType>`
      + binding('B', 'soap', 'a') + binding('B2', 'soap12', 'b', 'P2') + service(port('B', 'soap', 'https://x.test/users') + port('B2', 'soap12', 'https://x.test/orders')));
    expect(parseWsdl(xml)).toMatchObject([{ namespace: 'urn:types', actions: { '1.1': 'a' } }, { namespace: 'urn:other', actions: { '1.2': 'b' } }]);
    expect(parseWsdlToCollection(xml).items.map(i => (i.request?.url as { raw: string }).raw)).toEqual(['https://x.test/users', 'https://x.test/orders']);
  });

  it('does not merge the same operation of two services', () => {
    const xml = file(schema(get(ID)), '<portType name="P2"><operation name="Get"><input message="tns:In"/></operation></portType>'
      + binding('B', 'soap', 'users') + binding('B2', 'soap12', 'orders', 'P2') + service(port('B', 'soap', 'https://x.test/users') + port('B2', 'soap12', 'https://x.test/orders')));
    expect(parseWsdl(xml).map(o => [o.endpoint, o.actions])).toEqual([['https://x.test/users', { '1.1': 'users' }], ['https://x.test/orders', { '1.2': 'orders' }]]);
  });

  it('reads overloaded operations', () => {
    const input = (name: string, message: string) => `<operation name="Find"><input name="${name}" message="tns:${message}"/></operation>`;
    const bound = (name: string) => `<operation name="Find"><soap:operation soapAction="${name}"/><input name="${name}"/></operation>`;
    const xml = file('', `<message name="In2"><part name="p" element="t:ByName"/></message><portType name="F">${input('ById', 'In')}${input('ByName', 'In2')}</portType>
      <binding name="B" type="tns:F"><soap:binding/>${bound('ById')}${bound('ByName')}</binding>`);
    expect(parseWsdl(xml).map(o => [o.soapAction, o.bodyElement])).toEqual([['ById', 'Get'], ['ByName', 'ByName']]);
  });

  it('qualifies the fields of a schema without a targetNamespace like the element that contains them', () => {
    expect(flat(envelope(schema(get(ID), 'elementFormDefault="qualified"')))).toContain('<tns:Get><tns:id>int</tns:id></tns:Get>');
  });

  it('finds the body of a request with attachments', () => {
    const xml = file(schema(get(ID)), `<binding name="B" type="tns:P"><soap:binding/><operation name="Get"><soap:operation soapAction="a"/><input>
      <m:multipartRelated xmlns:m="http://schemas.xmlsoap.org/wsdl/mime/"><m:part><soap:body parts="p"/></m:part><m:part><m:content part="file"/></m:part></m:multipartRelated></input></operation></binding>`)
      .replace('element="t:Get"/>', 'element="t:Get"/><part name="file" type="xs:base64Binary"/>');
    expect(flat(buildEnvelope(parseWsdl(xml)[0], '1.1'))).toContain('<tns:Get><id>int</id></tns:Get>');
  });

  it('reads an inline type that extends the type containing it', () => {
    const node = `<xs:complexType name="Node"><xs:sequence>${ID}<xs:element name="child"><xs:complexType><xs:complexContent><xs:extension base="t:Node"><xs:sequence><xs:element name="x" type="xs:int"/></xs:sequence></xs:extension></xs:complexContent></xs:complexType></xs:element></xs:sequence></xs:complexType>`;
    expect(flat(envelope(schema(node + get('<xs:element name="n" type="t:Node"/>'))))).toMatch(/<n><id>int<\/id><child><id>int<\/id><child>.*<\/child><x>int<\/x><\/child><\/n>/);
  });

  it('does not mix a binding whose portType is in another file', () => {
    const xml = file(schema(get(ID)), binding('B', 'soap', 'users') + binding('B2', 'soap12', 'orders').replace('tns:P', 'o:P2') + binding('B3', 'soap12', 'bills').replace('tns:P', 'o:P3'));
    expect(parseWsdl(xml).map(o => [o.bodyElement, o.actions])).toEqual([['Get', { '1.1': 'users' }], [undefined, { '1.2': 'orders' }], [undefined, { '1.2': 'bills' }]]);
  });

  it('imports each service that offers the same portType', () => {
    const xml = file(schema(get(ID)), binding('B', 'soap', 'a') + ['prod', 'test'].map(n => `<service name="${n}">${port('B', 'soap', `https://${n}.test/`)}</service>`).join(''));
    expect(parseWsdl(xml).map(o => o.endpoint)).toEqual(['https://prod.test/', 'https://test.test/']);
  });

  it('uses the address of the WSDL when the port has an empty one', () => {
    const xml = file(schema(get(ID)), binding('B', 'soap', 'a') + service(port('B', 'soap', '')));
    expect(parseWsdlToCollection(xml, 'https://x.test/svc?wsdl').items[0].request?.url).toEqual({ raw: 'https://x.test/svc' });
  });

  it('writes no prefix for a reference to an element without a namespace', () => {
    const text = envelope(schema(get('<xs:element ref="Foo"/>')).replace('<xs:schema', '<xs:schema xmlns=""') + schema('<xs:element name="Foo" type="xs:int"/>', ''));
    expect(flat(text)).toContain('<tns:Get><Foo>int</Foo></tns:Get>');
  });
});
