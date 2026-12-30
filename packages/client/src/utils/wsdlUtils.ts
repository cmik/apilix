import type { CollectionItem } from '../types';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface WsdlOperation {
  name: string;
  soapAction: string;
  namespace: string;
  inputParts: Array<{ name: string; type: string }>;
  /** Document-literal: the XSD element that becomes the SOAP body child. */
  bodyElement?: string;
  /** Named complex type map (for recursive field expansion). */
  complexTypes?: Record<string, Array<{ name: string; type: string }>>;
}

const WSDL_SOAP12_NS = 'http://schemas.xmlsoap.org/wsdl/soap12/';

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

/**
 * Parses all named <complexType> declarations from the inline XSD.
 * Returns a map from type name → child element fields.
 */
function parseComplexTypes(
  doc: Document,
): Record<string, Array<{ name: string; type: string }>> {
  // no prototype: the names come from the file ("constructor", "__proto__")
  const types: Record<string, Array<{ name: string; type: string }>> = Object.create(null);
  byLocalName(doc, 'complexType').forEach(ct => {
    const typeName = ct.getAttribute('name');
    if (!typeName) return;
    const container = findComplexTypeContainer(ct);
    if (!container) return;
    const fields = Array.from(container.children)
      .filter(c => c.localName === 'element')
      .map(c => {
        const raw = c.getAttribute('type') ?? '';
        return { name: c.getAttribute('name') ?? '', type: raw.includes(':') ? raw.split(':').pop()! : raw };
      })
      .filter(f => f.name);
    if (fields.length > 0) types[typeName] = fields;
  });
  return types;
}

/**
 * Parses top-level <element> declarations from <types><schema>.
 * Resolves fields either from inline complexType or a referenced named complexType.
 */
function parseSchemaElements(
  doc: Document,
  complexTypes: Record<string, Array<{ name: string; type: string }>>,
): Record<string, Array<{ name: string; type: string }>> {
  const elements: Record<string, Array<{ name: string; type: string }>> = Object.create(null);
  byLocalName(doc, 'schema').forEach(schema => {
    Array.from(schema.children).forEach(el => {
      if (el.localName !== 'element') return;
      const name = el.getAttribute('name');
      if (!name) return;
      // Inline complexType
      const complexTypeEl = Array.from(el.children).find(c => c.localName === 'complexType');
      const container = complexTypeEl ? findComplexTypeContainer(complexTypeEl) : null;
      if (container) {
        const fields = Array.from(container.children)
          .filter(c => c.localName === 'element')
          .map(c => {
            const raw = c.getAttribute('type') ?? '';
            return { name: c.getAttribute('name') ?? '', type: raw.includes(':') ? raw.split(':').pop()! : raw };
          })
          .filter(f => f.name);
        if (fields.length > 0) elements[name] = fields;
        return;
      }
      // type="tns:SomeComplexType" reference
      const typeAttr = el.getAttribute('type') ?? '';
      if (typeAttr) {
        const typeName = typeAttr.includes(':') ? typeAttr.split(':').pop()! : typeAttr;
        const resolved = complexTypes[typeName];
        if (resolved) elements[name] = resolved;
      }
    });
  });
  return elements;
}

