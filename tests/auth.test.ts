/**
 * Bearer-auth middleware tests, run against the real Express app over HTTP.
 *
 * - /health is always reachable without credentials.
 * - When an auth token is configured, /mcp (POST/GET/DELETE) returns 401
 *   without a valid `Authorization: Bearer <token>` header.
 * - When no token is configured, /mcp is open.
 */
import { describe, it, expect, afterEach } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import { ZwaveClient } from '../src/zwave.js';

const servers: Server[] = [];

async function startApp(authToken?: string): Promise<string> {
  // A client that is never started — auth must be enforced before any tool runs.
  const client = new ZwaveClient('ws://127.0.0.1:1');
  const app = createApp({ authToken, client });
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
});

const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '0.0.0' },
  },
});

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

describe('with MCP_AUTH_TOKEN configured', () => {
  it('GET /health succeeds without credentials', async () => {
    const base = await startApp('s3cret');
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; zwave: { connected: boolean } };
    expect(body.status).toBe('ok');
    expect(body.zwave.connected).toBe(false);
  });

  it('POST /mcp without Authorization header returns 401', async () => {
    const base = await startApp('s3cret');
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: INITIALIZE_BODY,
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('Unauthorized');
  });

  it('POST /mcp with the wrong bearer token returns 401', async () => {
    const base = await startApp('s3cret');
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: 'Bearer wrong-token' },
      body: INITIALIZE_BODY,
    });
    expect(res.status).toBe(401);
  });

  it('POST /mcp with a non-bearer scheme returns 401', async () => {
    const base = await startApp('s3cret');
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: 'Basic s3cret' },
      body: INITIALIZE_BODY,
    });
    expect(res.status).toBe(401);
  });

  it('POST /mcp with the correct bearer token reaches the MCP transport', async () => {
    const base = await startApp('s3cret');
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: 'Bearer s3cret' },
      body: INITIALIZE_BODY,
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('zwavejs-mcp');
  });

  it('GET and DELETE /mcp are auth-gated too', async () => {
    const base = await startApp('s3cret');
    const getRes = await fetch(`${base}/mcp`);
    expect(getRes.status).toBe(401);
    const delRes = await fetch(`${base}/mcp`, { method: 'DELETE' });
    expect(delRes.status).toBe(401);
  });

  it('GET /mcp with valid auth returns 405 (stateless mode)', async () => {
    const base = await startApp('s3cret');
    const res = await fetch(`${base}/mcp`, {
      headers: { authorization: 'Bearer s3cret' },
    });
    expect(res.status).toBe(405);
  });
});

describe('without MCP_AUTH_TOKEN', () => {
  it('POST /mcp succeeds without credentials', async () => {
    const base = await startApp(undefined);
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: INITIALIZE_BODY,
    });
    expect(res.status).toBe(200);
  });
});
