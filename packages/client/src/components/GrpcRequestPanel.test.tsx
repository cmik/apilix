// @vitest-environment jsdom

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import GrpcRequestPanel from './GrpcRequestPanel';
import { defaultGrpcConfig, parseGrpcConfig, stringifyGrpcConfig } from '../utils/grpcConfig';

const describeGrpc = vi.fn();
const reflectGrpc = vi.fn();
vi.mock('../api', () => ({ describeGrpc: (...a: unknown[]) => describeGrpc(...a), reflectGrpc: (...a: unknown[]) => reflectGrpc(...a) }));
vi.mock('../store', () => ({ useApp: () => ({ state: {}, dispatch: () => undefined }) }));
vi.mock('./ScriptTab', () => ({ default: () => <div data-testid="script-tab" /> }));

const DESC = {
  services: [{ name: 'demo.Greeter', methods: [
    { name: 'Hi', requestType: 'demo.Req', responseType: 'demo.Res', clientStreaming: false, serverStreaming: false },
    { name: 'Many', requestType: 'demo.Req', responseType: 'demo.Res', clientStreaming: false, serverStreaming: true },
    { name: 'Up', requestType: 'demo.Req', responseType: 'demo.Res', clientStreaming: true, serverStreaming: false },
  ] }],
  examples: { 'demo.Req': { name: '' } },
};

let latest = '';
function Harness({ initial, resolvedVars, authMetadata }: { initial: string; resolvedVars?: Record<string, string>; authMetadata?: Array<{ key: string; value: string }> }) {
  const [body, setBody] = useState(initial);
  latest = body;
  return <GrpcRequestPanel bodyRaw={body} preRequestScript="" testScript="" description="" variableSuggestions={[]} preRequestHasError={false} testHasError={false}
    activeTabId="t" resolvedVars={resolvedVars} authMetadata={authMetadata} requestNames={[]} requestItems={[]} onBodyChange={setBody} onPreRequestChange={() => undefined} onTestChange={() => undefined}
    onDescriptionChange={() => undefined} onPreRequestSyntaxCheck={() => undefined} onTestSyntaxCheck={() => undefined} />;
}

const withProto = () => stringifyGrpcConfig({ ...defaultGrpcConfig(), proto: { source: 'syntax = "proto3";' } });