/** Parses WSDL 1.1 XML and returns a list of operations with their metadata. */
export function parseWsdl(xml: string): WsdlOperation[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, 'text/xml');

  if (doc.querySelector('parsererror')) return [];

  const ops: WsdlOperation[] = [];

  // Walk binding > operation elements (covers both prefixed and non-prefixed)
  const bindingOps = byLocalName(doc, 'operation').filter(op => op.parentElement?.localName === 'binding');

  // Resolve XSD schema structure for field expansion
  const complexTypes = parseComplexTypes(doc);
  const schemaElements = parseSchemaElements(doc, complexTypes);

  // Build message-name → parts map (tracking element= vs type= references)
  interface RawPart { name: string; type: string; elementRef: string | null; }
  const messageRawParts: Record<string, RawPart[]> = Object.create(null);
  byLocalName(doc, 'message').forEach(msg => {
    const msgName = msg.getAttribute('name') ?? '';
    const parts = byLocalName(msg, 'part').map(p => ({
      name: p.getAttribute('name') ?? '',
      type: p.getAttribute('type') ?? '',
      elementRef: p.getAttribute('element') ?? null,
    }));
    messageRawParts[msgName] = parts;
  });

  const targetNs =
    doc.documentElement.getAttribute('targetNamespace') ??
    doc.documentElement.getAttribute('xmlns:tns') ??
    '';

  for (const op of bindingOps) {
    const opName = op.getAttribute('name') ?? '';
    if (!opName) continue;

    const soapOpEl =
      byLocalName(op, 'operation').find(el => el.hasAttribute('soapAction')) ??
      allDescendants(op).find(el => el.hasAttribute('soapAction'));
    const soapAction = soapOpEl?.getAttribute('soapAction') ?? '';

    const ptOp = byLocalName(doc, 'portType')
      .flatMap(pt => Array.from(pt.children).filter(child => child.localName === 'operation'))
      .find(candidate => candidate.getAttribute('name') === opName);
    let inputParts: Array<{ name: string; type: string }> = [];
    let bodyElement: string | undefined;

    if (ptOp) {
      const inputEl = Array.from(ptOp.children).find(child => child.localName === 'input');
      const msgAttr = inputEl?.getAttribute('message') ?? '';
      const msgName = msgAttr.includes(':') ? msgAttr.split(':').pop()! : msgAttr;
      const rawParts = messageRawParts[msgName] ?? [];

      if (rawParts.length === 1 && rawParts[0].elementRef) {
        // Document-literal: single part with element reference
        const elRef = rawParts[0].elementRef;
        const elLocal = elRef.includes(':') ? elRef.split(':').pop()! : elRef;
        bodyElement = elLocal;
        inputParts = schemaElements[elLocal] ?? [];
      } else {
        // RPC-style or multi-part: use part names directly
        inputParts = rawParts.map(p => ({
          name: p.name,
          type: p.type.includes(':') ? p.type.split(':').pop()! : p.type,
        }));
      }
    }

    ops.push({ name: opName, soapAction, namespace: targetNs, inputParts, bodyElement, complexTypes });
  }

  return ops;
}

// ─── Envelope builder ─────────────────────────────────────────────────────────

// Primitive XSD type names — these are rendered as leaf values, not expanded
const XSD_PRIMITIVES = new Set([
  'string', 'int', 'integer', 'long', 'short', 'byte',
  'float', 'double', 'decimal', 'boolean',
  'date', 'time', 'dateTime', 'duration',
  'anyURI', 'base64Binary', 'hexBinary', 'anyType', '',
]);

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

/**
 * Recursively builds XML for a list of fields.
 * When a field type is a known complex type it is expanded inline.
 * depth controls indentation (starts at 3 = 6 spaces inside body element).
 */
function buildFieldsXml(
  fields: Array<{ name: string; type: string }>,
  complexTypes: Record<string, Array<{ name: string; type: string }>>,
  depth: number,
  visited: Set<string>,
  budget: { left: number },
): string {
  const pad = '  '.repeat(depth);
  budget.left -= fields.length;
  return fields
    .map(f => {
      const name = xmlName(f.name);
      const childFields = complexTypes[f.type];
      if (childFields && !XSD_PRIMITIVES.has(f.type) && !visited.has(f.type)) {
        if (budget.left <= 0) return `${pad}<${name}><!-- ${xmlName(f.type)}: not expanded, the envelope is too large --></${name}>`;
        const inner = buildFieldsXml(childFields, complexTypes, depth + 1, new Set([...visited, f.type]), budget);
        return `${pad}<${name}>\n${inner}\n${pad}</${name}>`;
      }
      return `${pad}<${name}>${escapeXml(f.type || 'string')}</${name}>`;
    })
    .join('\n');
}

