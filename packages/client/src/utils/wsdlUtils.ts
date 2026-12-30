import type { CollectionItem } from '../types';

// ─── Types ────────────────────────────────────────────────────────────────────

export type SoapVersion = '1.1' | '1.2';

export interface WsdlField {
  name: string;
  /** Local name of the type, as shown in the envelope. */
  type: string;
  /** Key of the type in `complexTypes`, when it is one. */
  typeKey?: string;
  /** Namespace of the element; undefined when the schema wants the name without one. */
  namespace?: string;
}

export interface WsdlOperation {
  name: string;
  soapAction: string;
  /** Namespace of the SOAP body child. */
  namespace: string;
  inputParts: WsdlField[];
  /** Document-literal: the XSD element that becomes the SOAP body child. */
  bodyElement?: string;
  /** Complex type map (for recursive field expansion). */
  complexTypes?: Record<string, WsdlField[]>;
  /** SOAP version and address of the port that `soapAction` comes from: the first one that offers the operation. */
  version?: SoapVersion;
  endpoint?: string;
  /** All the SOAP versions that offer the operation. */
  versions?: SoapVersion[];
}

const WSDL_SOAP11_NS = 'http://schemas.xmlsoap.org/wsdl/soap/';
const WSDL_SOAP12_NS = 'http://schemas.xmlsoap.org/wsdl/soap12/';
const XSD_NS = 'http://www.w3.org/2001/XMLSchema';

function allDescendants(root: Document | Element): Element[] {
  return Array.from(root.getElementsByTagName('*'));
}

function byLocalName(root: Document | Element, localName: string): Element[] {
  return allDescendants(root).filter(el => el.localName === localName);
}

function findComplexTypeContainer(complexTypeEl: Element): Element | null {
  const directContainer = Array.from(complexTypeEl.children).find(
    c => c.localName === 'sequence' || c.localName === 'all' || c.localName === 'choice',
  );
  if (directContainer) return directContainer;

  const extensionEl = byLocalName(complexTypeEl, 'extension')[0];
  if (!extensionEl) return null;

  return Array.from(extensionEl.children).find(
    c => c.localName === 'sequence' || c.localName === 'all' || c.localName === 'choice',
  ) ?? null;
}

// ─── Detection ────────────────────────────────────────────────────────────────

/** Returns true when the text is likely WSDL XML (by filename or content). */
export function isWsdlContent(text: string, filename?: string): boolean {
  if (filename?.toLowerCase().endsWith('.wsdl')) return true;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('<')) return false;
  return (
    text.includes('http://schemas.xmlsoap.org/wsdl/') ||
    text.includes('http://www.w3.org/ns/wsdl') ||
    (text.includes('<definitions') && text.includes('wsdl'))
  );
}

// ─── Parser ───────────────────────────────────────────────────────────────────

interface QName { ns: string; local: string; }

/** Reads a "prefix:name" value with the prefixes in scope at `el`. */
function qname(el: Element, value: string | null): QName | null {
  if (!value) return null;
  const i = value.indexOf(':');
  const prefix = i < 0 ? null : value.slice(0, i).trim();
  return { ns: el.lookupNamespaceURI(prefix) ?? '', local: value.slice(i + 1).trim() };
}

const keyOf = (q: QName): string => `{${q.ns}}${q.local}`;

const childrenNamed = (el: Element, localName: string): Element[] =>
  Array.from(el.children).filter(c => c.localName === localName);

interface Schemas {
  complexTypes: Record<string, WsdlField[]>;
  /** Top-level elements, by "{namespace}name" and by name alone (first one declared). */
  elements: Map<string, WsdlField>;
}

/**
 * Reads the inline XSD: complex types, top-level elements and their fields.
 * A field knows its namespace: a reference and a qualified local element have the one of their schema.
 */