beforeEach(() => { describeGrpc.mockResolvedValue({ ok: true, description: DESC }); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('GrpcRequestPanel', () => {
  it('asks for a .proto first, then lists the methods (client streaming is disabled)', async () => {
    const { unmount } = render(<Harness initial={stringifyGrpcConfig(defaultGrpcConfig())} />);
    expect(screen.getByLabelText('Service and method')).toBeDisabled();
    expect(describeGrpc).not.toHaveBeenCalled();
    unmount();
    render(<Harness initial={withProto()} />);
    await waitFor(() => expect(screen.getByLabelText('Service and method')).not.toBeDisabled());
    const options = Array.from(screen.getByLabelText('Service and method').querySelectorAll('option')).map(o => [o.textContent, (o as HTMLOptionElement).disabled]);
    expect(options).toContainEqual(['demo.Greeter/Many (server stream)', false]);
    expect(options).toContainEqual(['demo.Greeter/Up (client stream: not supported)', true]);
  });

  it('choosing a method stores it and fills the message from the schema, without overwriting a message already typed', async () => {
    render(<Harness initial={withProto()} />);
    await waitFor(() => expect(screen.getByLabelText('Service and method')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('Service and method'), { target: { value: 'demo.Greeter/Hi' } });
    let cfg = parseGrpcConfig(latest);
    expect(cfg.service).toBe('demo.Greeter');
    expect(cfg.method).toBe('Hi');
    expect(JSON.parse(cfg.message)).toEqual({ name: '' });
    fireEvent.change(screen.getByLabelText('gRPC message'), { target: { value: '{"name":"Ada"}' } });
    fireEvent.change(screen.getByLabelText('Service and method'), { target: { value: 'demo.Greeter/Many' } });
    cfg = parseGrpcConfig(latest);
    expect(cfg.method).toBe('Many');
    expect(cfg.message).toBe('{"name":"Ada"}');
  });

  it('shows the server error for a bad .proto', async () => {
    describeGrpc.mockResolvedValue({ ok: false, error: 'Invalid .proto: nope' });
    render(<Harness initial={withProto()} />);
    fireEvent.click(screen.getByText('Proto'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid .proto: nope');
  });

  it('imports .proto files: main file by its service, imports matched by name, missing ones reported', async () => {
    render(<Harness initial={stringifyGrpcConfig(defaultGrpcConfig())} />);
    fireEvent.click(screen.getByText('Proto'));
    const main = new File(['syntax = "proto3";\nimport "types/dep.proto";\nimport "gone.proto";\nservice S { rpc A (X) returns (X); }'], 'main.proto');
    const dep = new File(['message X {}'], 'dep.proto');
    // jsdom's File has no text() in every version: provide it
    for (const f of [main, dep]) if (!f.text) (f as unknown as { text: () => Promise<string> }).text = () => new Promise(r => { const fr = new FileReader(); fr.onload = () => r(String(fr.result)); fr.readAsText(f); });
    fireEvent.change(screen.getByTestId('grpc-proto-file'), { target: { files: [dep, main] } });
    await waitFor(() => expect(parseGrpcConfig(latest).proto.name).toBe('main.proto'));
    const cfg = parseGrpcConfig(latest);
    expect(cfg.proto.imports).toEqual({ 'types/dep.proto': 'message X {}' });
    expect(await screen.findByRole('status')).toHaveTextContent('gone.proto');
  });

  it('edits metadata and the security mode', () => {
    render(<Harness initial={stringifyGrpcConfig(defaultGrpcConfig())} />);
    fireEvent.click(screen.getByText('Metadata'));
    fireEvent.click(screen.getByText('+ Add metadata'));
    fireEvent.change(screen.getByLabelText('Metadata key'), { target: { value: 'x-token' } });
    fireEvent.change(screen.getByLabelText('Metadata value'), { target: { value: 'abc' } });
    expect(parseGrpcConfig(latest).metadata).toEqual([{ key: 'x-token', value: 'abc' }]);
    fireEvent.click(screen.getByLabelText('Enabled'));
    expect(parseGrpcConfig(latest).metadata?.[0].disabled).toBe(true);
    fireEvent.click(screen.getByText('Settings'));
    expect(screen.queryByLabelText('Client key')).toBeNull();
    fireEvent.change(screen.getByLabelText('Transport security'), { target: { value: 'mtls' } });
    expect(parseGrpcConfig(latest).tls?.mode).toBe('mtls');
    expect(screen.getByLabelText('Client key')).toBeInTheDocument();
  });

  it('replaces the example of the previous method, and drops a method that left the .proto', async () => {
    describeGrpc.mockResolvedValue({ ok: true, description: { ...DESC, services: [{ name: 'demo.Greeter', methods: [...DESC.services[0].methods, { name: 'Other', requestType: 'demo.Other', responseType: 'demo.Res', clientStreaming: false, serverStreaming: false }] }], examples: { ...DESC.examples, 'demo.Other': { n: 0 } } } });
    render(<Harness initial={withProto()} />);
    await waitFor(() => expect(screen.getByLabelText('Service and method')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('Service and method'), { target: { value: 'demo.Greeter/Hi' } });
    fireEvent.change(screen.getByLabelText('Service and method'), { target: { value: 'demo.Greeter/Other' } });
    expect(JSON.parse(parseGrpcConfig(latest).message)).toEqual({ n: 0 });
    // the proto changes and no longer has the method
    describeGrpc.mockResolvedValue({ ok: true, description: { services: [], examples: {} } });
    fireEvent.click(screen.getByText('Proto'));
    fireEvent.change(screen.getByLabelText('.proto source'), { target: { value: 'syntax = "proto3"; // changed' } });
    await waitFor(() => expect(parseGrpcConfig(latest).method).toBe(''));
    expect(parseGrpcConfig(latest).service).toBe('');
  });

  it('reflection: asks the server with the resolved target, stores the schema (no .proto text) and lists the methods', async () => {
    reflectGrpc.mockResolvedValue({ ok: true, descriptor: 'REFLECTED', services: ['demo.Greeter'], description: DESC });
    render(<Harness initial={stringifyGrpcConfig({ ...defaultGrpcConfig(), target: '{{host}}', metadata: [{ key: 'x-k', value: '{{v}}' }] })} resolvedVars={{ host: 'h:9', v: 'abc' }} />);
    fireEvent.click(screen.getByText('Proto'));
    fireEvent.click(screen.getByText('Reflection (ask the server)'));
    await waitFor(() => expect(parseGrpcConfig(latest).proto.descriptor).toBe('REFLECTED'));
    expect(reflectGrpc).toHaveBeenCalledWith(expect.objectContaining({ target: 'h:9', metadata: [{ key: 'x-k', value: 'abc' }] }));
    const cfg = parseGrpcConfig(latest);
    expect(cfg.proto.source).toBe('');
    expect(cfg.proto.name).toBe('Reflection of h:9');
    expect(await screen.findByRole('status')).toHaveTextContent('demo.Greeter');
    await waitFor(() => expect(screen.getByLabelText('Service and method')).not.toBeDisabled());
    // typing a .proto replaces the reflected schema
    fireEvent.change(screen.getByLabelText('.proto source'), { target: { value: 'syntax = "proto3";' } });
    expect(parseGrpcConfig(latest).proto.descriptor).toBeUndefined();
  });

  it('reflection: shows the reason when the server cannot be asked', async () => {
    reflectGrpc.mockResolvedValue({ ok: false, error: 'The server does not offer reflection' });
    render(<Harness initial={stringifyGrpcConfig(defaultGrpcConfig())} />);
    fireEvent.click(screen.getByText('Proto'));
    fireEvent.click(screen.getByText('Reflection (ask the server)'));
    expect(await screen.findByRole('alert')).toHaveTextContent('does not offer reflection');
    expect(parseGrpcConfig(latest).proto.descriptor).toBeUndefined();
  });

  it('reflection: sends the inherited authorization, resolves the PEM fields, and leaves a stale answer out', async () => {
    let release: (v: unknown) => void = () => undefined;
    reflectGrpc.mockReturnValue(new Promise(r => { release = r; }));
    render(<Harness initial={stringifyGrpcConfig({ ...defaultGrpcConfig(), target: 'h:9', tls: { mode: 'tls', caCert: '{{ca}}' } })} resolvedVars={{ ca: 'PEM' }} authMetadata={[{ key: 'authorization', value: 'Bearer t' }]} />);
    fireEvent.click(screen.getByText('Proto'));
    fireEvent.click(screen.getByText('Reflection (ask the server)'));
    expect(reflectGrpc).toHaveBeenCalledWith(expect.objectContaining({ metadata: [{ key: 'authorization', value: 'Bearer t' }], tls: expect.objectContaining({ caCert: 'PEM' }) }));
    // the user edits the .proto while the server is being asked
    fireEvent.change(screen.getByLabelText('.proto source'), { target: { value: 'syntax = "proto3";' } });
    release({ ok: true, descriptor: 'LATE', services: ['demo.Greeter'], description: DESC });
    expect(await screen.findByRole('status')).toHaveTextContent('left out');
    expect(parseGrpcConfig(latest).proto.descriptor).toBeUndefined();
    expect(parseGrpcConfig(latest).proto.source).toBe('syntax = "proto3";');
  });
});
