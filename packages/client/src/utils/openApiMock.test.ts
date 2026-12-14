import { describe, it, expect } from 'vitest';
import { mockRoutesFromSpecText } from './openApiMock';

const YAML_SPEC = `
openapi: 3.0.3
info: { title: Pets, version: '1' }
paths:
  /pets/{id}:
    get:
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { type: object, properties: { id: { type: integer }, name: { type: string } } }
        '404': { description: none }
`;

describe('mockRoutesFromSpecText', () => {
  it('reads YAML and gives a live route plus a switched-off error route', () => {
    const { drafts } = mockRoutesFromSpecText(YAML_SPEC, { includeErrors: true });
    expect(drafts.map(d => [d.method, d.path, d.statusCode, d.enabled])).toEqual([
      ['GET', '/pets/:id', 200, true],
      ['GET', '/pets/:id', 404, false],
    ]);
    expect(JSON.parse(drafts[0].responseBody)).toEqual({ id: 0, name: 'string' });
  });

  it('reads JSON and can leave the error responses out', () => {
    const json = JSON.stringify({ openapi: '3.0.0', paths: { '/a': { get: { responses: { 200: { description: 'x' }, 500: { description: 'y' } } } } } });
    expect(mockRoutesFromSpecText(json, { includeErrors: false }).drafts).toHaveLength(1);
  });

  it('explains what is wrong with a file', () => {
    expect(() => mockRoutesFromSpecText('{ not: [valid', { includeErrors: true })).toThrow(/neither valid JSON nor valid YAML/);
    expect(() => mockRoutesFromSpecText('hello: 1', { includeErrors: true })).toThrow(/paths/);
    expect(() => mockRoutesFromSpecText('x'.repeat(5 * 1024 * 1024 + 1), { includeErrors: true })).toThrow(/too large/);
  });
});
