'use strict';

/**
 * gRPC helpers of the request editor.
 *  POST /api/grpc/describe  { proto: { source, imports } | { descriptor } } -> { services, examples }
 *  POST /api/grpc/reflect   { target, tls, metadata, timeoutMs } -> { descriptor, services, description }
 * A `.proto` and what a server answers are untrusted: parsed in memory with the limits of the engine, nothing is read from disk.
 */

// Loaded on first use: the gRPC and protobuf libraries are only needed once a gRPC request is edited or sent.
const engine = () => require('@apilix/core/grpc-engine');
const reflection = () => require('@apilix/core/grpc-reflection');
const { checksCertificate, certificateError } = require('@apilix/core');

// Error handlers must never throw: if the gRPC library cannot be loaded, answer with a plain 500.
function isGrpcError(e) {
  try { return e instanceof engine().GrpcError; } catch { return false; }
}

function fail(res, e, what) {
  if (isGrpcError(e)) return res.status(400).json({ error: e.message });
  return res.status(500).json({ error: what });
}

/** `config()`: the settings of the app about certificates (sslVerification, tlsExceptions, customCAs). */
function registerGrpcRoutes(app, config = () => ({})) {
  app.post('/api/grpc/describe', (req, res) => {
    const proto = req.body && req.body.proto;
    const hasSource = proto && typeof proto === 'object' && typeof proto.source === 'string';
    const hasDescriptor = proto && typeof proto === 'object' && typeof proto.descriptor === 'string';
    if (!hasSource && !hasDescriptor) return res.status(400).json({ error: 'proto.source (the .proto text) or proto.descriptor (a schema read by reflection) is required' });
    try {
      return res.json(engine().describeBundle(engine().loadProtoConfig({ source: hasSource ? proto.source : '', imports: proto.imports || {}, descriptor: hasDescriptor ? proto.descriptor : undefined })));
    } catch (e) { return fail(res, e, 'Could not read the .proto'); }
  });

  app.post('/api/grpc/reflect', async (req, res) => {
    const b = req.body || {};
    if (typeof b.target !== 'string' || b.target.trim() === '') return res.status(400).json({ error: 'target is required' });
    const tls = b.tls && typeof b.tls === 'object' ? b.tls : {};
    const mode = ['none', 'tls', 'mtls'].includes(tls.mode) ? tls.mode : undefined;
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); }); // the editor went away: stop asking
    let tlsUrl = '';
    try {
      tlsUrl = engine().targetUrl(b.target);
      const result = await reflection().reflect({
        target: b.target,
        tls: {
          mode,
          rejectUnauthorized: checksCertificate(tlsUrl, config()),
          ca: [tls.caCert, config().customCAs].filter(pem => typeof pem === 'string' && pem),
          cert: mode === 'mtls' && typeof tls.clientCert === 'string' ? tls.clientCert : undefined,
          key: mode === 'mtls' && typeof tls.clientKey === 'string' ? tls.clientKey : undefined,
          passphrase: typeof tls.passphrase === 'string' && tls.passphrase ? tls.passphrase : undefined,
          servername: typeof tls.servername === 'string' && tls.servername ? tls.servername : undefined,
        },
        metadata: Array.isArray(b.metadata) ? b.metadata : [],
        timeoutMs: Number(b.timeoutMs) > 0 ? Number(b.timeoutMs) : undefined,
        signal: controller.signal,
      });
      return res.json({ descriptor: result.descriptor, services: result.services, description: reflection().describeDescriptor(result.descriptor) });
    } catch (e) {
      const untrusted = new Map();
      const err = certificateError(e, tlsUrl, untrusted);
      if (untrusted.size) return res.status(502).json({ error: err.message, untrustedHosts: [...untrusted].map(([host, reason]) => ({ host, reason })) });
      return fail(res, e, 'Reflection failed');
    }
  });
}

module.exports = { registerGrpcRoutes };
