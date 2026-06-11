/**
 * Persistent zwave-js-server WebSocket client.
 *
 * Speaks the zwave-js-server JSON protocol exposed by zwave-js-ui's embedded
 * WS server (default port 3000 — the same API Home Assistant uses):
 *
 *   1. On connect the server sends
 *      `{type:"version", driverVersion, serverVersion, homeId, minSchemaVersion, maxSchemaVersion}`.
 *   2. The client negotiates `{command:"set_api_schema", schemaVersion: N}`
 *      where N = min(TARGET_SCHEMA_VERSION, server maxSchemaVersion).
 *   3. `{command:"start_listening"}` returns the full network state dump
 *      `{state: {driver, controller, nodes: [...]}}` and subscribes this
 *      client to the event stream.
 *
 * The client holds the network state in memory and keeps it fresh by applying
 * events (node added/removed, value added/updated/removed, statistics,
 * rebuild-routes progress, ...). It reconnects with exponential backoff when
 * the connection drops. Requests are correlated by `messageId` and time out
 * rather than hang; while disconnected, commands fail fast with a clear
 * "not connected" error.
 */
import WebSocket from 'ws';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyRecord = Record<string, any>;

/**
 * Highest zwave-js-server API schema this client understands. Verified
 * against @zwave-js/server 3.9.0 (maxSchemaVersion = 49), the server embedded
 * in zwave-js-ui 11.19.1 (zwave-js 15.24.2). Older servers negotiate down;
 * the route-rebuild commands used here require schema >= 32.
 */
export const TARGET_SCHEMA_VERSION = 49;

const MIN_USEFUL_SCHEMA_VERSION = 32; // controller.*_rebuilding_routes appeared here

export interface ZwaveClientOptions {
  /** Full handshake (version -> set_api_schema -> start_listening) deadline. Default 15s. */
  connectTimeoutMs?: number;
  /** Default per-request timeout. Default 15s. */
  requestTimeoutMs?: number;
  /** First reconnect delay after a drop. Default 1s. */
  reconnectInitialDelayMs?: number;
  /** Reconnect delay ceiling. Default 30s. */
  reconnectMaxDelayMs?: number;
}

/** Raised when a tool is invoked while the upstream connection is down. */
export class NotConnectedError extends Error {
  constructor(url: string, detail?: string) {
    super(
      `Not connected to the Z-Wave JS server at ${url}` +
        (detail ? ` (${detail})` : '') +
        `. The connection is retried automatically with backoff — retry shortly, ` +
        `and check that zwave-js-ui is running with its WS server enabled.`,
    );
    this.name = 'NotConnectedError';
  }
}

/** A command the server answered with success:false. */
export class ZwaveCommandError extends Error {
  constructor(
    public readonly errorCode: string,
    message: string,
    public readonly command: string,
    public readonly zwaveErrorCode?: number,
    public readonly zwaveErrorMessage?: string,
  ) {
    super(`Z-Wave command "${command}" failed (${errorCode}): ${message}`);
    this.name = 'ZwaveCommandError';
  }
}

interface PendingRequest {
  resolve: (value: AnyRecord) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  command: string;
}

export interface ServerInfo {
  driverVersion: string;
  serverVersion: string;
  homeId: number;
  minSchemaVersion: number;
  maxSchemaVersion: number;
}

export interface RebuildRoutesState {
  isRebuildingRoutes: boolean;
  /** Last-known per-node progress map: nodeId -> "pending" | "done" | "failed" | "skipped". */
  progress: Record<string, string>;
  /** Final per-node result of the last completed network-wide rebuild, if any. */
  lastResult: Record<string, string> | null;
}

function sleep(ms: number): { promise: Promise<void>; cancel: () => void } {
  let cancel = () => {};
  const promise = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    cancel = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  return { promise, cancel };
}

const valueKeyOf = (v: AnyRecord): string =>
  `${v.commandClass}|${v.endpoint ?? 0}|${String(v.property)}|${
    v.propertyKey === undefined || v.propertyKey === null ? '' : String(v.propertyKey)
  }`;

export class ZwaveClient {
  private ws: WebSocket | null = null;
  private running = false;
  private ready = false;
  private nextMessageId = 1;
  private pending = new Map<string, PendingRequest>();
  private lastError: string | null = null;
  private cancelReconnectWait: (() => void) | null = null;

  private serverInfo: ServerInfo | null = null;
  private negotiatedSchemaVersion: number | null = null;

  // In-memory network state, loaded by start_listening and kept fresh by events.
  private driver: AnyRecord | null = null;
  private controller: AnyRecord | null = null;
  private nodes = new Map<number, AnyRecord>();
  private rebuildRoutes: RebuildRoutesState = {
    isRebuildingRoutes: false,
    progress: {},
    lastResult: null,
  };

  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly reconnectInitialDelayMs: number;
  private readonly reconnectMaxDelayMs: number;

