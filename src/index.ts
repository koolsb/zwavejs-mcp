import { createApp } from './app.js';
import { ZwaveClient, TARGET_SCHEMA_VERSION } from './zwave.js';

// Validate required env vars before starting
if (!process.env.ZWAVE_WS_URL) {
  console.error(
    'ERROR: ZWAVE_WS_URL environment variable is required (WebSocket URL of the zwave-js-ui ' +
      'embedded WS server, e.g. ws://zwavejs.home-automation.svc.cluster.local:3000)',
  );
  process.exit(1);
}

const PORT = parseInt(process.env.PORT ?? '3000', 10);
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN;
const ZWAVE_WS_URL = process.env.ZWAVE_WS_URL;

const client = new ZwaveClient(ZWAVE_WS_URL);
client.start();

const app = createApp({ authToken: AUTH_TOKEN, client });

app.listen(PORT, () => {
  console.log(`zwavejs-mcp server listening on port ${PORT}`);
  console.log(`Z-Wave JS server: ${ZWAVE_WS_URL} (target API schema ${TARGET_SCHEMA_VERSION})`);
  console.log(
    `Inbound auth: ${AUTH_TOKEN ? 'bearer token required on /mcp' : 'DISABLED (set MCP_AUTH_TOKEN to enable)'}`,
  );
  console.log('Endpoints:');
  console.log(`  POST http://localhost:${PORT}/mcp    — MCP JSON-RPC`);
  console.log(`  GET  http://localhost:${PORT}/health — Health check (no auth)`);
});
