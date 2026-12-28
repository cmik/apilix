# gRPC Requests

Apilix can call a gRPC service: **unary** calls and **server streaming** calls. Client streaming and bidirectional streaming are not supported yet (the method is listed but cannot be chosen).

## Create a request

1. In a request, choose **GRPC** in the method list.
2. **Proto** tab: *Import .proto file(s)…*, or **Reflection (ask the server)** (see below). Pick the main file **together with the files it imports** (the imports are matched by file name; `google/protobuf/*.proto` is built in). You can also paste the `.proto` text.
3. Choose the **Service / method** at the top. The **Message** tab is filled with an example built from the Protobuf schema.
4. Set the **Target** (`host:port`, variables allowed, e.g. `{{grpcHost}}`), edit the message, press **Send**.

The `.proto` text is stored **in the request** (and so in the workspace, the exports and the sync): no file path is read again when the request runs, in the app, the Runner or the CLI.

## Server reflection

If the server has reflection enabled, the **Reflection (ask the server)** button of the Proto tab reads its services and their schema, using the target, the security settings and the metadata of the request (variables are resolved first). The schema is stored in the request as a compact descriptor, so the request still runs without asking the server again. Typing or importing a `.proto` afterwards replaces it. Both reflection protocol versions (`v1` and `v1alpha`) are tried. The `grpc.reflection` and `grpc.health` services are left out of the list. The server answer is bounded (50 services, 200 files, 4 MB).

## Message, metadata, security

- **Message**: JSON, with `{{variables}}`. Field names are those of the `.proto`; `int64` values are strings, `bytes` are base64, enums are their names, `google.protobuf.Timestamp` is `"2020-01-02T03:04:05Z"`, `Duration` is `"1.5s"`. Fields the message type does not have are left out and reported as a warning.
- **Metadata**: the headers of the call; `-bin` keys take base64. The Authorization tab and the headers of the collection are sent as metadata too. Keys the transport owns (`grpc-*`, pseudo headers, `host`, `content-length`…) are not sent.
- **Settings**: None / TLS / mutual TLS (CA, client certificate and key, passphrase, server name override) and the deadline in ms. Certificates are checked as for HTTP requests (*SSL certificate verification* and *Trusted servers* in Settings); a CA given here is added to the usual ones; a client certificate configured for the host in Settings is used for mutual TLS when none is given. The proxy settings do not apply to gRPC.

## The response

The result has the shape of an HTTP response, so scripts, assertions, response schemas and the Runner work as usual:

| | |
|---|---|
| Status | the HTTP status that matches the gRPC code: OK 200, INVALID_ARGUMENT 400, UNAUTHENTICATED 401, PERMISSION_DENIED 403, NOT_FOUND 404, ALREADY_EXISTS 409, RESOURCE_EXHAUSTED 429, UNIMPLEMENTED 501, UNAVAILABLE 503, DEADLINE_EXCEEDED 504… |
| Body | the message as JSON; for a server stream, the array of messages (cut at 1000 messages or 10 MB, with a warning); for an error, `{ code, status, message }` |
| Headers | `grpc-status`, `grpc-status-name`, `grpc-message`, then the initial metadata and the trailers |

In a test script: `apx.response.json()` is the message, `apx.response.headers` has `grpc-status`.

A call that never reaches the server (connection refused, nothing listening) is a failed request, like a refused HTTP connection.

## Limits

The `.proto` is parsed in memory with limits (1 MB of text in all, 50 imports, nesting depth). Mock server, Hurl/HAR export, API documentation export and load tests leave gRPC requests out (the documentation export lists them in its warnings).

## Command line and Runner

gRPC requests run in the Runner and with `apilix run collection.json` like any other request: the result line shows `GRPC:<method>`, tests and assertions apply, and the report has `protocol: "grpc"` with `grpcCode` / `grpcStatus`. The `.proto` is in the collection, so nothing else has to be shipped with it.

## grpcurl

The **grpcurl** button of a gRPC request shows the equivalent `grpcurl` command (variables resolved, certificates by file name). Save the Proto tab under the file name used after `-proto`. For a schema read by reflection there is no `-proto` flag: `grpcurl` reads the server's reflection itself.

Not available yet: importing a `grpcurl` command, client and bidirectional streaming.