function parseSchemas(doc: Document): Schemas {
  // no prototype: the names come from the file ("constructor", "__proto__")
  const complexTypes: Record<string, WsdlField[]> = Object.create(null);
  const elements = new Map<string, WsdlField>();
  const schemas = byLocalName(doc, 'schema').map(el => ({ el, ns: el.getAttribute('targetNamespace') ?? '' }));

  // Names first, so that a type or an element can be used before it is declared.
  const typeKeys = new Map<string, string>();
  const topElements = new Map<string, { el: Element; ns: string }>();
  for (const { el: schema, ns } of schemas) {
    for (const el of Array.from(schema.children)) {
      const local = el.getAttribute('name');
      if (!local) continue;
      const key = keyOf({ ns, local });
      if (el.localName === 'complexType') {
        for (const k of [key, local]) if (!typeKeys.has(k)) typeKeys.set(k, key);
      } else if (el.localName === 'element') {
        for (const k of [key, local]) if (!topElements.has(k)) topElements.set(k, { el, ns });
      }
    }
  }

  let anonymous = 0;
  const anonymousKeys = new Map<Element, string>();

  /** The type of an element: named, or declared inside it. */
  function typeOf(el: Element, ns: string, qualified: boolean): Pick<WsdlField, 'type' | 'typeKey'> {
    const inline = childrenNamed(el, 'complexType')[0];
    if (inline) {
      let key = anonymousKeys.get(inline);
      if (!key) {
        key = `#${++anonymous}`;
        anonymousKeys.set(inline, key);
        readType(inline, key, ns, qualified);
      }
      return { type: '', typeKey: key };
    }
    const q = qname(el, el.getAttribute('type'));
    if (!q) return { type: '' };
    return { type: q.local, typeKey: q.ns === XSD_NS ? undefined : typeKeys.get(keyOf(q)) ?? typeKeys.get(q.local) };
  }

  function readField(el: Element, ns: string, qualified: boolean): WsdlField | null {
    const ref = qname(el, el.getAttribute('ref'));
    if (ref) {
      const target = topElements.get(keyOf(ref)) ?? topElements.get(ref.local);
      if (!target) return { name: ref.local, type: '', namespace: ref.ns };
      return { name: ref.local, namespace: target.ns, ...typeOf(target.el, target.ns, isQualified(target.el.parentElement)) };
    }
    const name = el.getAttribute('name');
    if (!name) return null;
    const form = el.getAttribute('form');
    const hasNs = form ? form === 'qualified' : qualified;
    return { name, namespace: hasNs ? ns : undefined, ...typeOf(el, ns, qualified) };
  }

  function readType(typeEl: Element, key: string, ns: string, qualified: boolean): void {
    if (complexTypes[key]) return;
    const container = findComplexTypeContainer(typeEl);
    if (!container) return;
    const fields = childrenNamed(container, 'element').map(c => readField(c, ns, qualified)).filter(f => f !== null);
    if (fields.length > 0) complexTypes[key] = fields;
  }

  for (const { el: schema, ns } of schemas) {
    for (const ct of childrenNamed(schema, 'complexType')) {
      const local = ct.getAttribute('name');
      if (local) readType(ct, keyOf({ ns, local }), ns, isQualified(schema));
    }
  }
  for (const [key, { el, ns }] of topElements) {
    elements.set(key, { name: el.getAttribute('name')!, namespace: ns, ...typeOf(el, ns, isQualified(el.parentElement)) });
  }
  return { complexTypes, elements };
}

const isQualified = (schema: Element | null): boolean => schema?.getAttribute('elementFormDefault') === 'qualified';

interface WsdlBinding { el: Element; version?: SoapVersion; endpoint?: string; }