  constructor(
    public readonly url: string,
    options: ZwaveClientOptions = {},
  ) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.reconnectInitialDelayMs = options.reconnectInitialDelayMs ?? 1_000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30_000;
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  /** Start the persistent connect/reconnect loop. Idempotent. */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.runLoop();
  }

  /** Stop reconnecting and tear down the current connection. */
  stop(): void {
    this.running = false;
    this.cancelReconnectWait?.();
    this.teardown('client stopped');
  }

  get connected(): boolean {
    return this.ready;
  }

  get schemaVersion(): number | null {
    return this.negotiatedSchemaVersion;
  }

  get info(): ServerInfo | null {
    return this.serverInfo;
  }

  /** Resolves once the client reaches the ready state (handshake + state load done). */
  async waitForReady(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.ready) {
      if (!this.running) throw new NotConnectedError(this.url, 'client is stopped');
      if (Date.now() > deadline) {
        throw new NotConnectedError(this.url, this.lastError ?? 'timed out waiting for connection');
      }
      await sleep(25).promise;
    }
  }

  private async runLoop(): Promise<void> {
    let delay = this.reconnectInitialDelayMs;
    while (this.running) {
      const sessionWasReady = await this.connectAndRun();
      if (!this.running) break;
      // A session that completed the handshake resets the backoff.
      if (sessionWasReady) delay = this.reconnectInitialDelayMs;
      console.error(
        `[zwave] connection to ${this.url} lost${this.lastError ? ` (${this.lastError})` : ''}; ` +
          `reconnecting in ${delay}ms`,
      );
      const wait = sleep(delay);
      this.cancelReconnectWait = wait.cancel;
      await wait.promise;
      this.cancelReconnectWait = null;
      delay = Math.min(delay * 2, this.reconnectMaxDelayMs);
    }
  }

  /**
   * One connection attempt + session. Resolves when the socket closes (for
   * any reason) with whether the handshake had completed.
   */
  private connectAndRun(): Promise<boolean> {
    return new Promise<boolean>((resolveSession) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        resolveSession(false);
        return;
      }
      this.ws = ws;
      let handshakeCompleted = false;
      let settled = false;

      const handshakeTimer = setTimeout(() => {
        this.lastError = `handshake timed out after ${this.connectTimeoutMs / 1000}s`;
        ws.terminate();
      }, this.connectTimeoutMs);
      handshakeTimer.unref?.();

      const finishSession = () => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        if (this.ws === ws) {
          this.ws = null;
          this.ready = false;
        }
        this.rejectAllPending(
          new NotConnectedError(this.url, this.lastError ?? 'connection dropped'),
        );
        resolveSession(handshakeCompleted);
      };

      ws.on('error', (err) => {
        this.lastError = err.message;
        // 'close' follows and finishes the session.
      });

      ws.on('close', (code) => {
        if (!this.lastError) this.lastError = `connection closed (code ${code})`;
        finishSession();
      });

      ws.on('message', (data) => {
        let msg: AnyRecord;
        try {
          msg = JSON.parse(data.toString()) as AnyRecord;
        } catch {
          return; // ignore unparseable frames
        }

        switch (msg.type) {
          case 'version':
            void this.performHandshake(ws, msg)
              .then(() => {
                handshakeCompleted = true;
                clearTimeout(handshakeTimer);
                this.lastError = null;
                console.error(
                  `[zwave] connected to ${this.url} — server ${msg.serverVersion}, ` +
                    `driver ${msg.driverVersion}, schema ${this.negotiatedSchemaVersion} ` +
                    `(server max ${msg.maxSchemaVersion}), ${this.nodes.size} nodes`,
                );
              })
              .catch((err: Error) => {
                this.lastError = `handshake failed: ${err.message}`;
                ws.terminate();
              });
            break;

          case 'result':
            this.handleResult(msg);
            break;

          case 'event':
            this.applyEvent(msg.event as AnyRecord);
            break;

          default:
            break; // unknown frame types are ignored
        }
      });
    });
  }

  private async performHandshake(ws: WebSocket, versionMsg: AnyRecord): Promise<void> {
    const serverInfo: ServerInfo = {
      driverVersion: String(versionMsg.driverVersion ?? 'unknown'),
      serverVersion: String(versionMsg.serverVersion ?? 'unknown'),
      homeId: Number(versionMsg.homeId ?? 0),
      minSchemaVersion: Number(versionMsg.minSchemaVersion ?? 0),
      maxSchemaVersion: Number(versionMsg.maxSchemaVersion ?? 0),
    };

    const schema = Math.min(TARGET_SCHEMA_VERSION, serverInfo.maxSchemaVersion);
    if (schema < serverInfo.minSchemaVersion) {
      throw new Error(
        `incompatible API schema: server supports ${serverInfo.minSchemaVersion}-` +
          `${serverInfo.maxSchemaVersion}, this client targets ${TARGET_SCHEMA_VERSION}`,
      );
    }

    await this.request(ws, 'set_api_schema', { schemaVersion: schema });
    this.serverInfo = serverInfo;
    this.negotiatedSchemaVersion = schema;
    if (schema < MIN_USEFUL_SCHEMA_VERSION) {
      console.error(
        `[zwave] WARNING: negotiated schema ${schema} < ${MIN_USEFUL_SCHEMA_VERSION}; ` +
          `route-rebuild commands will not be available on this server`,
      );
    }

    const result = await this.request(ws, 'start_listening', {});
    this.loadState((result.state ?? {}) as AnyRecord);
    this.ready = true;
  }

  private teardown(reason: string): void {
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    this.lastError = reason;
    this.rejectAllPending(new NotConnectedError(this.url, reason));
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      try {
        ws.terminate();
      } catch {
        // already closed
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }

  // ── Requests ────────────────────────────────────────────────────────────────

  /**
   * Send a command on the active connection and await its result payload.
   * Fails fast with NotConnectedError while the connection is down.
   */
  async sendCommand(
    command: string,
    args: AnyRecord = {},
    options: { timeoutMs?: number } = {},
  ): Promise<AnyRecord> {
    const ws = this.ws;
    if (!this.ready || !ws || ws.readyState !== WebSocket.OPEN) {
      throw new NotConnectedError(this.url, this.lastError ?? 'connection not established yet');
    }
    return this.request(ws, command, args, options.timeoutMs);
  }

  /** Throw NotConnectedError unless the client is connected and listening. */
  requireConnected(): void {
    if (!this.ready) {
      throw new NotConnectedError(this.url, this.lastError ?? 'connection not established yet');
    }
  }

  private request(
    ws: WebSocket,
    command: string,
    args: AnyRecord,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<AnyRecord> {
    const messageId = `zjm-${this.nextMessageId++}`;
    return new Promise<AnyRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(messageId);
        reject(
          new Error(
            `Z-Wave command "${command}" timed out after ${timeoutMs / 1000}s — the device ` +
              `may be unreachable or the operation is still running on the server`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(messageId, { resolve, reject, timer, command });

      ws.send(JSON.stringify({ messageId, command, ...args }), (err) => {
        if (err) {
          this.pending.delete(messageId);
          clearTimeout(timer);
          reject(new NotConnectedError(this.url, `send failed: ${err.message}`));
        }
      });
    });
  }

  private handleResult(msg: AnyRecord): void {
    const req = this.pending.get(String(msg.messageId));
    if (!req) return;
    this.pending.delete(String(msg.messageId));
    clearTimeout(req.timer);

    if (msg.success) {
      req.resolve((msg.result ?? {}) as AnyRecord);
    } else {
      req.reject(
        new ZwaveCommandError(
          String(msg.errorCode ?? 'unknown_error'),
          String(msg.message ?? msg.zwaveErrorMessage ?? 'Unknown error'),
          req.command,
          typeof msg.zwaveErrorCode === 'number' ? msg.zwaveErrorCode : undefined,
          msg.zwaveErrorMessage !== undefined ? String(msg.zwaveErrorMessage) : undefined,
        ),
      );
    }
  }

  // ── State ───────────────────────────────────────────────────────────────────

  private loadState(state: AnyRecord): void {
    this.driver = (state.driver ?? null) as AnyRecord | null;
    this.controller = (state.controller ?? null) as AnyRecord | null;
    this.nodes = new Map<number, AnyRecord>();
    for (const node of (state.nodes ?? []) as AnyRecord[]) {
      if (typeof node.nodeId === 'number') this.nodes.set(node.nodeId, node);
    }
    this.rebuildRoutes = {
      isRebuildingRoutes: Boolean(this.controller?.isRebuildingRoutes),
      progress: { ...((this.controller?.rebuildRoutesProgress as AnyRecord) ?? {}) },
      lastResult: this.rebuildRoutes.lastResult,
    };
  }

  getDriver(): AnyRecord | null {
    return this.driver;
  }

  getController(): AnyRecord | null {
    return this.controller;
  }

  getNodes(): AnyRecord[] {
    return [...this.nodes.values()].sort((a, b) => (a.nodeId as number) - (b.nodeId as number));
  }

  getNode(nodeId: number): AnyRecord | undefined {
    return this.nodes.get(nodeId);
  }

  getRebuildRoutesState(): RebuildRoutesState {
    return {
      isRebuildingRoutes: this.rebuildRoutes.isRebuildingRoutes,
      progress: { ...this.rebuildRoutes.progress },
      lastResult: this.rebuildRoutes.lastResult ? { ...this.rebuildRoutes.lastResult } : null,
    };
  }

  // ── Event stream ────────────────────────────────────────────────────────────

  private applyEvent(event: AnyRecord | undefined): void {
    if (!event || typeof event !== 'object') return;

    if (event.source === 'controller') {
      this.applyControllerEvent(event);
    } else if (event.source === 'node') {
      this.applyNodeEvent(event);
    }
    // driver events (logging etc.) carry no state we track
  }

  private applyControllerEvent(event: AnyRecord): void {
    switch (event.event) {
      case 'node added': {
        const node = event.node as AnyRecord | undefined;
        if (node && typeof node.nodeId === 'number') this.nodes.set(node.nodeId, node);
        break;
      }
      case 'node removed': {
        const node = event.node as AnyRecord | undefined;
        if (node && typeof node.nodeId === 'number') this.nodes.delete(node.nodeId);
        break;
      }
      case 'statistics updated':
        if (this.controller) this.controller.statistics = event.statistics;
        break;
      case 'status changed':
        if (this.controller) this.controller.status = event.status;
        break;
      case 'rebuild routes progress':
        this.rebuildRoutes.isRebuildingRoutes = true;
        this.rebuildRoutes.progress = { ...((event.progress as AnyRecord) ?? {}) };
        if (this.controller) {
          this.controller.isRebuildingRoutes = true;
          this.controller.rebuildRoutesProgress = event.progress;
        }
        break;
      case 'rebuild routes done': {
        const result = { ...((event.result as AnyRecord) ?? {}) };
        this.rebuildRoutes.isRebuildingRoutes = false;
        this.rebuildRoutes.progress = result;
        this.rebuildRoutes.lastResult = result;
        if (this.controller) this.controller.isRebuildingRoutes = false;
        break;
      }
      default:
        break;
    }
  }

  private applyNodeEvent(event: AnyRecord): void {
    const node =
      typeof event.nodeId === 'number' ? this.nodes.get(event.nodeId) : undefined;

    switch (event.event) {
      case 'ready': {
        const nodeState = event.nodeState as AnyRecord | undefined;
        if (nodeState && typeof nodeState.nodeId === 'number') {
          this.nodes.set(nodeState.nodeId, nodeState);
        }
        break;
      }
      case 'value added':
      case 'value updated':
        if (node) this.upsertValue(node, event.args as AnyRecord);
        break;
      case 'value removed':
        if (node) this.removeValue(node, event.args as AnyRecord);
        break;
      case 'metadata updated':
        if (node) this.updateValueMetadata(node, event.args as AnyRecord);
        break;
      case 'statistics updated':
        if (node) {
          node.statistics = event.statistics;
          const lastSeen = (event.statistics as AnyRecord | undefined)?.lastSeen;
          if (lastSeen !== undefined) node.lastSeen = lastSeen;
        }
        break;
      case 'wake up':
        if (node) node.status = 2; // NodeStatus.Awake
        break;
      case 'sleep':
        if (node) node.status = 1; // NodeStatus.Asleep
        break;
      case 'dead':
        if (node) node.status = 3; // NodeStatus.Dead
        break;
      case 'alive':
        if (node) node.status = 4; // NodeStatus.Alive
        break;
      case 'interview started':
        if (node) {
          node.ready = false;
          node.interviewStage = 'None';
        }
        break;
      case 'interview stage completed':
        if (node && event.stageName !== undefined) node.interviewStage = event.stageName;
        break;
      case 'interview completed':
        if (node) node.interviewStage = 'Complete';
        break;
      default:
        break; // value notification, notification, firmware events, ... — stateless
    }
  }

  private upsertValue(node: AnyRecord, args: AnyRecord | undefined): void {
    if (!args) return;
    if (!Array.isArray(node.values)) node.values = [];
    const values = node.values as AnyRecord[];
    const key = valueKeyOf(args);
    const existing = values.find((v) => valueKeyOf(v) === key);
    if (existing) {
      existing.value = args.newValue;
    } else {
      const { newValue, prevValue: _prevValue, ...valueId } = args;
      values.push({ ...valueId, value: newValue });
    }
  }

  private removeValue(node: AnyRecord, args: AnyRecord | undefined): void {
    if (!args || !Array.isArray(node.values)) return;
    const key = valueKeyOf(args);
    node.values = (node.values as AnyRecord[]).filter((v) => valueKeyOf(v) !== key);
  }

  private updateValueMetadata(node: AnyRecord, args: AnyRecord | undefined): void {
    if (!args || !Array.isArray(node.values)) return;
    const key = valueKeyOf(args);
    const existing = (node.values as AnyRecord[]).find((v) => valueKeyOf(v) === key);
    if (existing) existing.metadata = args.metadata;
  }
}
