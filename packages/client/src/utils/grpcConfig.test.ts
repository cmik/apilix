import { describe, it, expect } from 'vitest';
import { buildGrpcurl, resolveGrpcConfig, defaultGrpcConfig, matchImports, parseGrpcConfig, protoImportPaths, stringifyGrpcConfig } from './grpcConfig';

describe('grpc config', () => {
  it('round-trips and fills what is missing', () => {
    const cfg = { ...defaultGrpcConfig(), target: 'h:1', service: 'a.S', method: 'M', metadata: [{ key: 'k', value: 'v' }] };
    expect(parseGrpcConfig(stringifyGrpcConfig(cfg))).toEqual(cfg);
    expect(parseGrpcConfig('{"target":"x:2"}')).toEqual({ ...defaultGrpcConfig(), target: 'x:2' });
  });

  it('falls back to the default for anything unreadable', () => {
    for (const bad of ['', '{not json', '[]', 'null', '5']) expect(parseGrpcConfig(bad)).toEqual(defaultGrpcConfig());
    expect(parseGrpcConfig('{"proto":5,"tls":"x","metadata":"y"}')).toEqual(defaultGrpcConfig());
  });
});

describe('proto imports', () => {
  it('lists the import paths (public, weak, single and double quotes), ignoring other lines', () => {
    const src = 'syntax = "proto3";\nimport "a/b.proto";\n  import public \'c.proto\';\nimport weak "d.proto";\n// import "no.proto";\nmessage M { string import = 1; }';
    expect(protoImportPaths(src)).toEqual(['a/b.proto', 'c.proto', 'd.proto']);
  });

  it('matches picked files to import paths by file name, follows imports of imports, and names what is missing', () => {
    const main = 'import "common/types.proto";\nimport "google/protobuf/timestamp.proto";\nimport "gone.proto";';
    const types = 'import "common/deep.proto";';
    const { imports, missing } = matchImports(main, [
      { name: 'types.proto', text: types },
      { name: 'deep.proto', text: 'message D {}' },
      { name: 'unused.proto', text: 'x' },
    ]);
    expect(imports).toEqual({ 'common/types.proto': types, 'common/deep.proto': 'message D {}' });
    expect(missing).toEqual(['gone.proto']);
  });

  it('stops on import cycles and bounds the number of files', () => {
    const a = 'import "b.proto";'; const b = 'import "a.proto";';
    expect(matchImports(a, [{ name: 'a.proto', text: a }, { name: 'b.proto', text: b }]).missing).toEqual([]);
    const many = Array.from({ length: 300 }, (_, i) => `import "f${i}.proto";`).join('\n');
    expect(protoImportPaths(many).length).toBe(200);
    expect(Object.keys(matchImports(many, Array.from({ length: 300 }, (_, i) => ({ name: `f${i}.proto`, text: '' }))).imports).length).toBeLessThanOrEqual(50);
  });
});

describe('same file name in two folders', () => {
  it('reports the import instead of silently using one of the files', () => {
    const main = 'import "a/types.proto";';
    const { imports, missing } = matchImports(main, [{ name: 'types.proto', text: 'message A {}' }, { name: 'types.proto', text: 'message B {}' }]);
    expect(imports).toEqual({});
    expect(missing[0]).toMatch(/several different files/);
  });
});

describe('grpcurl', () => {
  const base = { ...defaultGrpcConfig(), target: 'localhost:50051', service: 'demo.Greeter', method: 'SayHello', message: '{ "name": "O\'Neil", "id": 12345678901234567890 }', proto: { name: 'hello.proto', source: 'syntax = "proto3";' }, metadata: [{ key: 'x-token', value: 'abc' }, { key: 'off', value: '1', disabled: true }] };
  it('plaintext, proto file, metadata, message as typed and quoted', () => {
    expect(buildGrpcurl(base)).toBe(`grpcurl -plaintext -import-path . -proto 'hello.proto' -H 'x-token: abc' -d '{ "name": "O'\\''Neil", "id": 12345678901234567890 }' 'localhost:50051' 'demo.Greeter/SayHello'`);
  });
  it('an explicit "none" is plaintext even with a grpcs:// target', () => {
    expect(buildGrpcurl({ ...base, target: 'grpcs://h:1', proto: { source: '' }, metadata: [], message: '{}' })).toBe(`grpcurl -plaintext -d '{}' 'h:1' 'demo.Greeter/SayHello'`);
  });
  it('TLS: -insecure unless the app verifies, mutual TLS, deadline (own, else the app default); files by name', () => {
    const cfg = { ...base, proto: { source: '' }, metadata: [], message: '{}', tls: { mode: 'mtls' as const, caCert: 'SECRET-PEM', clientKey: 'KEY', clientCert: 'CERT', servername: 'api.test' }, timeoutMs: '2500' };
    const cmd = buildGrpcurl(cfg);
    expect(cmd).toBe(`grpcurl -insecure -cacert ca.pem -cert client.pem -key client.key -servername 'api.test' -max-time 3 -d '{}' 'localhost:50051' 'demo.Greeter/SayHello'`);
    expect(cmd).not.toContain('SECRET');
    expect(buildGrpcurl({ ...cfg, timeoutMs: undefined }, { verifyCertificates: true, defaultTimeoutMs: 5000 })).toBe(`grpcurl -cacert ca.pem -cert client.pem -key client.key -servername 'api.test' -max-time 5 -d '{}' 'localhost:50051' 'demo.Greeter/SayHello'`);
  });
  it('quotes the service and method; extra headers (auth) included, the request metadata win', () => {
    const cmd = buildGrpcurl({ ...base, service: 'a.B; rm -rf ~', method: 'M', proto: { source: '' }, message: '{}', metadata: [{ key: 'Authorization', value: 'mine' }] }, { extraHeaders: [{ key: 'authorization', value: 'Bearer t' }, { key: 'x-a', value: '1' }] });
    expect(cmd).toContain(`-H 'Authorization: mine' -H 'x-a: 1'`);
    expect(cmd).not.toContain('Bearer');
    expect(cmd.endsWith(`'a.B; rm -rf ~/M'`)).toBe(true);
  });
  it('resolves variables first, and an object message', () => {
    const r = resolveGrpcConfig({ ...base, target: '{{host}}', message: '{"n":"{{who}}"}', metadata: [{ key: 'k', value: '{{who}}' }] }, { host: 'h:1', who: 'Ada' });
    expect(r.target).toBe('h:1');
    expect(r.message).toBe('{"n":"Ada"}');
    expect(r.metadata?.[0].value).toBe('Ada');
    expect(resolveGrpcConfig({ ...base, message: { a: '{{who}}' } as unknown as string }, { who: 'Ada' }).message).toBe('{"a":"Ada"}');
  });
});
