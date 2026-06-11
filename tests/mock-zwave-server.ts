/**
 * In-process mock of the zwave-js-server WebSocket protocol (as embedded in
 * zwave-js-ui): sends the `version` message on connect, answers
 * `set_api_schema` / `start_listening`, records every received command, and
 * can push events to listening clients. Command behavior is extensible via
 * per-command handlers; unknown commands get the real server's
 * `unknown_command` error envelope.
 */
import { WebSocketServer, WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyRecord = Record<string, any>;

export type CommandHandler = (msg: AnyRecord, ws: WebSocket, server: MockZwaveServer) => void;

export interface MockZwaveServerOptions {
  minSchemaVersion?: number;
  maxSchemaVersion?: number;
  driverVersion?: string;
  serverVersion?: string;
  homeId?: number;
  /** start_listening state dump payload ({driver, controller, nodes}). */
  state?: AnyRecord;
  /** Per-command handlers, e.g. {'node.ping': ok({responded: true})}. */
  handlers?: Record<string, CommandHandler>;
  /** Do not send the version message on connect (handshake-timeout testing). */
  skipVersionMessage?: boolean;
}

export interface MockZwaveServer {
  url: string;
  wss: WebSocketServer;
  /** Total connections accepted. */
  connections: number;
  /** Every command message received, in order. */
  received: AnyRecord[];
  /** schemaVersion values clients negotiated via set_api_schema. */
  negotiatedSchemas: number[];
  setHandler(command: string, handler: CommandHandler): void;
  /** Push an event ({source, event, ...}) to every client that called start_listening. */
  sendEvent(event: AnyRecord): void;
  close(): Promise<void>;
}

/** Handler that replies success with the given result payload. */
export function ok(result: AnyRecord = {}): CommandHandler {
  return (msg, ws) =>
    ws.send(JSON.stringify({ type: 'result', messageId: msg.messageId, success: true, result }));
}

/** Handler that replies with a protocol error envelope. */
export function fail(errorCode: string, message?: string): CommandHandler {
  return (msg, ws) =>
    ws.send(
      JSON.stringify({
        type: 'result',
        messageId: msg.messageId,
        success: false,
        errorCode,
        ...(message !== undefined ? { message } : {}),
        ...(errorCode === 'zwave_error' ? { zwaveErrorCode: 202, zwaveErrorMessage: message } : {}),
      }),
    );
}

/** Handler that never answers (request-timeout testing). */
export function never(): CommandHandler {
  return () => {};
}

const LISTENING = Symbol('listening');

export async function startMockZwaveServer(
  options: MockZwaveServerOptions = {},
): Promise<MockZwaveServer> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const { port } = wss.address() as AddressInfo;

  const minSchemaVersion = options.minSchemaVersion ?? 0;
  const maxSchemaVersion = options.maxSchemaVersion ?? 49;
  const handlers: Record<string, CommandHandler> = { ...(options.handlers ?? {}) };
  const state = options.state ?? { driver: {}, controller: {}, nodes: [] };

  const server: MockZwaveServer = {
    url: `ws://127.0.0.1:${port}`,
    wss,
    connections: 0,
    received: [],
    negotiatedSchemas: [],
    setHandler: (command, handler) => {
      handlers[command] = handler;
    },
    sendEvent: (event) => {
      for (const client of wss.clients) {
        if ((client as AnyRecord)[LISTENING] && client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ type: 'event', event }));
        }
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      }),
  };

  wss.on('connection', (ws) => {
    server.connections++;

    if (!options.skipVersionMessage) {
      ws.send(
        JSON.stringify({
          type: 'version',
          driverVersion: options.driverVersion ?? '15.24.2',
          serverVersion: options.serverVersion ?? '3.9.0',
          homeId: options.homeId ?? 3735928559,
          minSchemaVersion,
          maxSchemaVersion,
        }),
      );
    }

    ws.on('message', (data) => {
      let msg: AnyRecord;
      try {
        msg = JSON.parse(data.toString()) as AnyRecord;
      } catch {
        return;
      }
      server.received.push(msg);
      const command = String(msg.command ?? '');

      // A custom handler overrides even the built-in protocol commands.
      const custom = handlers[command];
      if (custom) {
        custom(msg, ws, server);
        return;
      }

      if (command === 'set_api_schema') {
        const schemaVersion = Number(msg.schemaVersion);
        if (schemaVersion < minSchemaVersion || schemaVersion > maxSchemaVersion) {
          fail('schema_incompatible')(msg, ws, server);
          ws.close();
          return;
        }
        server.negotiatedSchemas.push(schemaVersion);
        ok({})(msg, ws, server);
        return;
      }

      if (command === 'start_listening') {
        (ws as AnyRecord)[LISTENING] = true;
        ok({ state })(msg, ws, server);
        return;
      }

      fail('unknown_command', `Unknown command: ${command}`)(msg, ws, server);
    });
  });

  return server;
}
