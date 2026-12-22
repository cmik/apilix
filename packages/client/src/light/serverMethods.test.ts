import { describe, expect, it } from 'vitest';
import { availableMethods } from './serverMethods';

const ALL = ['GET', 'POST', 'WS', 'MONGO', 'GRPC', 'MYSQL', 'REDIS', 'DYNAMODB'];

describe('availableMethods', () => {
  it('offers everything when there is an agent or a server', () => {
    expect(availableMethods(ALL, false, 'GET')).toEqual(ALL);
  });
  it('leaves out the database, MongoDB and gRPC types without an agent, and keeps the browser ones', () => {
    expect(availableMethods(ALL, true, 'GET')).toEqual(['GET', 'POST', 'WS']);
  });
  it('keeps the type a request already has, so the selector never shows a blank', () => {
    expect(availableMethods(ALL, true, 'REDIS')).toEqual(['GET', 'POST', 'WS', 'REDIS']);
  });
});