/** The bindings to read, those of the service ports first and in their order. HTTP bindings only when there is no SOAP one. */
function listBindings(doc: Document): WsdlBinding[] {
  const all = byLocalName(doc, 'binding').filter(el => el.hasAttribute('name') && childrenNamed(el, 'operation').length > 0);
  const byName = new Map(all.map(el => [el.getAttribute('name')!, el]));
  const versionOf = (el: Element): SoapVersion | undefined => {
    const soap = childrenNamed(el, 'binding').find(c => c.namespaceURI === WSDL_SOAP11_NS || c.namespaceURI === WSDL_SOAP12_NS);
    return soap && (soap.namespaceURI === WSDL_SOAP12_NS ? '1.2' : '1.1');
  };
  const found: WsdlBinding[] = [];
  const used = new Set<Element>();
  for (const port of byLocalName(doc, 'port')) {
    const el = byName.get(qname(port, port.getAttribute('binding'))?.local ?? '');
    if (!el) continue;
    used.add(el);
    found.push({ el, version: versionOf(el), endpoint: childrenNamed(port, 'address').find(isSoapAddress)?.getAttribute('location') ?? undefined });
  }
  for (const el of all) if (!used.has(el)) found.push({ el, version: versionOf(el) });
  const soap = found.filter(b => b.version);
  return soap.length > 0 ? soap : found;
}

function isSoapAddress(el: Element): boolean {
  return el.localName === 'address' && el.hasAttribute('location')
    && (el.namespaceURI === WSDL_SOAP11_NS || el.namespaceURI === WSDL_SOAP12_NS);
}

/** Parses WSDL 1.1 XML and returns its operations, once each, with their metadata. */
export function parseWsdl(xml: string): WsdlOperation[] {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  return doc.querySelector('parsererror') ? [] : readOperations(doc);
}

function readOperations(doc: Document): WsdlOperation[] {
  const { complexTypes, elements } = parseSchemas(doc);
  const targetNs = doc.documentElement.getAttribute('targetNamespace') ?? doc.documentElement.getAttribute('xmlns:tns') ?? '';

  // Build message-name → parts map (tracking element= vs type= references)
  interface RawPart { name: string; type: string; element: QName | null; }
  const messages = new Map<string, RawPart[]>();
  for (const msg of byLocalName(doc, 'message')) {
    messages.set(msg.getAttribute('name') ?? '', childrenNamed(msg, 'part').map(p => ({
      name: p.getAttribute('name') ?? '',
      type: qname(p, p.getAttribute('type'))?.local ?? '',
      element: qname(p, p.getAttribute('element')),
    })));
  }

  // Operations of each portType, and of all of them for a binding that names none
  const portTypes = new Map<string, Map<string, Element>>();
  const anyPortType = new Map<string, Element>();
  for (const pt of byLocalName(doc, 'portType')) {
    const own = new Map<string, Element>();
    for (const op of childrenNamed(pt, 'operation')) {
      const name = op.getAttribute('name') ?? '';
      if (!own.has(name)) own.set(name, op);
      if (!anyPortType.has(name)) anyPortType.set(name, op);
    }
    portTypes.set(pt.getAttribute('name') ?? '', own);
  }

  const ops = new Map<string, WsdlOperation>();
  for (const { el: binding, version, endpoint } of listBindings(doc)) {
    const portType = portTypes.get(qname(binding, binding.getAttribute('type'))?.local ?? '');
    for (const op of childrenNamed(binding, 'operation')) {
      const name = op.getAttribute('name') ?? '';
      if (!name) continue;
      const known = ops.get(name);
      if (known) {
        // Several bindings for the same operation: the first one is kept
        if (version && !known.versions!.includes(version)) known.versions!.push(version);
        continue;
      }

      const soapAction = allDescendants(op).find(el => el.hasAttribute('soapAction'))?.getAttribute('soapAction') ?? '';
      const ptOp = portType?.get(name) ?? anyPortType.get(name);
      const input = ptOp && childrenNamed(ptOp, 'input')[0];
      const parts = messages.get((input && qname(input, input.getAttribute('message'))?.local) ?? '') ?? [];

      let namespace: string;
      let inputParts: WsdlField[];
      let bodyElement: string | undefined;
      const elementRef = parts.length === 1 ? parts[0].element : null;
      if (elementRef) {
        // Document-literal: single part with element reference
        const element = elements.get(keyOf(elementRef)) ?? elements.get(elementRef.local);
        bodyElement = elementRef.local;
        namespace = element ? element.namespace ?? '' : elementRef.ns || targetNs;
        inputParts = (element?.typeKey && complexTypes[element.typeKey]) || [];
      } else {
        // RPC-style or multi-part: use part names directly
        const body = childrenNamed(op, 'input').flatMap(i => childrenNamed(i, 'body'))[0];
        namespace = body?.getAttribute('namespace') ?? targetNs;
        inputParts = parts.map(p => ({ name: p.name, type: p.type }));
      }
      ops.set(name, { name, soapAction, namespace, inputParts, bodyElement, complexTypes, version, endpoint, versions: version ? [version] : [] });
    }
  }
  return [...ops.values()];
}