/** Generates a starter SOAP envelope for an operation. */
export function buildEnvelope(op: WsdlOperation, version: '1.1' | '1.2'): string {
  const ns = op.namespace ? ` xmlns:tns="${escapeXml(op.namespace)}"` : '';
  const bodyEl = xmlName(op.bodyElement ?? op.name);
  const ct = op.complexTypes ?? {};

  let paramsXml: string;
  if (op.inputParts.length === 0) {
    paramsXml = `      <!-- parameters -->`;
  } else if (op.bodyElement) {
    // Document-literal: expand fields recursively, unqualified names
    paramsXml = buildFieldsXml(op.inputParts, ct, 3, new Set(), { left: MAX_ENVELOPE_FIELDS });
  } else {
    // RPC-style: parts use tns: prefix, self-closing placeholder
    paramsXml = op.inputParts.map(p => `      <tns:${xmlName(p.name)}/>`).join('\n');
  }

  if (version === '1.2') {
    return `<?xml version="1.0" encoding="utf-8"?>
<soap12:Envelope xmlns:soap12="http://www.w3.org/2003/05/soap-envelope"${ns}>
  <soap12:Header/>
  <soap12:Body>
    <tns:${bodyEl}>
${paramsXml}
    </tns:${bodyEl}>
  </soap12:Body>
</soap12:Envelope>`;
  }
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"${ns}>
  <soap:Header/>
  <soap:Body>
    <tns:${bodyEl}>
${paramsXml}
    </tns:${bodyEl}>
  </soap:Body>
</soap:Envelope>`;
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

  const SOAP_ADDRESS_NAMESPACES = new Set([
    'http://schemas.xmlsoap.org/wsdl/soap/',
    WSDL_SOAP12_NS,
  ]);

  const findSoapAddressLocation = (root: Document): string | null => {
    const allElements = Array.from(root.getElementsByTagName('*'));
    const isSoapAddress = (el: Element): boolean =>
      el.localName === 'address' &&
      el.hasAttribute('location') &&
      SOAP_ADDRESS_NAMESPACES.has(el.namespaceURI ?? '');

    // Prefer SOAP addresses declared under wsdl:service/wsdl:port.
    for (const service of allElements.filter(el => el.localName === 'service')) {
      const descendants = Array.from(service.getElementsByTagName('*'));
      for (const port of descendants.filter(el => el.localName === 'port')) {
        const portDescendants = Array.from(port.getElementsByTagName('*'));
        const addressEl = portDescendants.find(isSoapAddress);
        if (addressEl) {
          return addressEl.getAttribute('location');
        }
      }
    }

    // Fallback: any SOAP address element in the WSDL.
    const addressEl = allElements.find(isSoapAddress);
    return addressEl?.getAttribute('location') ?? null;
  };

  // Service name from <service name="...">
  const serviceEl = Array.from(doc.getElementsByTagName('*')).find(
    el => el.localName === 'service',
  );
  const collectionName = serviceEl?.getAttribute('name') ?? 'SOAP Service';

  // Endpoint URL from a SOAP address under wsdl:service/wsdl:port, with safe fallback.
  const endpointUrl =
    findSoapAddressLocation(doc) ??
    (wsdlUrl ? wsdlUrl.replace(/[?#].*$/, '') : '');

  // SOAP version: detect by whether a SOAP 1.2 binding element is actually declared, whatever its prefix —
  // NOT just the soap-envelope namespace (which can appear in schema sections of any WSDL).
  // Default to SOAP 1.1 when ambiguous; most real-world services are SOAP 1.1.
  const isSoap12 = byLocalName(doc, 'binding').some(el => el.namespaceURI === WSDL_SOAP12_NS);
  const version: '1.1' | '1.2' = isSoap12 ? '1.2' : '1.1';

  const operations = parseWsdl(xml);

  if (operations.length === 0) {
    throw new Error('No SOAP operations found in WSDL (or unsupported WSDL format)');
  }

  // Deduplicate: some WSDLs expose multiple bindings for the same operation
  const seen = new Set<string>();
  const uniqueOps = operations.filter(op => {
    if (seen.has(op.name)) return false;
    seen.add(op.name);
    return true;
  });

  const requestItems: CollectionItem[] = uniqueOps.map(op => {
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
        url: { raw: endpointUrl },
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
