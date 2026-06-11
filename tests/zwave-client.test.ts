/**
 * ZwaveClient protocol tests against the in-process mock zwave-js-server:
 * version handshake, set_api_schema negotiation, start_listening state load,
 * event application, messageId correlation, request timeouts, fail-fast
 * behavior while disconnected, and reconnect with state reload.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { ZwaveClient, NotConnectedError, ZwaveCommandError, TARGET_SCHEMA_VERSION } from '../src/zwave.js';
import { startMockZwaveServer, ok, never, type MockZwaveServer } from './mock-zwave-server.js';
import { STATE, LOCK_NODE } from './fixtures.js';

const FAST = {
  connectTimeoutMs: 2_000,
  requestTimeoutMs: 2_000,
  reconnectInitialDelayMs: 25,
  reconnectMaxDelayMs: 100,
};

let mock: MockZwaveServer | undefined;
let client: ZwaveClient | undefined;

afterEach(async () => {
  client?.stop();
  client = undefined;
  await mock?.close();
  mock = undefined;
});

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('handshake & schema negotiation', () => {
  it('negotiates min(target, server max) and loads the full state dump', async () => {
    mock = await startMockZwaveServer({ state: STATE });
    client = new ZwaveClient(mock.url, FAST);
    client.start();
    await client.waitForReady();

    // set_api_schema went out first, with the negotiated version (49 = min(49, 49))
    expect(mock.received[0]?.command).toBe('set_api_schema');
    expect(mock.negotiatedSchemas).toEqual([TARGET_SCHEMA_VERSION]);
    expect(mock.received[1]?.command).toBe('start_listening');

    expect(client.connected).toBe(true);
    expect(client.schemaVersion).toBe(TARGET_SCHEMA_VERSION);
    expect(client.info?.serverVersion).toBe('3.9.0');
    expect(client.info?.driverVersion).toBe('15.24.2');
    expect(client.info?.homeId).toBe(3735928559);

    // State dump loaded into memory
    expect(client.getController()?.ownNodeId).toBe(1);
    expect(client.getNodes().map((n) => n.nodeId)).toEqual([1, 2, 3]);
    expect(client.getNode(2)?.name).toBe('Front Door Lock');
    expect((client.getNode(2)?.values as unknown[]).length).toBe(LOCK_NODE.values.length);
  });

  it('negotiates DOWN when the server max schema is older than our target', async () => {
    mock = await startMockZwaveServer({ state: STATE, maxSchemaVersion: 35 });
    client = new ZwaveClient(mock.url, FAST);
    client.start();
    await client.waitForReady();

    expect(mock.negotiatedSchemas).toEqual([35]);
    expect(client.schemaVersion).toBe(35);
  });

  it('does not become ready when the server never sends the version message', async () => {
    mock = await startMockZwaveServer({ state: STATE, skipVersionMessage: true });
    client = new ZwaveClient(mock.url, { ...FAST, connectTimeoutMs: 100 });
    client.start();

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(client.connected).toBe(false);
    await expect(client.sendCommand('node.ping', { nodeId: 2 })).rejects.toThrow(NotConnectedError);
  });
});

describe('commands & correlation', () => {
  it('correlates concurrent commands by messageId', async () => {
    mock = await startMockZwaveServer({ state: STATE });
    mock.setHandler('echo', (msg, ws) =>
      ws.send(
        JSON.stringify({
          type: 'result',
          messageId: msg.messageId,
          success: true,
          result: { value: msg.value },
        }),
      ),
    );
    client = new ZwaveClient(mock.url, FAST);
    client.start();
    await client.waitForReady();

    const [a, b, c] = await Promise.all([
      client.sendCommand('echo', { value: 'a' }),
      client.sendCommand('echo', { value: 'b' }),
      client.sendCommand('echo', { value: 'c' }),
    ]);
    expect([a.value, b.value, c.value]).toEqual(['a', 'b', 'c']);
    expect(mock.connections).toBe(1);
  });

  it('rejects with ZwaveCommandError carrying the server errorCode', async () => {
    mock = await startMockZwaveServer({ state: STATE });
    client = new ZwaveClient(mock.url, FAST);
    client.start();
    await client.waitForReady();

    await expect(client.sendCommand('controller.bogus')).rejects.toThrowError(ZwaveCommandError);
    await expect(client.sendCommand('controller.bogus')).rejects.toThrow(/unknown_command/);
  });

  it('times out a pending request instead of hanging', async () => {
    mock = await startMockZwaveServer({ state: STATE, handlers: { 'node.ping': never() } });
    client = new ZwaveClient(mock.url, { ...FAST, requestTimeoutMs: 100 });
    client.start();
    await client.waitForReady();

    await expect(client.sendCommand('node.ping', { nodeId: 2 })).rejects.toThrow(/timed out after 0.1s/);
    // The connection itself is still healthy afterwards
    expect(client.connected).toBe(true);
  });

  it('honors a per-call timeout override', async () => {
    mock = await startMockZwaveServer({ state: STATE, handlers: { 'node.refresh_values': never() } });
    client = new ZwaveClient(mock.url, { ...FAST, requestTimeoutMs: 5_000 });
    client.start();
    await client.waitForReady();

    const started = Date.now();
    await expect(
      client.sendCommand('node.refresh_values', { nodeId: 2 }, { timeoutMs: 80 }),
    ).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('event stream keeps state fresh', () => {
  async function readyClient(): Promise<{ mock: MockZwaveServer; client: ZwaveClient }> {
    mock = await startMockZwaveServer({ state: STATE });
    client = new ZwaveClient(mock.url, FAST);
    client.start();
    await client.waitForReady();
    return { mock, client };
  }

  it('applies value updated events', async () => {
    const { mock, client } = await readyClient();
    mock.sendEvent({
      source: 'node',
      event: 'value updated',
      nodeId: 3,
      args: {
        commandClassName: 'Multilevel Switch',
        commandClass: 38,
        endpoint: 0,
        property: 'currentValue',
        propertyName: 'currentValue',
        newValue: 80,
        prevValue: 55,
      },
    });
    await until(() => {
      const values = (client.getNode(3)?.values ?? []) as Array<{ property: unknown; value: unknown }>;
      return values.some((v) => v.property === 'currentValue' && v.value === 80);
    });
  });

  it('applies value added and value removed events', async () => {
    const { mock, client } = await readyClient();
    mock.sendEvent({
      source: 'node',
      event: 'value added',
      nodeId: 3,
      args: {
        commandClassName: 'Multilevel Switch',
        commandClass: 38,
        endpoint: 0,
        property: 'duration',
        propertyName: 'duration',
        newValue: 'default',
      },
    });
    await until(() =>
      ((client.getNode(3)?.values ?? []) as Array<{ property: unknown }>).some(
        (v) => v.property === 'duration',
      ),
    );

    mock.sendEvent({
      source: 'node',
      event: 'value removed',
      nodeId: 3,
      args: { commandClass: 38, endpoint: 0, property: 'duration', prevValue: 'default' },
    });
    await until(
      () =>
        !((client.getNode(3)?.values ?? []) as Array<{ property: unknown }>).some(
          (v) => v.property === 'duration',
        ),
    );
  });

  it('applies node added/removed and status events', async () => {
    const { mock, client } = await readyClient();

    mock.sendEvent({
      source: 'controller',
      event: 'node added',
      node: { nodeId: 9, name: 'New Sensor', status: 1, ready: false, values: [] },
      result: {},
    });
    await until(() => client.getNode(9) !== undefined);

    mock.sendEvent({ source: 'node', event: 'dead', nodeId: 3, oldStatus: 4 });
    await until(() => client.getNode(3)?.status === 3);
    mock.sendEvent({ source: 'node', event: 'alive', nodeId: 3, oldStatus: 3 });
    await until(() => client.getNode(3)?.status === 4);

    mock.sendEvent({ source: 'controller', event: 'node removed', node: { nodeId: 9 }, reason: 0 });
    await until(() => client.getNode(9) === undefined);
  });

  it('applies statistics updated events (node + controller)', async () => {
    const { mock, client } = await readyClient();
    mock.sendEvent({
      source: 'node',
      event: 'statistics updated',
      nodeId: 3,
      statistics: { commandsTX: 999, rtt: 12.5, lastSeen: '2026-06-11T09:00:00.000Z' },
    });
    await until(() => client.getNode(3)?.statistics?.commandsTX === 999);
    expect(client.getNode(3)?.lastSeen).toBe('2026-06-11T09:00:00.000Z');

    mock.sendEvent({
      source: 'controller',
      event: 'statistics updated',
      statistics: { messagesTX: 5000 },
    });
    await until(() => client.getController()?.statistics?.messagesTX === 5000);
  });

  it('tracks rebuild routes progress and completion', async () => {
    const { mock, client } = await readyClient();

    mock.sendEvent({
      source: 'controller',
      event: 'rebuild routes progress',
      progress: { '2': 'pending', '3': 'done' },
    });
    await until(() => client.getRebuildRoutesState().isRebuildingRoutes);
    expect(client.getRebuildRoutesState().progress).toEqual({ '2': 'pending', '3': 'done' });

    mock.sendEvent({
      source: 'controller',
      event: 'rebuild routes done',
      result: { '2': 'failed', '3': 'done' },
    });
    await until(() => !client.getRebuildRoutesState().isRebuildingRoutes);
    expect(client.getRebuildRoutesState().lastResult).toEqual({ '2': 'failed', '3': 'done' });
    expect(client.getRebuildRoutesState().progress).toEqual({ '2': 'failed', '3': 'done' });
  });
});

describe('disconnect & reconnect', () => {
  it('fails fast (not hanging) while disconnected, then recovers automatically', async () => {
    mock = await startMockZwaveServer({ state: STATE, handlers: { 'node.ping': ok({ responded: true }) } });
    client = new ZwaveClient(mock.url, FAST);
    client.start();
    await client.waitForReady();
    expect((await client.sendCommand('node.ping', { nodeId: 2 })).responded).toBe(true);

    // Drop every server-side socket; the client must notice and fail fast.
    for (const ws of mock.wss.clients) ws.terminate();
    await until(() => !client!.connected);

    const started = Date.now();
    await expect(client.sendCommand('node.ping', { nodeId: 2 })).rejects.toThrow(NotConnectedError);
    expect(Date.now() - started).toBeLessThan(500); // fail-fast, no hang

    // Reconnects with backoff, re-handshakes, reloads state.
    await until(() => client!.connected, 5_000);
    expect(mock.connections).toBe(2);
    expect(mock.negotiatedSchemas).toEqual([TARGET_SCHEMA_VERSION, TARGET_SCHEMA_VERSION]);
    expect(client.getNode(2)?.name).toBe('Front Door Lock');
    expect((await client.sendCommand('node.ping', { nodeId: 2 })).responded).toBe(true);
  });

  it('rejects in-flight requests when the connection drops mid-command', async () => {
    mock = await startMockZwaveServer({
      state: STATE,
      handlers: {
        'node.ping': (_msg, ws) => ws.terminate(), // die without answering
      },
    });
    client = new ZwaveClient(mock.url, FAST);
    client.start();
    await client.waitForReady();

    await expect(client.sendCommand('node.ping', { nodeId: 2 })).rejects.toThrow(NotConnectedError);
  });

  it('stop() ends the reconnect loop', async () => {
    mock = await startMockZwaveServer({ state: STATE });
    client = new ZwaveClient(mock.url, FAST);
    client.start();
    await client.waitForReady();

    client.stop();
    await until(() => !client!.connected);
    const connectionsAfterStop = mock.connections;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(mock.connections).toBe(connectionsAfterStop);
  });
});
