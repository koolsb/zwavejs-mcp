/**
 * Tool tests, end-to-end through the real stack: an in-memory MCP client →
 * createMcpServer → the real ZwaveClient → the in-process mock zwave-js-server.
 *
 * Critically covers the two lock-safety choke points:
 *  - REDACTION: User Code CC values come back redacted from every read path
 *    (node values, single-value reads, event-derived data); slot status
 *    (userIdStatus) passes through.
 *  - DENYLIST: zw_set_value refuses CC 98/99/118/78 with a structured policy
 *    error and nothing reaches the wire; Configuration writes do go through.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/server.js';
import { ZwaveClient } from '../src/zwave.js';
import { REDACTED_VALUE } from '../src/policy.js';
import { startMockZwaveServer, ok, fail, type MockZwaveServer } from './mock-zwave-server.js';
import { STATE, SECRET_CODE_1, SECRET_CODE_2, findValue } from './fixtures.js';

const FAST = {
  connectTimeoutMs: 2_000,
  requestTimeoutMs: 2_000,
  reconnectInitialDelayMs: 25,
  reconnectMaxDelayMs: 100,
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRecord = Record<string, any>;

let mock: MockZwaveServer;
let zwave: ZwaveClient;

beforeEach(async () => {
  mock = await startMockZwaveServer({ state: STATE });
  zwave = new ZwaveClient(mock.url, FAST);
  zwave.start();
  await zwave.waitForReady();
});

afterEach(async () => {
  zwave.stop();
  await mock.close();
});

async function createTestClient() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(zwave);
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  return {
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const { client, cleanup } = await createTestClient();
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await cleanup();
  }
}

function getText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  const first = content[0];
  if (!first || first.type !== 'text') throw new Error('Expected text content');
  return first.text as string;
}

function getJson(result: Awaited<ReturnType<Client['callTool']>>): AnyRecord {
  return JSON.parse(getText(result)) as AnyRecord;
}

function wireCommands(command: string): AnyRecord[] {
  return mock.received.filter((m) => m.command === command);
}

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ── Tool surface ──────────────────────────────────────────────────────────────

describe('tool surface', () => {
  it('registers exactly the curated 21 tools', async () => {
    const { client, cleanup } = await createTestClient();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(
        [
          // reads
          'zw_network_overview',
          'zw_get_node',
          'zw_get_node_values',
          'zw_get_value',
          'zw_get_node_neighbors',
          'zw_get_statistics',
          'zw_check_lifeline_health',
          'zw_check_route_health',
          'zw_get_associations',
          // maintenance / writes
          'zw_ping_node',
          'zw_refresh_node_info',
          'zw_refresh_values',
          'zw_rebuild_node_routes',
          'zw_begin_rebuild_routes',
          'zw_stop_rebuild_routes',
          'zw_rebuild_routes_progress',
          'zw_remove_failed_node',
          'zw_set_config_parameter',
          'zw_set_value',
          'zw_add_association',
          'zw_remove_association',
        ].sort(),
      );
      expect(names).toHaveLength(21);
    } finally {
      await cleanup();
    }
  });

  it('exposes no inclusion/exclusion, firmware, replace-node, or key-management tools', async () => {
    const { client, cleanup } = await createTestClient();
    try {
      const { tools } = await client.listTools();
      for (const tool of tools) {
        expect(tool.name).not.toMatch(/inclusion|exclusion|include|exclude|firmware|replace|provision|security_key|soft_reset|lock$/);
      }
    } finally {
      await cleanup();
    }
  });
});

// ── Reads ─────────────────────────────────────────────────────────────────────

describe('zw_network_overview', () => {
  it('summarizes controller and nodes (status names, battery, security class)', async () => {
    const data = getJson(await callTool('zw_network_overview'));

    expect(data.controller.homeId).toBe(3735928559);
    expect(data.controller.ownNodeId).toBe(1);
    expect(data.controller.rfRegion).toEqual({ value: 1, name: 'USA' });
    expect(data.server.apiSchemaVersion).toBe(49);
    expect(data.nodeCount).toBe(3);
    expect(data.nodesByStatus.alive).toBe(3);

    const nodes = data.nodes as AnyRecord[];
    const lock = nodes.find((n) => n.nodeId === 2)!;
    expect(lock.name).toBe('Front Door Lock');
    expect(lock.manufacturer).toBe('Kwikset');
    expect(lock.label).toBe('914');
    expect(lock.status).toEqual({ value: 4, name: 'alive' });
    expect(lock.highestSecurityClass).toEqual({ value: 7, name: 'S0_Legacy' });
    expect(lock.batteryLevel).toBe(87);
    expect(nodes.find((n) => n.nodeId === 1)!.isControllerNode).toBe(true);
    expect(nodes.find((n) => n.nodeId === 3)!.batteryLevel).toBeNull(); // mains device
  });

  it('never leaks user-code digits', async () => {
    const text = getText(await callTool('zw_network_overview'));
    expect(text).not.toContain(SECRET_CODE_1);
    expect(text).not.toContain(SECRET_CODE_2);
  });
});

describe('zw_get_node', () => {
  it('returns full detail with value COUNTS per CC, not the values', async () => {
    mock.setHandler(
      'controller.get_association_groups',
      ok({ groups: { 1: { label: 'Lifeline', maxNodes: 5, isLifeline: true } } }),
    );
    const data = getJson(await callTool('zw_get_node', { nodeId: 2 }));

    expect(data.device.manufacturer).toBe('Kwikset');
    expect(data.device.label).toBe('914');
    expect(data.status).toEqual({ value: 4, name: 'alive' });
    expect(data.security.highestSecurityClass.name).toBe('S0_Legacy');
    expect(data.batteryLevel).toBe(87);
    expect(data.associationGroupCount).toBe(1);
    expect(data.valueCountsByCommandClass).toEqual({
      'Door Lock (98)': 2,
      'User Code (99)': 4,
      'Configuration (112)': 1,
      'Battery (128)': 1,
    });
    expect(data.endpoints[0].deviceClass.specific).toBe('Secure Keypad Door Lock');
    // counts only — the values array itself is not in this response
    expect(data.values).toBeUndefined();
  });

  it('reports associationGroupCount null when the node has no Association CC', async () => {
    // default mock answers unknown_command for controller.get_association_groups
    const data = getJson(await callTool('zw_get_node', { nodeId: 3 }));
    expect(data.associationGroupCount).toBeNull();
  });

  it('errors on an unknown node id', async () => {
    const result = await callTool('zw_get_node', { nodeId: 200 });
    expect(result.isError).toBe(true);
    expect(getText(result)).toContain('not found');
  });

  it('never leaks user-code digits', async () => {
    const text = getText(await callTool('zw_get_node', { nodeId: 2 }));
    expect(text).not.toContain(SECRET_CODE_1);
    expect(text).not.toContain(SECRET_CODE_2);
  });
});

// ── REDACTION choke point (c) ─────────────────────────────────────────────────

describe('redaction: zw_get_node_values', () => {
  it('redacts userCode values but passes userIdStatus slot metadata', async () => {
    const data = getJson(await callTool('zw_get_node_values', { nodeId: 2 }));
    const values = data.values as AnyRecord[];

    const code1 = values.find((v) => v.property === 'userCode' && v.propertyKey === 1)!;
    const code2 = values.find((v) => v.property === 'userCode' && v.propertyKey === 2)!;
    const status1 = values.find((v) => v.property === 'userIdStatus' && v.propertyKey === 1)!;
    const status2 = values.find((v) => v.property === 'userIdStatus' && v.propertyKey === 2)!;

    expect(code1.value).toBe(REDACTED_VALUE);
    expect(code2.value).toBe(REDACTED_VALUE);
    expect(status1.value).toBe(1); // slot occupied — visible
    expect(status2.value).toBe(0); // slot available — visible

    const text = JSON.stringify(data);
    expect(text).not.toContain(SECRET_CODE_1);
    expect(text).not.toContain(SECRET_CODE_2);
  });

  it('redacts with a commandClass filter too', async () => {
    const data = getJson(await callTool('zw_get_node_values', { nodeId: 2, commandClass: 99 }));
    expect(data.count).toBe(4);
    for (const v of data.values as AnyRecord[]) {
      if (v.property === 'userCode') expect(v.value).toBe(REDACTED_VALUE);
    }
  });

  it('leaves Door Lock state readable (visibility allowed, actuation denied)', async () => {
    const data = getJson(await callTool('zw_get_node_values', { nodeId: 2, commandClass: 98 }));
    const current = (data.values as AnyRecord[]).find((v) => v.property === 'currentMode')!;
    expect(current.value).toBe(255); // locked — fully visible
  });

  it('redacts event-derived user-code values (state kept fresh by events)', async () => {
    const newCode = '4321';
    mock.sendEvent({
      source: 'node',
      event: 'value updated',
      nodeId: 2,
      args: {
        commandClassName: 'User Code',
        commandClass: 99,
        endpoint: 0,
        property: 'userCode',
        propertyKey: 1,
        propertyName: 'userCode',
        propertyKeyName: '1',
        newValue: newCode,
        prevValue: SECRET_CODE_1,
      },
    });
    // Wait until the raw in-memory state holds the new code...
    await until(() => {
      const values = (zwave.getNode(2)?.values ?? []) as AnyRecord[];
      return values.some((v) => v.property === 'userCode' && v.value === newCode);
    });

    // ...and verify it still cannot escape through the tool surface.
    const result = await callTool('zw_get_node_values', { nodeId: 2, commandClass: 99 });
    const text = getText(result);
    expect(text).not.toContain(newCode);
    const code1 = (getJson(result).values as AnyRecord[]).find(
      (v) => v.property === 'userCode' && v.propertyKey === 1,
    )!;
    expect(code1.value).toBe(REDACTED_VALUE);
  });
});

describe('redaction: zw_get_value', () => {
  beforeEach(() => {
    mock.setHandler('node.get_value', (msg, ws) => {
      const record = findValue(STATE, msg.nodeId as number, msg.valueId as AnyRecord);
      ok(record ? { value: record.value } : {})(msg, ws, mock);
    });
  });

  it('redacts a single userCode read', async () => {
    const result = await callTool('zw_get_value', {
      nodeId: 2,
      commandClass: 99,
      endpoint: 0,
      property: 'userCode',
      propertyKey: 1,
    });
    const data = getJson(result);
    expect(data.found).toBe(true);
    expect(data.value).toBe(REDACTED_VALUE);
    expect(getText(result)).not.toContain(SECRET_CODE_1);
  });

  it('passes a single userIdStatus read through', async () => {
    const data = getJson(
      await callTool('zw_get_value', {
        nodeId: 2,
        commandClass: 99,
        endpoint: 0,
        property: 'userIdStatus',
        propertyKey: 1,
      }),
    );
    expect(data.found).toBe(true);
    expect(data.value).toBe(1);
  });

  it('reads ordinary values untouched and reports found=false for misses', async () => {
    const hit = getJson(
      await callTool('zw_get_value', {
        nodeId: 3,
        commandClass: 38,
        endpoint: 0,
        property: 'currentValue',
      }),
    );
    expect(hit.found).toBe(true);
    expect(hit.value).toBe(55);

    const miss = getJson(
      await callTool('zw_get_value', {
        nodeId: 3,
        commandClass: 38,
        endpoint: 0,
        property: 'doesNotExist',
      }),
    );
    expect(miss.found).toBe(false);
    expect(miss.value).toBeNull();
  });
});

// ── DENYLIST choke point (d) ──────────────────────────────────────────────────

describe('denylist: zw_set_value', () => {
  it.each([
    [98, 'Door Lock', { property: 'targetMode', value: 0 }], // unlock attempt
    [99, 'User Code', { property: 'userCode', propertyKey: 1, value: '0000' }], // code change attempt
    [118, 'Lock', { property: 'locked', value: false }],
    [78, 'Schedule Entry Lock', { property: 'enableAll', value: 1 }],
  ])('rejects CC %i (%s) with a structured policy error and sends NOTHING', async (cc, name, extra) => {
    const result = await callTool('zw_set_value', {
      nodeId: 2,
      commandClass: cc,
      endpoint: 0,
      ...(extra as AnyRecord),
    });

    expect(result.isError).toBe(true);
    const err = getJson(result);
    expect(err.error).toBe('policy_violation');
    expect(err.policy).toBe('lock-safety');
    expect(err.commandClass).toBe(cc);
    expect(err.commandClassName).toBe(name);
    expect(err.message).toMatch(/forbids lock actuation and user-code changes/);

    // Nothing hit the wire — the denylist runs before any send.
    expect(wireCommands('node.set_value')).toHaveLength(0);
  });

  it('allows an ordinary write (Multilevel Switch) through to the wire', async () => {
    mock.setHandler('node.set_value', ok({ result: { status: 255 } }));

    const data = getJson(
      await callTool('zw_set_value', {
        nodeId: 3,
        commandClass: 38,
        endpoint: 0,
        property: 'targetValue',
        value: 80,
      }),
    );

    expect(data.status).toEqual({ value: 255, name: 'Success' });
    const sent = wireCommands('node.set_value');
    expect(sent).toHaveLength(1);
    expect(sent[0].nodeId).toBe(3);
    expect(sent[0].valueId).toEqual({ commandClass: 38, endpoint: 0, property: 'targetValue' });
    expect(sent[0].value).toBe(80);
  });
});

describe('zw_set_config_parameter (Configuration CC 112 writes pass)', () => {
  it('sends node.set_raw_config_parameter_value with the right fields', async () => {
    mock.setHandler('node.set_raw_config_parameter_value', ok({ result: { status: 255 } }));

    const data = getJson(
      await callTool('zw_set_config_parameter', { nodeId: 2, parameter: 31, value: 255 }),
    );
    expect(data.nodeId).toBe(2);
    expect(data.parameter).toBe(31);

    const sent = wireCommands('node.set_raw_config_parameter_value');
    expect(sent).toHaveLength(1);
    expect(sent[0].nodeId).toBe(2);
    expect(sent[0].parameter).toBe(31);
    expect(sent[0].value).toBe(255);
    expect(sent[0].valueSize).toBeUndefined();
    expect(sent[0].bitMask).toBeUndefined();
  });

  it('forwards valueSize/valueFormat/bitMask when provided', async () => {
    mock.setHandler('node.set_raw_config_parameter_value', ok({}));

    await callTool('zw_set_config_parameter', {
      nodeId: 3,
      parameter: 13,
      value: 2,
      valueSize: 1,
      valueFormat: 1,
      bitMask: 255,
    });

    const sent = wireCommands('node.set_raw_config_parameter_value');
    expect(sent[0].valueSize).toBe(1);
    expect(sent[0].valueFormat).toBe(1);
    expect(sent[0].bitMask).toBe(255);
  });
});

// ── Maintenance tools over the wire ───────────────────────────────────────────

describe('maintenance tools', () => {
  it('zw_ping_node returns the responded flag', async () => {
    mock.setHandler('node.ping', ok({ responded: true }));
    const data = getJson(await callTool('zw_ping_node', { nodeId: 2 }));
    expect(data).toEqual({ nodeId: 2, responded: true });
    expect(wireCommands('node.ping')[0].nodeId).toBe(2);
  });

  it('zw_get_node_neighbors returns the neighbor table', async () => {
    mock.setHandler('controller.get_node_neighbors', ok({ neighbors: [1, 3] }));
    const data = getJson(await callTool('zw_get_node_neighbors', { nodeId: 2 }));
    expect(data).toEqual({ nodeId: 2, neighbors: [1, 3] });
  });

  it('zw_get_statistics combines controller stats, background RSSI, and node stats', async () => {
    mock.setHandler(
      'controller.get_background_rssi',
      ok({ rssiChannel0: -92, rssiChannel1: -89, timestamp: 1780000000000 }),
    );
    const data = getJson(await callTool('zw_get_statistics'));
    expect(data.controller.statistics.messagesTX).toBe(1240);
    expect(data.backgroundRSSI.rssiChannel0).toBe(-92);
    const nodes = data.nodes as AnyRecord[];
    expect(nodes.find((n) => n.nodeId === 2)!.statistics.rtt).toBe(47.3);
  });

  it('zw_check_lifeline_health forwards rounds and returns the summary', async () => {
    mock.setHandler('node.check_lifeline_health', ok({ summary: { rating: 8, results: [] } }));
    const data = getJson(await callTool('zw_check_lifeline_health', { nodeId: 3, rounds: 2 }));
    expect(data.summary.rating).toBe(8);
    expect(wireCommands('node.check_lifeline_health')[0].rounds).toBe(2);
  });

  it('zw_check_route_health targets two nodes', async () => {
    mock.setHandler('node.check_route_health', ok({ summary: { rating: 10, results: [] } }));
    const data = getJson(
      await callTool('zw_check_route_health', { nodeId: 2, targetNodeId: 3 }),
    );
    expect(data.summary.rating).toBe(10);
    const sent = wireCommands('node.check_route_health')[0];
    expect(sent.nodeId).toBe(2);
    expect(sent.targetNodeId).toBe(3);
    expect(sent.rounds).toBe(1); // default
  });

  it('zw_refresh_node_info starts a re-interview and explains the async flow', async () => {
    mock.setHandler('node.refresh_info', ok({}));
    const data = getJson(await callTool('zw_refresh_node_info', { nodeId: 2 }));
    expect(data.started).toBe(true);
    expect(String(data.note)).toMatch(/woken manually/i);
  });

  it('zw_rebuild_node_routes reports success', async () => {
    mock.setHandler('controller.rebuild_node_routes', ok({ success: true }));
    const data = getJson(await callTool('zw_rebuild_node_routes', { nodeId: 3 }));
    expect(data).toEqual({ nodeId: 3, success: true });
  });

  it('zw_begin_rebuild_routes forwards includeSleeping and zw_stop_rebuild_routes stops', async () => {
    mock.setHandler('controller.begin_rebuilding_routes', ok({ success: true }));
    mock.setHandler('controller.stop_rebuilding_routes', ok({ success: true }));

    const started = getJson(await callTool('zw_begin_rebuild_routes', { includeSleeping: false }));
    expect(started.started).toBe(true);
    expect(wireCommands('controller.begin_rebuilding_routes')[0].options).toEqual({
      includeSleeping: false,
    });

    const stopped = getJson(await callTool('zw_stop_rebuild_routes'));
    expect(stopped.stopped).toBe(true);
  });

  it('zw_rebuild_routes_progress reflects the event stream', async () => {
    mock.sendEvent({
      source: 'controller',
      event: 'rebuild routes progress',
      progress: { '2': 'pending', '3': 'done' },
    });
    await until(() => zwave.getRebuildRoutesState().isRebuildingRoutes);

    const data = getJson(await callTool('zw_rebuild_routes_progress'));
    expect(data.isRebuildingRoutes).toBe(true);
    expect(data.progress).toEqual({ '2': 'pending', '3': 'done' });
  });

  it('zw_remove_failed_node surfaces the server error for still-alive nodes', async () => {
    mock.setHandler(
      'controller.remove_failed_node',
      fail('zwave_error', 'The node removal process could not be started'),
    );
    const result = await callTool('zw_remove_failed_node', { nodeId: 3 });
    expect(result.isError).toBe(true);
    expect(getText(result)).toMatch(/zwave_error/);
    expect(getText(result)).toMatch(/could not be started/);
  });

  it('zw_get_associations lists groups and members per endpoint', async () => {
    mock.setHandler(
      'controller.get_association_groups',
      ok({
        groups: {
          1: { label: 'Lifeline', maxNodes: 5, isLifeline: true, multiChannel: false },
          2: { label: 'On/Off control', maxNodes: 5, isLifeline: false, multiChannel: false },
        },
      }),
    );
    mock.setHandler(
      'controller.get_associations',
      ok({ associations: { 1: [{ nodeId: 1 }], 2: [] } }),
    );

    const data = getJson(await callTool('zw_get_associations', { nodeId: 2 }));
    const endpoint0 = (data.endpoints as AnyRecord[])[0];
    expect(endpoint0.endpoint).toBe(0);
    expect(endpoint0.groups['1'].label).toBe('Lifeline');
    expect(endpoint0.groups['1'].isLifeline).toBe(true);
    expect(endpoint0.associations['1']).toEqual([{ nodeId: 1 }]);
  });

  it('zw_add_association and zw_remove_association send the association payload', async () => {
    mock.setHandler('controller.add_associations', ok({}));
    mock.setHandler('controller.remove_associations', ok({}));

    const added = getJson(
      await callTool('zw_add_association', { nodeId: 3, group: 2, targetNodeId: 2 }),
    );
    expect(added.added).toEqual({ nodeId: 2 });
    const sentAdd = wireCommands('controller.add_associations')[0];
    expect(sentAdd.nodeId).toBe(3);
    expect(sentAdd.group).toBe(2);
    expect(sentAdd.associations).toEqual([{ nodeId: 2 }]);
    expect(sentAdd.endpoint).toBeUndefined();

    await callTool('zw_remove_association', {
      nodeId: 3,
      endpoint: 0,
      group: 2,
      targetNodeId: 2,
      targetEndpoint: 1,
    });
    const sentRemove = wireCommands('controller.remove_associations')[0];
    expect(sentRemove.endpoint).toBe(0);
    expect(sentRemove.associations).toEqual([{ nodeId: 2, endpoint: 1 }]);
  });
});

// ── Disconnected behavior ─────────────────────────────────────────────────────

describe('while disconnected', () => {
  it('tools fail fast with a clear "not connected" error instead of hanging', async () => {
    await mock.close();
    await until(() => !zwave.connected);

    for (const [name, args] of [
      ['zw_network_overview', {}],
      ['zw_get_node_values', { nodeId: 2 }],
      ['zw_ping_node', { nodeId: 2 }],
    ] as Array<[string, Record<string, unknown>]>) {
      const started = Date.now();
      const result = await callTool(name, args);
      expect(result.isError).toBe(true);
      expect(getText(result)).toMatch(/Not connected to the Z-Wave JS server/);
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });
});