// ─── Envelope builder ─────────────────────────────────────────────────────────

/** Types that use each other several times multiply at each level: past this many fields, types are no longer expanded. */
const MAX_ENVELOPE_FIELDS = 2000;

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// The characters of a name in "Namespaces in XML" (NCName): the first one, then the others.
const NAME_START = 'A-Z_a-z\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2FF}\\u{370}-\\u{37D}\\u{37F}-\\u{1FFF}\\u{200C}-\\u{200D}\\u{2070}-\\u{218F}\\u{2C00}-\\u{2FEF}\\u{3001}-\\u{D7FF}\\u{F900}-\\u{FDCF}\\u{FDF0}-\\u{FFFD}\\u{10000}-\\u{EFFFF}';
const NOT_IN_NAME = new RegExp(`[^${NAME_START}0-9.\\-\\u{B7}\\u{300}-\\u{36F}\\u{203F}-\\u{2040}]`, 'gu');
const STARTS_A_NAME = new RegExp(`^[${NAME_START}]`, 'u');

/** A name from the WSDL, usable as an XML element name. */
function xmlName(s: string): string {
  const name = s.replace(NOT_IN_NAME, '_');
  return STARTS_A_NAME.test(name) ? name : `_${name}`;
}

/** Prefixes of the envelope: "tns" for the body element, then "ns1", "ns2"... as the fields need them. */
class Prefixes {
  private known = new Map<string, string>();
  constructor(bodyNs: string) {
    if (bodyNs) this.known.set(bodyNs, 'tns');
  }
  /** The element name to write; no prefix without a namespace. */
  name(local: string, ns: string | undefined): string {
    if (!ns) return xmlName(local);
    let prefix = this.known.get(ns);
    if (!prefix) {
      prefix = `ns${this.known.size}`;
      this.known.set(ns, prefix);
    }
    return `${prefix}:${xmlName(local)}`;
  }
  declarations(): string {
    return [...this.known].map(([ns, prefix]) => ` xmlns:${prefix}="${escapeXml(ns)}"`).join('');
  }
}

/**
 * Recursively builds XML for a list of fields.
 * When a field type is a known complex type it is expanded inline.
 * depth controls indentation (starts at 3 = 6 spaces inside body element).
 */
function buildFieldsXml(
  fields: WsdlField[],
  complexTypes: Record<string, WsdlField[]>,
  depth: number,
  visited: Set<string>,
  budget: { left: number },
  prefixes: Prefixes,
): string {
  const pad = '  '.repeat(depth);
  budget.left -= fields.length;
  return fields
    .map(f => {
      const name = prefixes.name(f.name, f.namespace);
      const childFields = f.typeKey ? complexTypes[f.typeKey] : undefined;
      if (f.typeKey && childFields && !visited.has(f.typeKey)) {
        if (budget.left <= 0) return `${pad}<${name}><!-- type not expanded, the envelope is too large --></${name}>`;
        const inner = buildFieldsXml(childFields, complexTypes, depth + 1, new Set([...visited, f.typeKey]), budget, prefixes);
        return `${pad}<${name}>\n${inner}\n${pad}</${name}>`;
      }
      return `${pad}<${name}>${escapeXml(f.type || 'string')}</${name}>`;
    })
    .join('\n');
}

