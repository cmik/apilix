// How the declarative assertions are worded in the forms (request tab, conditions of a flow).
import type { DeclarativeAssertion } from '../types';
import type { AssertionType } from './itemAssertions';

export const TYPE_LABELS: Record<AssertionType, string> = {
  status: 'Status', time: 'Response time', header: 'Header', body: 'Body', json: 'JSON field',
};

export const OP_LABELS: Record<string, string> = {
  equals: 'equals', 'not-equals': 'does not equal', in: 'is one of', class: 'is in class',
  lt: 'is less than', lte: 'is at most', exists: 'exists', 'not-exists': 'does not exist',
  contains: 'contains', 'not-contains': 'does not contain', 'starts-with': 'starts with',
  'is-json': 'is valid JSON', 'is-empty': 'is empty', 'not-empty': 'is not empty',
  gt: 'is greater than', gte: 'is at least', type: 'has type', 'length-equals': 'has length',
  'length-gt': 'has length greater than', 'length-lt': 'has length less than', format: 'has format',
};

export const VALUELESS = new Set(['exists', 'not-exists', 'is-json', 'is-empty', 'not-empty']);
export const JSON_TYPES = ['string', 'number', 'boolean', 'object', 'array', 'null'];
export const FORMATS = ['uuid', 'iso-date', 'email', 'url'];
export const CLASSES = ['1xx', '2xx', '3xx', '4xx', '5xx'];

export const NEW_ROW: Record<string, Omit<DeclarativeAssertion, 'id'>> = {
  status: { type: 'status', op: 'class', value: '2xx' },
  time: { type: 'time', op: 'lt', value: '1000' },
  header: { type: 'header', op: 'exists', name: '' },
  body: { type: 'body', op: 'is-json' },
  json: { type: 'json', op: 'exists', path: '' },
};
