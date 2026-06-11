import express from 'express';
import type { Express, Request, RequestHandler, Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from './server.js';
import type { ZwaveClient } from './zwave.js';

export interface AppOptions {
  /** When set, every /mcp request must carry `Authorization: Bearer <token>`. /health is exempt. */
  authToken?: string;
  /** The shared, persistent zwave-js-server client tools operate on. */
  client: ZwaveClient;
}

function constantTimeEquals(a: string, b: string): boolean {
  // Hash both sides so lengths match and comparison time is input-independent.
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Bearer-auth middleware factory. With no token configured it is a no-op. */
export function bearerAuth(token: string | undefined): RequestHandler {
  return (req, res, next) => {
    if (!token) {
      next();
      return;
    }
    const header = req.headers.authorization ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    if (presented && constantTimeEquals(presented, token)) {
      next();
      return;
    }
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Missing or invalid bearer token. Send "Authorization: Bearer <MCP_AUTH_TOKEN>".',
    });
  };
}

export function createApp(options: AppOptions): Express {
  const { client } = options;
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // ── Health check (no auth) ──────────────────────────────────────────────────
  // Always 200 while the HTTP server runs: a down upstream link is reported in
  // the body but must not get the pod restart-looped — the client reconnects.
  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'zwavejs-mcp',
      zwave: {
        connected: client.connected,
        url: client.url,
        apiSchemaVersion: client.schemaVersion,
        serverVersion: client.info?.serverVersion ?? null,
        driverVersion: client.info?.driverVersion ?? null,
      },
      timestamp: new Date().toISOString(),
    });
  });

  const requireAuth = bearerAuth(options.authToken);

  // ── MCP endpoint (stateless StreamableHTTP) ─────────────────────────────────
  // Each POST creates an isolated server+transport, handles the request, then
  // tears down. This is the correct pattern for stateless Kubernetes
  // deployments; the heavy lifting (the WS connection + network state) lives
  // in the shared ZwaveClient.
  app.post('/mcp', requireAuth, async (req: Request, res: Response) => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless — no session persistence across requests
    });

    const server = createMcpServer(client);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);

      res.on('finish', () => {
        void transport.close();
        void server.close();
      });
    } catch (err) {
      console.error('[MCP] Request error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' });
      }
    }
  });

  // GET/DELETE /mcp — stateless mode has no SSE stream or session to resume/end.
  const methodNotAllowed: RequestHandler = (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed. This server is stateless — send JSON-RPC requests via POST /mcp.',
      },
      id: null,
    });
  };
  app.get('/mcp', requireAuth, methodNotAllowed);
  app.delete('/mcp', requireAuth, methodNotAllowed);

  return app;
}
