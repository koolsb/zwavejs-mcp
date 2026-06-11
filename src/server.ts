/**
 * MCP tool surface for Z-Wave network maintenance.
 *
 * Every tool response is passed through `sanitize()` (user-code redaction)
 * before it leaves the server, and every write path runs the lock-safety
 * denylist. See src/policy.ts for the policy itself.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createRequire } from 'node:module';
import { z } from 'zod';
import {
  ZwaveClient,
  ZwaveCommandError,
  NotConnectedError,
  type AnyRecord,
} from './zwave.js';
import { assertWriteAllowed, sanitize, PolicyViolationError, FORBIDDEN_WRITE_CCS } from './policy.js';

// ── Lookup tables (zwave-js enums, verified against zwave-js 15.24.2) ─────────

const NODE_STATUS_NAMES: Record<number, string> = {
  0: 'unknown',
  1: 'asleep',
  2: 'awake',
  3: 'dead',
  4: 'alive',
};

const SECURITY_CLASS_NAMES: Record<number, string> = {
  [-2]: 'Temporary',
  [-1]: 'None',
  0: 'S2_Unauthenticated',
  1: 'S2_Authenticated',
  2: 'S2_AccessControl',
  7: 'S0_Legacy',
};

const RF_REGION_NAMES: Record<number, string> = {
  0: 'Europe',
  1: 'USA',
  2: 'Australia/New Zealand',
  3: 'Hong Kong',
  5: 'India',
  6: 'Israel',
  7: 'Russia',
  8: 'China',
  9: 'USA (Long Range)',
  11: 'Europe (Long Range)',
  32: 'Japan',
  33: 'Korea',
  254: 'Unknown',
  255: 'Default (EU)',
};

const SET_VALUE_STATUS_NAMES: Record<number, string> = {
  0: 'NoDeviceSupport',
  1: 'Working',
  2: 'Fail',
  3: 'EndpointNotFound',
  4: 'NotImplemented',
  5: 'InvalidValue',
  254: 'SuccessUnsupervised',
  255: 'Success',
};

const BATTERY_CC = 128; // 0x80

const FORBIDDEN_CCS_TEXT = [...FORBIDDEN_WRITE_CCS.entries()]
  .map(([id, name]) => `${name} (${id}/0x${id.toString(16).toUpperCase()})`)
  .join(', ');

// ── Result helpers ────────────────────────────────────────────────────────────

/**
 * THE redaction choke point: every tool result is serialized through here,
 * and sanitize() runs first. Do not add a second result path.
 */
