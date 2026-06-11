# Z-Wave JS Maintenance MCP Server

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io) server for **maintaining and troubleshooting a Z-Wave mesh** through [zwave-js-ui](https://github.com/zwave-js/zwave-js-ui). It connects to zwave-js-ui's embedded WebSocket server (the [zwave-js-server](https://github.com/zwave-js/zwave-js-server) protocol on port 3000 — the same API Home Assistant uses) and exposes a curated tool surface to AI agents: network health, node diagnostics, route rebuilding, value/config tuning, and association management — with a **hard, server-side safety policy around door locks**.

This is **not** a home-control server, and it is deliberately **not** raw access to the Z-Wave driver. Ask an agent "why is the hallway dimmer flaky?", "rebuild routes for node 12", or "bump parameter 13 on the office switch" — it can never unlock a door or touch a PIN code.

## Table of Contents

- [Security Model](#security-model)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [Environment Variables](#environment-variables)
- [Protocol & Schema Version](#protocol--schema-version)
- [Running with Docker](#running-with-docker)
- [Running with Docker Compose](#running-with-docker-compose)
- [Deploying to Kubernetes](#deploying-to-kubernetes)
- [Connecting to Claude](#connecting-to-claude)
- [Tools Reference](#tools-reference)
- [Versioning](#versioning)
- [Development](#development)
- [Testing](#testing)

---

## Security Model

This server exists because the upstream zwave-js WS server is all-or-nothing: anything that can reach it has full control of the network, **including lock actuation and user-code (PIN) management**. zwavejs-mcp narrows that to a maintenance surface, enforced server-side at two choke points:

### 1. Redaction (reads)

A single `sanitize()` function is applied to **every** tool response before it leaves the server:

- Any value belonging to the **User Code CC (99 / 0x63)** has its value replaced with `"[REDACTED: user code]"` — in node dumps, value lists, single-value reads, and event-derived data alike.
- Slot **metadata** passes through: which user-id slots exist and their `userIdStatus` (available/enabled/disabled), plus device capability flags. The code digits themselves never do.
- Belt-and-suspenders: any value or object key named like `/userCode/i` (also `adminCode`, `masterCode`) is redacted **regardless of command class**.

Reading **Door Lock CC state** (locked/unlocked, `currentMode`) is allowed — visibility is fine, actuation is not.

### 2. Write denylist

`zw_set_value` (and every other write path) **rejects with a structured policy error** — `{"error": "policy_violation", "policy": "lock-safety", ...}` — any write where the command class is one of:

| CC | Name | What it would do |
|---|---|---|
| 98 / 0x62 | Door Lock | lock/unlock actuation |
| 99 / 0x63 | User Code | create/change/delete PIN codes |
| 118 / 0x76 | Lock | legacy lock actuation |
| 78 / 0x4E | Schedule Entry Lock | lock access schedules |

The denylist runs **before anything touches the wire**. No lock/unlock, no code changes, no lock schedules — period.

### Deliberately absent

These capabilities are intentionally **not** implemented. Do not "fix" this by adding them:

| Capability | Why it's absent |
|---|---|
| Inclusion / exclusion (network membership) | Adding/removing devices changes the trust boundary and can prompt for security keys; it belongs in the zwave-js-ui UI with a human present. |
| Replace failed node | A re-inclusion flow in disguise (same reasons as above). |
| Firmware OTA updates | Can brick devices; needs human-verified firmware files. |
| Security key management | Agents must never read or rotate S0/S2 network keys. |
| Driver soft reset / restart | Availability protection for the whole mesh. |
| Lock / unlock actuation | The point of this server. Use Home Assistant (with its own auth + audit trail) if you truly need remote lock control. |
| User-code read or write | PIN codes never transit an LLM context, in either direction. |

### Inbound auth

Set `MCP_AUTH_TOKEN` and every `/mcp` request must present `Authorization: Bearer <token>` (constant-time compared) or receive a 401. Only `/health` is exempt.

### The upstream is unauthenticated — pair with NetworkPolicies

The zwave-js WS server **has no authentication of its own**. This server's policy only means something if zwavejs-mcp is the *only* path to that socket. In Kubernetes, enforce it at the network layer (reference manifest in [`k8s/networkpolicy.yaml`](k8s/networkpolicy.yaml)):

- **zwavejs-mcp ingress:** only from the namespace/pods where your MCP-consuming agents run, port 3000.
- **zwavejs-mcp egress:** only to the zwave-js-ui pod's WS port (plus DNS).
- **zwave-js-ui ingress:** only from zwavejs-mcp (and whatever else legitimately uses it, e.g. Home Assistant).

That way even a fully compromised agent can only ever speak MCP to this server, and the unauthenticated upstream socket is unreachable from anywhere else.

---

## Requirements

- [zwave-js-ui](https://github.com/zwave-js/zwave-js-ui) with its **WS Server** enabled (Settings → Home Assistant → WS Server, default port 3000). Built and tested against zwave-js-ui **11.19.1**.
- Docker (for container deployment) or Node.js 20+ (for local development)
- An MCP-compatible client (Claude Desktop, Claude Code, etc.) speaking streamable HTTP

---

## Quick Start

```bash
docker run -p 3001:3000 \
  -e ZWAVE_WS_URL=ws://zwave-js-ui.local:3000 \
  -e MCP_AUTH_TOKEN=$(openssl rand -hex 24) \
  ghcr.io/koolsb/zwavejs-mcp:latest
```

The MCP endpoint is `http://localhost:3001/mcp`.

---

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `ZWAVE_WS_URL` | **Yes** | — | WebSocket URL of the zwave-js-ui embedded WS server (the zwave-js-server protocol, **not** the web UI on 8091), e.g. `ws://zwavejs.home-automation.svc.cluster.local:3000`. |
| `MCP_AUTH_TOKEN` | No | — | When set, every `/mcp` request must carry `Authorization: Bearer <token>`; otherwise 401. `/health` is always open. Strongly recommended — remember the upstream socket is unauthenticated. |
| `PORT` | No | `3000` | TCP port the HTTP server listens on. |

---

## Protocol & Schema Version

This server targets **zwave-js-server API schema 49** and negotiates down to whatever the connected server supports (`min(49, server maxSchemaVersion)` via `set_api_schema`).

Evidence for the target: zwave-js-ui **11.19.1** pins `"@zwave-js/server": "^3.9.0"` and `"zwave-js": "15.24.2"` in its `package.json`; @zwave-js/server **3.9.0** declares `maxSchemaVersion = 49` (`src/lib/const.ts`). The route-rebuild commands used here (`controller.rebuild_node_routes`, `controller.begin_rebuilding_routes`, `controller.stop_rebuilding_routes` — the modern names for "heal") require schema ≥ 32; the client logs a warning if it has to negotiate below that.

Connection lifecycle: on connect the server sends `{type: "version", ..., maxSchemaVersion}`; the client sends `set_api_schema`, then `start_listening`, which returns the full network state dump (`{state: {controller, nodes: [...]}}`) and subscribes to the event stream. The client holds that state in memory, keeps it fresh from events (node added/removed, value added/updated/removed, statistics, rebuild-routes progress), and reconnects with exponential backoff when the connection drops. While disconnected, tools fail fast with a clear "not connected" error instead of hanging.

---

## Running with Docker

```bash
docker run -d \
  --name zwavejs-mcp \
  --restart unless-stopped \
  -p 3001:3000 \
  -e ZWAVE_WS_URL=ws://zwave-js-ui.local:3000 \
  -e MCP_AUTH_TOKEN=change-me \
  ghcr.io/koolsb/zwavejs-mcp:latest

# Health check (includes upstream connection status)
curl http://localhost:3001/health
```

---

## Running with Docker Compose

1. Copy [`docker-compose.yml`](docker-compose.yml) and edit the environment variables.
2. Start the server:

```bash
docker compose up -d
```

---

## Deploying to Kubernetes

Reference manifests live in [`k8s/`](k8s/) — a Deployment (with Secret template, probes, non-root security context), a ClusterIP Service, and the [NetworkPolicy](#the-upstream-is-unauthenticated--pair-with-networkpolicies) that completes the security model. They are examples: in a GitOps setup, adapt them to your repo's conventions (SealedSecrets, your namespaces/labels).

```bash
kubectl create secret generic zwavejs-mcp \
  --from-literal=MCP_AUTH_TOKEN=<random token>

kubectl apply -f k8s/deployment.yaml -f k8s/service.yaml -f k8s/networkpolicy.yaml
```

Inside the cluster the server is reachable at `http://zwavejs-mcp.default.svc.cluster.local:3000/mcp`.

---

## Connecting to Claude

Add the server to Claude Code:

```bash
claude mcp add --transport http zwavejs \
  http://localhost:3001/mcp \
  --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

Or in a `.mcp.json` / MCP client config:

```json
{
  "mcpServers": {
    "zwavejs": {
      "type": "http",
      "url": "http://localhost:3001/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

The HTTP layer is stateless: every JSON-RPC request is handled by a fresh MCP server instance, which is what you want behind a Kubernetes Service. The WebSocket connection and the in-memory network state are shared and persistent underneath.

---

## Tools Reference

### Read tools

| Tool | Arguments | Description |
|---|---|---|
| `zw_network_overview` | — | Controller summary (homeId, controller node id, firmware/SDK, RF region, statistics) + compact per-node list (status, ready, interview stage, security class, battery, last seen). **The go-to first call.** |
| `zw_get_node` | `nodeId` | Full detail for one node: identity, firmware, endpoints, security, statistics, association group count, and a value **count** per CC (values themselves via `zw_get_node_values`) |
| `zw_get_node_values` | `nodeId`, `commandClass?` | Cached values of a node, optionally filtered by CC — sanitized (user codes redacted) |
| `zw_get_value` | `nodeId`, `commandClass`, `endpoint?`, `property`, `propertyKey?` | Single value by value id — sanitized |
| `zw_get_node_neighbors` | `nodeId` | Neighbor table (last-known topology) |
| `zw_get_statistics` | — | Controller statistics + live background RSSI + per-node statistics (RTT, TX/RX, drops, RSSI) |
| `zw_check_lifeline_health` | `nodeId`, `rounds?` (1-5, default 1) | **Active** node↔controller health check — generates mesh traffic, takes seconds to minutes; rating 0-10 with latency/route stats |
| `zw_check_route_health` | `nodeId`, `targetNodeId`, `rounds?` | **Active** node↔node route health check — same warnings |
| `zw_get_associations` | `nodeId` | Association group definitions + current members, all endpoints |

### Maintenance / write tools

| Tool | Arguments | Description |
|---|---|---|
| `zw_ping_node` | `nodeId` | Reachability test (asleep battery devices answer on wake-up) |
| `zw_refresh_node_info` | `nodeId` | Re-interview a node — battery devices must be woken manually; progress arrives via events, re-check with `zw_get_node` |
| `zw_refresh_values` | `nodeId` | Re-poll all values of a node — traffic-heavy on big nodes |
| `zw_rebuild_node_routes` | `nodeId` | Single-node route rebuild (formerly "heal node") |
| `zw_begin_rebuild_routes` | `includeSleeping?` | **Network-wide** rebuild — can take a long time and degrades the mesh while running; track via `zw_rebuild_routes_progress` |
| `zw_stop_rebuild_routes` | — | Stop a running network-wide rebuild |
| `zw_rebuild_routes_progress` | — | Last-known progress map from the event stream (nodeId → pending/done/failed/skipped) |
| `zw_remove_failed_node` | `nodeId` | Remove a node the controller marks as failed (rejected if it still answers) |
| `zw_set_config_parameter` | `nodeId`, `parameter`, `value`, `valueSize?`, `valueFormat?`, `bitMask?` | The principal device-tuning write (Configuration CC 0x70) |
| `zw_set_value` | `nodeId`, `commandClass`, `endpoint?`, `property`, `propertyKey?`, `value` | Generic value write — **CCs 98/99/118/78 are always rejected** ([denylist](#2-write-denylist)) |
| `zw_add_association` | `nodeId`, `endpoint?`, `group`, `targetNodeId`, `targetEndpoint?` | Add a member to an association group |
| `zw_remove_association` | `nodeId`, `endpoint?`, `group`, `targetNodeId`, `targetEndpoint?` | Remove a member from an association group |

---

## Versioning

Releases are automated with [release-please](https://github.com/googleapis/release-please): conventional commits on `main` accumulate into a release PR; merging it tags a release and publishes `ghcr.io/koolsb/zwavejs-mcp` (multi-arch `linux/amd64` + `linux/arm64`) with semver tags.

---

## Development

```bash
git clone https://github.com/koolsb/zwavejs-mcp.git
cd zwavejs-mcp
npm install

# Point at a real zwave-js-ui WS server
export ZWAVE_WS_URL=ws://zwave-js-ui.local:3000

npm run dev      # tsx dev run on :3000
npm run build    # compile to dist/
npm start        # run compiled output
```

Then connect any MCP client to `http://localhost:3000/mcp` (no `MCP_AUTH_TOKEN` set = no inbound auth, fine for local dev).

A quick smoke test without an MCP client:

```bash
curl -s http://localhost:3000/health
curl -s -X POST http://localhost:3000/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

---

## Testing

```bash
npm test           # vitest, single run
npm run test:watch # watch mode
```

The suite covers the bearer-auth middleware (real HTTP requests against the Express app), the zwave-js-server handshake/schema negotiation/state load/event application/reconnect/timeout behavior against an in-process mock zwave-js-server, and — end-to-end through a real MCP client — both lock-safety choke points: User Code values come back redacted from every read path (including event-derived data) while `userIdStatus` slot metadata passes through, and `zw_set_value` rejects CCs 98/99/118/78 with a structured policy error before anything reaches the wire while Configuration (112) writes go through. No real Z-Wave network is contacted.