/** Generates a starter SOAP envelope for an operation. */
export function buildEnvelope(op: WsdlOperation, version: SoapVersion): string {
  const prefixes = new Prefixes(op.namespace);
  const bodyEl = prefixes.name(op.bodyElement ?? op.name, op.namespace);

  let paramsXml: string;
  if (op.inputParts.length === 0) {
    paramsXml = `      <!-- parameters -->`;
  } else if (op.bodyElement) {
    // Document-literal: expand fields recursively
    paramsXml = buildFieldsXml(op.inputParts, op.complexTypes ?? {}, 3, new Set(), { left: MAX_ENVELOPE_FIELDS }, prefixes);
  } else {
    // RPC-style: the parts have no namespace (WS-I Basic Profile, R2735), self-closing placeholder
    paramsXml = op.inputParts.map(p => `      <${xmlName(p.name)}/>`).join('\n');
  }

  const [soap, soapNs] = version === '1.2'
    ? ['soap12', 'http://www.w3.org/2003/05/soap-envelope']
    : ['soap', 'http://schemas.xmlsoap.org/soap/envelope/'];
  return `<?xml version="1.0" encoding="utf-8"?>
<${soap}:Envelope xmlns:${soap}="${soapNs}"${prefixes.declarations()}>
  <${soap}:Header/>
  <${soap}:Body>
    <${bodyEl}>
${paramsXml}
    </${bodyEl}>
  </${soap}:Body>
</${soap}:Envelope>`;
}

/** Returns a blank SOAP envelope template for the given version. */
export function defaultEnvelope(version: '1.1' | '1.2'): string {
  if (version === '1.2') {
    return `<?xml version="1.0" encoding="utf-8"?>
<soap12:Envelope xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">
  <soap12:Header/>
  <soap12:Body>
    <!-- your operation here -->
  </soap12:Body>
</soap12:Envelope>`;
  }
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header/>
  <soap:Body>
    <!-- your operation here -->
  </soap:Body>
</soap:Envelope>`;
}

// ─── Collection builder ───────────────────────────────────────────────────────

/**
 * Converts a WSDL 1.1 document into a collection structure.
 * Returns one folder per service, with one request per operation.
 */
export function parseWsdlToCollection(
  xml: string,
  wsdlUrl?: string,
): { collectionName: string; items: CollectionItem[] } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, 'text/xml');

  if (doc.querySelector('parsererror')) {
    throw new Error('Invalid XML — could not parse WSDL');
  }

  // Service name from <service name="...">
  const serviceEl = Array.from(doc.getElementsByTagName('*')).find(
    el => el.localName === 'service',
  );
  const collectionName = serviceEl?.getAttribute('name') ?? 'SOAP Service';

  // For an operation whose port has no address: any SOAP address of the file, then the address of the WSDL itself
  const fallbackUrl =
    allDescendants(doc).find(isSoapAddress)?.getAttribute('location') ??
    (wsdlUrl ? wsdlUrl.replace(/[?#].*$/, '') : '');

  const operations = readOperations(doc);

  if (operations.length === 0) {
    throw new Error('No SOAP operations found in WSDL (or unsupported WSDL format)');
  }

  const requestItems: CollectionItem[] = operations.map(op => {
    // Version, address and action all come from the same port
    const version = op.version ?? '1.1';
    const envelope = buildEnvelope(op, version);

    const headers: Array<{ key: string; value: string }> = [];
    if (version === '1.2') {
      headers.push({
        key: 'Content-Type',
        value: `application/soap+xml; charset=utf-8${op.soapAction ? `; action="${op.soapAction}"` : ''}`,
      });
    } else {
      headers.push({ key: 'Content-Type', value: 'text/xml; charset=utf-8' });
      if (op.soapAction) headers.push({ key: 'SOAPAction', value: `"${op.soapAction}"` });
    }

    return {
      name: op.name,
      request: {
        method: 'POST',
        url: { raw: op.endpoint ?? fallbackUrl },
        header: headers,
        body: {
          mode: 'raw',
          raw: envelope,
          options: { raw: { language: 'xml' } },
          soap: { action: op.soapAction, version, wsdlUrl: wsdlUrl },
        },
      },
    };
  });

  // Return request items directly under the collection — no redundant subfolder
  return { collectionName, items: requestItems };
}