function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(sanitize(data), null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  if (err instanceof PolicyViolationError) {
    // Structured policy error — names the policy, not just "error".
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              error: 'policy_violation',
              policy: err.policy,
              commandClass: err.commandClass,
              commandClassName: err.commandClassName,
              message: err.message,
            },
            null,
            2,
          ),
        },
      ],
      isError: true as const,
    };
  }

  let text: string;
  if (err instanceof ZwaveCommandError || err instanceof NotConnectedError) {
    text = err.message;
  } else {
    text = `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
  return {
    content: [{ type: 'text' as const, text }],
    isError: true as const,
  };
}

// ── Node summarization helpers ────────────────────────────────────────────────

function statusInfo(status: unknown) {
  const value = typeof status === 'number' ? status : null;
  return { value, name: value !== null ? (NODE_STATUS_NAMES[value] ?? 'unknown') : null };
}

function securityClassInfo(securityClass: unknown) {
  const value = typeof securityClass === 'number' ? securityClass : null;
  return { value, name: value !== null ? (SECURITY_CLASS_NAMES[value] ?? `unknown (${value})`) : null };
}

function batteryLevelOf(node: AnyRecord): number | null {
  const values = (node.values ?? []) as AnyRecord[];
  const battery = values.find(
    (v) => v.commandClass === BATTERY_CC && v.property === 'level' && typeof v.value === 'number',
  );
  return battery ? (battery.value as number) : null;
}

function nodeSummary(node: AnyRecord, ownNodeId: number | null): AnyRecord {
  return {
    nodeId: node.nodeId,
    name: node.name ?? null,
    location: node.location ?? null,
    manufacturer: node.deviceConfig?.manufacturer ?? null,
    label: node.deviceConfig?.label ?? null,
    isControllerNode: ownNodeId !== null && node.nodeId === ownNodeId,
    status: statusInfo(node.status),
    ready: node.ready ?? null,
    interviewStage: node.interviewStage ?? null,
    highestSecurityClass: securityClassInfo(node.highestSecurityClass),
    batteryLevel: batteryLevelOf(node),
    lastSeen: node.lastSeen ?? node.statistics?.lastSeen ?? null,
  };
}

function trimMetadata(metadata: AnyRecord | undefined): AnyRecord | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const out: AnyRecord = {};
  for (const key of ['type', 'label', 'description', 'unit', 'min', 'max', 'writeable', 'readable', 'states', 'ccSpecific']) {
    if (metadata[key] !== undefined) out[key] = metadata[key];
  }
  return out;
}

function valueEntry(v: AnyRecord): AnyRecord {
  return {
    commandClass: v.commandClass,
    commandClassName: v.commandClassName ?? null,
    endpoint: v.endpoint ?? 0,
    property: v.property,
    propertyName: v.propertyName ?? null,
    propertyKey: v.propertyKey ?? null,
    propertyKeyName: v.propertyKeyName ?? null,
    value: v.value,
    metadata: trimMetadata(v.metadata as AnyRecord | undefined),
  };
}

// ── Common zod fragments ──────────────────────────────────────────────────────

const nodeIdSchema = z.number().int().min(1).max(4000).describe('Z-Wave node id (from zw_network_overview)');
const commandClassSchema = z.number().int().min(0).max(255).describe('Command class id, e.g. 38 for Multilevel Switch');
const endpointSchema = z.number().int().min(0).max(127);
const propertySchema = z.union([z.string(), z.number()]).describe('Value property, e.g. "targetValue" or a config parameter number');
const propertyKeySchema = z.union([z.string(), z.number()]).optional().describe('Value propertyKey for compound values (omit if the value has none)');

// ── Server ────────────────────────────────────────────────────────────────────

export function createMcpServer(client: ZwaveClient): McpServer {
  const require = createRequire(import.meta.url);
  const { version } = require('../package.json') as { version: string };

  const server = new McpServer({
    name: 'zwavejs-mcp',
    version,
  });

  // ════════════════════════════════════════════════════════════════════════════
  // READ TOOLS
  // ════════════════════════════════════════════════════════════════════════════

  server.registerTool(
    'zw_network_overview',
    {
      description:
        'Get a snapshot of the whole Z-Wave network: controller summary (homeId, controller node id, firmware/SDK versions, RF region, status, statistics) plus a compact per-node list (nodeId, name, location, manufacturer/label, alive/dead/asleep/awake status, ready, interview stage, security class, battery level, last seen). THE go-to first call before any other tool — use it to find node ids and spot dead or unready nodes.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        client.requireConnected();
        const controller = client.getController() ?? {};
        const nodes = client.getNodes();
        const ownNodeId = typeof controller.ownNodeId === 'number' ? controller.ownNodeId : null;

        const byStatus: Record<string, number> = {};
        for (const node of nodes) {
          const name = statusInfo(node.status).name ?? 'unknown';
          byStatus[name] = (byStatus[name] ?? 0) + 1;
        }

        const rfRegion =
          typeof controller.rfRegion === 'number'
            ? { value: controller.rfRegion, name: RF_REGION_NAMES[controller.rfRegion] ?? 'unknown' }
            : null;

        return jsonResult({
          controller: {
            homeId: controller.homeId ?? client.info?.homeId ?? null,
            ownNodeId,
            firmwareVersion: controller.firmwareVersion ?? null,
            sdkVersion: controller.sdkVersion ?? null,
            type: controller.type ?? null,
            status: controller.status ?? null,
            rfRegion,
            isRebuildingRoutes: controller.isRebuildingRoutes ?? false,
            statistics: controller.statistics ?? null,
          },
          server: {
            serverVersion: client.info?.serverVersion ?? null,
            driverVersion: client.info?.driverVersion ?? null,
            apiSchemaVersion: client.schemaVersion,
          },
          nodeCount: nodes.length,
          nodesByStatus: byStatus,
          nodesNotReady: nodes.filter((n) => n.ready === false).length,
          nodes: nodes.map((n) => nodeSummary(n, ownNodeId)),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_get_node',
    {
      description:
        'Get full detail for one node: device identity (manufacturer, label, product ids, firmware), protocol capabilities, status, interview stage, security class, endpoints, statistics, association group count, and a COUNT of values per command class. Does NOT include the values themselves — call zw_get_node_values for those.',
      inputSchema: { nodeId: nodeIdSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ nodeId }) => {
      try {
        client.requireConnected();
        const node = client.getNode(nodeId);
        if (!node) {
          return errorResult(new Error(`Node ${nodeId} not found — call zw_network_overview for the node list`));
        }

        const values = (node.values ?? []) as AnyRecord[];
        const valueCounts: Record<string, number> = {};
        for (const v of values) {
          const key = `${v.commandClassName ?? 'CC'} (${v.commandClass})`;
          valueCounts[key] = (valueCounts[key] ?? 0) + 1;
        }

        // Association group count is read from the server's cache; nodes
        // without Association CC simply report null.
        let associationGroupCount: number | null = null;
        try {
          const res = await client.sendCommand('controller.get_association_groups', { nodeId });
          associationGroupCount = Object.keys((res.groups ?? {}) as AnyRecord).length;
        } catch {
          associationGroupCount = null;
        }

        const endpoints = ((node.endpoints ?? []) as AnyRecord[]).map((ep) => ({
          index: ep.index,
          deviceClass: ep.deviceClass
            ? {
                generic: ep.deviceClass.generic?.label ?? null,
                specific: ep.deviceClass.specific?.label ?? null,
              }
            : null,
          commandClasses: Array.isArray(ep.commandClasses)
            ? (ep.commandClasses as AnyRecord[]).map((cc) => `${cc.name} (${cc.id})`)
            : null,
        }));

        return jsonResult({
          nodeId: node.nodeId,
          name: node.name ?? null,
          location: node.location ?? null,
          device: {
            manufacturer: node.deviceConfig?.manufacturer ?? null,
            label: node.deviceConfig?.label ?? null,
            description: node.deviceConfig?.description ?? null,
            manufacturerId: node.manufacturerId ?? null,
            productId: node.productId ?? null,
            productType: node.productType ?? null,
            firmwareVersion: node.firmwareVersion ?? null,
            zwavePlusVersion: node.zwavePlusVersion ?? null,
          },
          protocol: {
            isListening: node.isListening ?? null,
            isFrequentListening: node.isFrequentListening ?? null,
            isRouting: node.isRouting ?? null,
            maxDataRate: node.maxDataRate ?? null,
            supportedDataRates: node.supportedDataRates ?? null,
            protocolVersion: node.protocolVersion ?? null,
          },
          status: statusInfo(node.status),
          ready: node.ready ?? null,
          interviewStage: node.interviewStage ?? null,
          security: {
            highestSecurityClass: securityClassInfo(node.highestSecurityClass),
            isSecure: node.isSecure ?? null,
          },
          batteryLevel: batteryLevelOf(node),
          lastSeen: node.lastSeen ?? node.statistics?.lastSeen ?? null,
          statistics: node.statistics ?? null,
          endpoints,
          associationGroupCount,
          valueCountsByCommandClass: valueCounts,
          hint: 'Use zw_get_node_values (optionally filtered by commandClass) to read the actual values.',
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_get_node_values',
    {
      description:
        'List the cached values of one node, optionally filtered to a single command class id (e.g. 112 for Configuration, 98 for Door Lock). Each entry has commandClass, endpoint, property/propertyKey, current value, and trimmed metadata. User Code CC (99) code values are ALWAYS redacted by server policy — slot status (userIdStatus) is visible, code digits are not.',
      inputSchema: {
        nodeId: nodeIdSchema,
        commandClass: commandClassSchema.optional().describe('Only return values of this command class id'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ nodeId, commandClass }) => {
      try {
        client.requireConnected();
        const node = client.getNode(nodeId);
        if (!node) {
          return errorResult(new Error(`Node ${nodeId} not found — call zw_network_overview for the node list`));
        }
        let values = (node.values ?? []) as AnyRecord[];
        if (commandClass !== undefined) {
          values = values.filter((v) => v.commandClass === commandClass);
        }
        return jsonResult({
          nodeId,
          commandClassFilter: commandClass ?? null,
          count: values.length,
          values: values.map(valueEntry),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_get_value',
    {
      description:
        'Read a single value by its value id (nodeId + commandClass + endpoint + property [+ propertyKey]) from the server-side cache. Use zw_get_node_values first to discover value ids. User Code CC (99) code values are ALWAYS redacted by server policy.',
      inputSchema: {
        nodeId: nodeIdSchema,
        commandClass: commandClassSchema,
        endpoint: endpointSchema.default(0).describe('Endpoint index (0 = root device)'),
        property: propertySchema,
        propertyKey: propertyKeySchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ nodeId, commandClass, endpoint, property, propertyKey }) => {
      try {
        const valueId: AnyRecord = { commandClass, endpoint, property };
        if (propertyKey !== undefined) valueId.propertyKey = propertyKey;
        const result = await client.sendCommand('node.get_value', { nodeId, valueId });
        const found = Object.prototype.hasOwnProperty.call(result, 'value');
        return jsonResult({
          nodeId,
          commandClass,
          endpoint,
          property,
          propertyKey: propertyKey ?? null,
          found,
          value: found ? result.value : null,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_get_node_neighbors',
    {
      description:
        'Get the neighbor table of a node — the node ids it can reach directly over RF, per the last network topology scan. Useful for diagnosing weak mesh spots before/after rebuilding routes. Neighbor data can be stale; it refreshes during route rebuilds.',
      inputSchema: { nodeId: nodeIdSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ nodeId }) => {
      try {
        const result = await client.sendCommand('controller.get_node_neighbors', { nodeId });
        return jsonResult({ nodeId, neighbors: result.neighbors ?? [] });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_get_statistics',
    {
      description:
        'Get controller statistics (messages TX/RX, dropped, timeouts), the current background RSSI per channel (live reading of RF noise floor), and per-node statistics (commands TX/RX, dropped, response timeouts, round-trip time, RSSI, route changes, last seen). The first stop for "why is my network slow/flaky" questions.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        client.requireConnected();
        const controller = client.getController() ?? {};

        let backgroundRSSI: AnyRecord | { error: string };
        try {
          backgroundRSSI = await client.sendCommand('controller.get_background_rssi');
        } catch (err) {
          backgroundRSSI = { error: err instanceof Error ? err.message : String(err) };
        }

        const nodes = client
          .getNodes()
          .filter((n) => n.statistics)
          .map((n) => ({
            nodeId: n.nodeId,
            name: n.name ?? null,
            status: statusInfo(n.status).name,
            statistics: n.statistics,
          }));

        return jsonResult({
          controller: { statistics: controller.statistics ?? null },
          backgroundRSSI,
          nodes,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_check_lifeline_health',
    {
      description:
        'Run an ACTIVE health check of the route between a node and the controller (its lifeline). WARNING: this generates real mesh traffic and takes several seconds to minutes per round — do not run it on many nodes in a loop. Returns a rating 0-10 (10 = perfect) with per-round latency, packet loss, route changes, and SNR details. Battery nodes must be awake.',
      inputSchema: {
        nodeId: nodeIdSchema,
        rounds: z.number().int().min(1).max(5).default(1).describe('Measurement rounds (1-5, default 1; more rounds = better data, more traffic)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ nodeId, rounds }) => {
      try {
        const result = await client.sendCommand(
          'node.check_lifeline_health',
          { nodeId, rounds },
          { timeoutMs: 120_000 * rounds },
        );
        return jsonResult({ nodeId, rounds, summary: result.summary ?? null });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_check_route_health',
    {
      description:
        'Run an ACTIVE health check of the route between TWO nodes (e.g. a device and its association target). WARNING: generates real mesh traffic and takes several seconds to minutes per round. Both nodes must support Powerlevel CC for full results. Returns a rating 0-10 with per-round details.',
      inputSchema: {
        nodeId: nodeIdSchema.describe('Source node id'),
        targetNodeId: nodeIdSchema.describe('Target node id'),
        rounds: z.number().int().min(1).max(5).default(1).describe('Measurement rounds (1-5, default 1)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ nodeId, targetNodeId, rounds }) => {
      try {
        const result = await client.sendCommand(
          'node.check_route_health',
          { nodeId, targetNodeId, rounds },
          { timeoutMs: 120_000 * rounds },
        );
        return jsonResult({ nodeId, targetNodeId, rounds, summary: result.summary ?? null });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_get_associations',
    {
      description:
        'Get the association groups (group number, label, max nodes, lifeline flag) and their current member nodes for every endpoint of a node. Group 1 is usually the lifeline to the controller. Use before zw_add_association / zw_remove_association.',
      inputSchema: { nodeId: nodeIdSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ nodeId }) => {
      try {
        client.requireConnected();
        const node = client.getNode(nodeId);
        if (!node) {
          return errorResult(new Error(`Node ${nodeId} not found — call zw_network_overview for the node list`));
        }

        const endpointIndexes: number[] = Array.isArray(node.endpoints)
          ? (node.endpoints as AnyRecord[]).map((ep) => ep.index as number)
          : [0];

        const endpoints: AnyRecord[] = [];
        for (const endpoint of endpointIndexes) {
          try {
            const groupsRes = await client.sendCommand('controller.get_association_groups', {
              nodeId,
              endpoint,
            });
            const assocRes = await client.sendCommand('controller.get_associations', {
              nodeId,
              endpoint,
            });

            const groups: AnyRecord = {};
            for (const [groupId, group] of Object.entries((groupsRes.groups ?? {}) as AnyRecord)) {
              const g = group as AnyRecord;
              groups[groupId] = {
                label: g.label ?? null,
                maxNodes: g.maxNodes ?? null,
                isLifeline: g.isLifeline ?? null,
                multiChannel: g.multiChannel ?? null,
                profile: g.profile ?? null,
              };
            }

            endpoints.push({
              endpoint,
              groups,
              associations: assocRes.associations ?? {},
            });
          } catch (err) {
            endpoints.push({
              endpoint,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        return jsonResult({ nodeId, endpoints });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ════════════════════════════════════════════════════════════════════════════
  // MAINTENANCE / WRITE TOOLS
  // ════════════════════════════════════════════════════════════════════════════

  server.registerTool(
    'zw_ping_node',
    {
      description:
        'Ping a node to test basic reachability right now. Returns responded: true/false. Note: pinging an ASLEEP battery device queues the ping until the device wakes up, so a timeout does not necessarily mean the device is broken — check its status in zw_network_overview first.',
      inputSchema: { nodeId: nodeIdSchema },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ nodeId }) => {
      try {
        const result = await client.sendCommand('node.ping', { nodeId }, { timeoutMs: 30_000 });
        return jsonResult({ nodeId, responded: result.responded ?? false });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_refresh_node_info',
    {
      description:
        'Re-interview a node from scratch (resets and re-reads its capabilities — like zwave-js "Re-interview node"). Use after a firmware update or when capabilities look wrong. BATTERY DEVICES MUST BE WOKEN MANUALLY (button press per the device manual) for the interview to proceed. The interview runs in the background and progress arrives via events — re-check with zw_get_node (interviewStage) after a while.',
      inputSchema: { nodeId: nodeIdSchema },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ nodeId }) => {
      try {
        await client.sendCommand('node.refresh_info', { nodeId }, { timeoutMs: 60_000 });
        return jsonResult({
          nodeId,
          started: true,
          note: 'Re-interview started. Battery devices must be woken manually. Track progress via interviewStage in zw_get_node.',
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_refresh_values',
    {
      description:
        'Re-poll ALL values of a node from the device (does not re-interview capabilities). WARNING: traffic-heavy on nodes with many values — it queries every supported command class. Prefer targeted reads when possible. Asleep battery devices answer after their next wake-up.',
      inputSchema: { nodeId: nodeIdSchema },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ nodeId }) => {
      try {
        await client.sendCommand('node.refresh_values', { nodeId }, { timeoutMs: 300_000 });
        return jsonResult({
          nodeId,
          refreshed: true,
          note: 'Value refresh requested. Updated values flow into the cache as devices answer — re-read with zw_get_node_values.',
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_rebuild_node_routes',
    {
      description:
        'Rebuild the return routes of ONE node (formerly "heal node"): rediscovers its neighbors and reassigns routes to the controller. Use when a single device has gotten slow or unreliable after being moved. Takes seconds to a few minutes; returns success: true/false. For network-wide problems use zw_begin_rebuild_routes instead.',
      inputSchema: { nodeId: nodeIdSchema },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ nodeId }) => {
      try {
        const result = await client.sendCommand(
          'controller.rebuild_node_routes',
          { nodeId },
          { timeoutMs: 600_000 },
        );
        return jsonResult({ nodeId, success: result.success ?? false });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_begin_rebuild_routes',
    {
      description:
        'Start a NETWORK-WIDE route rebuild (formerly "heal network"). WARNING: this can take a LONG time (minutes to hours on large meshes) and the mesh is degraded while it runs — only do this after physically moving the controller/devices or major network changes, ideally at a quiet time of day. Returns immediately; track per-node progress with zw_rebuild_routes_progress and abort with zw_stop_rebuild_routes.',
      inputSchema: {
        includeSleeping: z
          .boolean()
          .optional()
          .describe('Also rebuild routes for battery (sleeping) devices when they wake up (default: server default, true)'),
      },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ includeSleeping }) => {
      try {
        const args: AnyRecord = {};
        if (includeSleeping !== undefined) args.options = { includeSleeping };
        const result = await client.sendCommand('controller.begin_rebuilding_routes', args);
        return jsonResult({
          started: result.success ?? false,
          note: 'Network-wide rebuild running in the background. Poll zw_rebuild_routes_progress; stop with zw_stop_rebuild_routes.',
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_stop_rebuild_routes',
    {
      description:
        'Stop a running network-wide route rebuild started by zw_begin_rebuild_routes. Nodes already rebuilt keep their new routes.',
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async () => {
      try {
        const result = await client.sendCommand('controller.stop_rebuilding_routes');
        return jsonResult({ stopped: result.success ?? false });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_rebuild_routes_progress',
    {
      description:
        'Get the last-known progress of the network-wide route rebuild, from the live event stream: whether a rebuild is running, a per-node map (nodeId -> pending/done/failed/skipped), and the final result of the last completed rebuild.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        client.requireConnected();
        const state = client.getRebuildRoutesState();
        return jsonResult({
          isRebuildingRoutes: state.isRebuildingRoutes,
          progress: state.progress,
          lastResult: state.lastResult,
          ...(Object.keys(state.progress).length === 0 && !state.lastResult
            ? { note: 'No rebuild progress observed since this server connected. Start one with zw_begin_rebuild_routes.' }
            : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_remove_failed_node',
    {
      description:
        'Remove a node from the network WITHOUT excluding it physically. ONLY works if the controller currently marks the node as failed (dead) — the controller re-checks reachability first and rejects the removal if the node still answers. Use for devices that are gone for good (broken, discarded). The node id is freed for reuse.',
      inputSchema: { nodeId: nodeIdSchema },
      annotations: { destructiveHint: true, idempotentHint: false },
    },
    async ({ nodeId }) => {
      try {
        await client.sendCommand('controller.remove_failed_node', { nodeId }, { timeoutMs: 60_000 });
        return jsonResult({ nodeId, removed: true });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_set_config_parameter',
    {
      description:
        'Set a device configuration parameter (Configuration CC, the principal device-tuning write): nodeId + parameter number + numeric value. For parameters known to the device database, valueSize/valueFormat are optional; for raw/undocumented parameters provide valueSize (1, 2 or 4 bytes) and valueFormat (0=signed, 1=unsigned, 2=enumerated, 3=bitfield). Use bitMask to address one field of a partial parameter. Check current values first via zw_get_node_values with commandClass 112.',
      inputSchema: {
        nodeId: nodeIdSchema,
        parameter: z.number().int().min(0).max(65535).describe('Configuration parameter number (see device manual)'),
        value: z.number().int().describe('New numeric value for the parameter'),
        valueSize: z
          .union([z.literal(1), z.literal(2), z.literal(4)])
          .optional()
          .describe('Parameter size in bytes — required for parameters not in the device config database'),
        valueFormat: z
          .number()
          .int()
          .min(0)
          .max(3)
          .optional()
          .describe('Value format: 0=SignedInteger, 1=UnsignedInteger, 2=Enumerated, 3=BitField (pair with valueSize)'),
        bitMask: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Bit mask for partial parameters (e.g. 0xff00 to write only those bits)'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ nodeId, parameter, value, valueSize, valueFormat, bitMask }) => {
      try {
        const args: AnyRecord = { nodeId, parameter, value };
        if (valueSize !== undefined) args.valueSize = valueSize;
        if (valueFormat !== undefined) args.valueFormat = valueFormat;
        if (bitMask !== undefined) args.bitMask = bitMask;
        const result = await client.sendCommand('node.set_raw_config_parameter_value', args, {
          timeoutMs: 60_000,
        });
        return jsonResult({ nodeId, parameter, value, bitMask: bitMask ?? null, result });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_set_value',
    {
      description:
        `Write a value to a device via its value id (commandClass + endpoint + property [+ propertyKey]) — the generic device write. POLICY: writes to these command classes are ALWAYS REJECTED, no exceptions: ${FORBIDDEN_CCS_TEXT}. That means no lock/unlock, no user-code changes, no lock schedules through this server (reading lock state is fine). For configuration parameters prefer zw_set_config_parameter. Find writable values with zw_get_node_values (metadata.writeable).`,
      inputSchema: {
        nodeId: nodeIdSchema,
        commandClass: commandClassSchema,
        endpoint: endpointSchema.default(0).describe('Endpoint index (0 = root device)'),
        property: propertySchema,
        propertyKey: propertyKeySchema,
        value: z
          .union([z.string(), z.number(), z.boolean(), z.record(z.unknown()), z.array(z.unknown())])
          .describe('The value to write (type must match the value\'s metadata, e.g. number for a dimmer level)'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ nodeId, commandClass, endpoint, property, propertyKey, value }) => {
      try {
        // Lock-safety denylist — checked BEFORE anything goes on the wire.
        assertWriteAllowed(commandClass);

        const valueId: AnyRecord = { commandClass, endpoint, property };
        if (propertyKey !== undefined) valueId.propertyKey = propertyKey;
        const result = await client.sendCommand(
          'node.set_value',
          { nodeId, valueId, value },
          { timeoutMs: 60_000 },
        );

        // Schema >= 29 returns {result: {status, remainingDuration?, message?}}.
        const setValueResult = (result.result ?? null) as AnyRecord | null;
        const status = typeof setValueResult?.status === 'number' ? setValueResult.status : null;
        return jsonResult({
          nodeId,
          valueId,
          status:
            status !== null
              ? { value: status, name: SET_VALUE_STATUS_NAMES[status] ?? `unknown (${status})` }
              : null,
          message: setValueResult?.message ?? null,
          remainingDuration: setValueResult?.remainingDuration ?? null,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_add_association',
    {
      description:
        'Add a target node to an association group of a source node (e.g. make a wall switch directly control a lamp module). Get groups and current members first with zw_get_associations. The group must accept the target (security classes must be compatible) or the server rejects it. Group 1 is usually the lifeline — leave it pointing at the controller.',
      inputSchema: {
        nodeId: nodeIdSchema.describe('Source node id (the node whose association group is edited)'),
        endpoint: endpointSchema.optional().describe('Source endpoint index (omit for the root device)'),
        group: z.number().int().min(1).max(255).describe('Association group number on the source node'),
        targetNodeId: nodeIdSchema.describe('Node id to add to the group'),
        targetEndpoint: endpointSchema.optional().describe('Target endpoint index (only for multi-channel associations)'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ nodeId, endpoint, group, targetNodeId, targetEndpoint }) => {
      try {
        const association: AnyRecord = { nodeId: targetNodeId };
        if (targetEndpoint !== undefined) association.endpoint = targetEndpoint;
        const args: AnyRecord = { nodeId, group, associations: [association] };
        if (endpoint !== undefined) args.endpoint = endpoint;
        await client.sendCommand('controller.add_associations', args, { timeoutMs: 60_000 });
        return jsonResult({ nodeId, endpoint: endpoint ?? 0, group, added: association });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'zw_remove_association',
    {
      description:
        'Remove a target node from an association group of a source node. Get groups and current members first with zw_get_associations. Removing the controller from group 1 (lifeline) breaks status reporting — only do that deliberately.',
      inputSchema: {
        nodeId: nodeIdSchema.describe('Source node id (the node whose association group is edited)'),
        endpoint: endpointSchema.optional().describe('Source endpoint index (omit for the root device)'),
        group: z.number().int().min(1).max(255).describe('Association group number on the source node'),
        targetNodeId: nodeIdSchema.describe('Node id to remove from the group'),
        targetEndpoint: endpointSchema.optional().describe('Target endpoint index (only for multi-channel associations)'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ nodeId, endpoint, group, targetNodeId, targetEndpoint }) => {
      try {
        const association: AnyRecord = { nodeId: targetNodeId };
        if (targetEndpoint !== undefined) association.endpoint = targetEndpoint;
        const args: AnyRecord = { nodeId, group, associations: [association] };
        if (endpoint !== undefined) args.endpoint = endpoint;
        await client.sendCommand('controller.remove_associations', args, { timeoutMs: 60_000 });
        return jsonResult({ nodeId, endpoint: endpoint ?? 0, group, removed: association });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
