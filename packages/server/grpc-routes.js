'use strict';

/**
 * gRPC helpers of the request editor.
 *  POST /api/grpc/describe  { proto: { source, imports } | { descriptor } } -> { services, examples }
 *  POST /api/grpc/reflect   { target, tls, metadata, timeoutMs, sslVerification } -> { descriptor, services, description }
 * A `.proto` and what a server answers are untrusted: parsed in memory with the limits of the engine, nothing is read from disk.
 */

const { loadProtoConfig, listServices, exampleMessage, GrpcError } = require('@apilix/core/grpc-engine');
const { reflect, describeDescriptor } = require('@apilix/core/grpc-reflection');

function describeBundle(bundle) {
  const services = listServices(bundle);
  const examples = {};
  for (const svc of services) {
    for (const m of svc.methods) {
      if (Object.prototype.hasOwnProperty.call(examples, m.requestType)) continue;
      try { examples[m.requestType] = exampleMessage(bundle, m.requestType); } catch (_) { examples[m.requestType] = {}; }
    }
  }
  return { services, examples };
}

function fail(res, e) {
  if (e instanceof GrpcError) return res.status(400).json({ error: e.message });
  return res.status(500).json({ error: 'The gRPC request could not be handled' });
}

function registerGrpcRoutes(app) {
  app.post('/api/grpc/describe', (req, res) => {
    const proto = req.body && req.body.proto;
    const hasSource = proto && typeof proto === 'object' && typeof proto.source === 'string';
    const hasDescriptor = proto && typeof proto === 'object' && typeof proto.descriptor === 'string';
    if (!hasSource && !hasDescriptor) return res.status(400).json({ error: 'proto.source (the .proto text) is required' });
    try {
      return res.json(describeBundle(loadProtoConfig({ source: hasSource ? proto.source : '', imports: proto.imports || {}, descriptor: hasDescriptor ? proto.descriptor : undefined })));
    } catch (e) { return fail(res, e); }
  });

  app.post('/api/grpc/reflect', async (req, res) => {
    const b = req.body || {};
    if (typeof b.target !== 'string' || b.target.trim() === '') return res.status(400).json({ error: 'target is required' });
    const tls = b.tls && typeof b.tls === 'object' ? b.tls : {};
    const mode = ['none', 'tls', 'mtls'].includes(tls.mode) ? tls.mode : undefined;
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); }); // the editor went away: stop asking
    try {
      const result = await reflect({
        target: b.target,
        tls: {
          mode,
          rejectUnauthorized: b.sslVerification === true,
          ca: typeof tls.caCert === 'string' && tls.caCert ? tls.caCert : undefined,
          cert: mode === 'mtls' && typeof tls.clientCert === 'string' ? tls.clientCert : undefined,
          key: mode === 'mtls' && typeof tls.clientKey === 'string' ? tls.clientKey : undefined,
          passphrase: typeof tls.passphrase === 'string' && tls.passphrase ? tls.passphrase : undefined,
          servername: typeof tls.servername === 'string' && tls.servername ? tls.servername : undefined,
        },
        metadata: Array.isArray(b.metadata) ? b.metadata : [],
        timeoutMs: Number(b.timeoutMs) > 0 ? Number(b.timeoutMs) : undefined,
        signal: controller.signal,
      });
      return res.json({ descriptor: result.descriptor, services: result.services, description: describeDescriptor(result.descriptor) });
    } catch (e) { return fail(res, e); }
  });
}

module.exports = { registerGrpcRoutes };
