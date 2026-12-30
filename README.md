# MCP Rollout

**Should the server or the client ship first?** Run both sides of the tool contract against a sequence of offline fixtures. Get a client × server matrix and the shortest upgrade order supported by the samples.

[Run the demo](#quick-start) · [Supply your own fixtures](#fixture-contract) · [CI](#ci-and-api) · [中文说明](#中文说明)

## A release that needs a bridge

A lookup tool moves from `q` to `query` and from `items` to `hits`. Upgrading either end directly breaks the other. An intermediate server can handle both forms. The [example](bridge.json) models all three releases.

| Client ↓ / Server → | v1 | bridge | v3 |
| --- | :---: | :---: | :---: |
| **v1** | ① Pass | ② Pass | Blocked |
| **bridge** | Blocked | Pass | Blocked |
| **v3** | Blocked | ③ Pass | ④ Pass |

Ship the bridge server, refresh the clients to v3, then switch the server to v3. The intermediate client is never needed. Remove the middle release from the fixture and the same planner reports that no forward route exists.

## Quick start

Use Node.js 24.12+ and pnpm 11.25.0. Node runs the TypeScript sources directly.

```sh
git clone https://github.com/HENGXINMAO/mcp-rollout.git
cd mcp-rollout
pnpm install --frozen-lockfile --ignore-scripts
node cli.ts bridge.json
node cli.ts bridge.json --json
```

The default output is a Markdown report. Pass `-` instead of a path for stdin. The program runs offline after installation. It never connects to an MCP server, invokes a tool or sends a fixture to an LLM.

### Why both directions matter

Suppose the cached client still expects `items`, while the server now emits `hits`. A request may reach the server successfully but the receiving client can reject the response. A historical [cached catalog report](https://github.com/anthropics/claude-ai-mcp/issues/45) and the [contract drift discussion](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/2743) motivate this check.

For a client at release **C** and a server at release **S**, check every tool in C.

1. Does S still expose the name? Missing tools block the pair.
2. Do **C’s** recorded arguments satisfy **S’s** input schema?
3. If C declares an output schema, do **S’s** successful results contain structured content accepted by **C’s** cached output schema?

| Cell | Evidence |
| --- | --- |
| `pass` | All required examples are present and pass. |
| `unknown` | No contradiction is observed, but one or more required sample sets are empty. |
| `blocked` | A missing tool or a failing observation exists, even if other samples are missing. |

Each release must accept its own supplied samples. A broken baseline is an input error, preventing an invalid fixture from being misreported as a regression.

## Fixture contract

Start with [bridge.json](bridge.json). The input contains an ordered `versions` array, oldest to newest. A single entry looks like this.

```json
{
  "id": "v1",
  "tools": [{
    "name": "lookup",
    "inputSchema": {
      "type": "object",
      "properties": { "q": { "type": "string" } },
      "required": ["q"]
    },
    "outputSchema": {
      "type": "object",
      "properties": { "items": { "type": "array" } },
      "required": ["items"]
    }
  }],
  "calls": [{ "name": "lookup", "arguments": { "q": "ceramics" } }],
  "results": [{ "name": "lookup", "structuredContent": { "items": ["pottery"] } }]
}
```

- Copy the relevant tools from a complete `tools/list` snapshot. Include every page. The catalog represents what that client may use. Extra server tools are allowed. IDs and names use 1–96 ASCII letters, digits, dots, underscores or hyphens.
- `calls` holds argument examples, grouped internally by tool name. Omitted `arguments` means an empty object. Fields that are absent, explicitly null or the string `"null"` remain distinct.
- `results` contains successful output examples, tagged with the original tool name. A row containing only `name` records an observed text-only success. An empty array records **no evidence**. Do not include error responses or raw transport envelopes.
- Pass trusted, synthetic or redacted fixtures only. The report includes version IDs, tool names, counts, rule keywords and zero-based per-tool sample indices. It omits arguments, result bodies, descriptions, validation messages and property paths. Keep identifying names out of shared reports.
- The CLI accepts UTF-8 JSON up to 4 MiB. The planner accepts 2–16 versions, 1–100 tools per version, 300 tools across all versions, up to 5,000 rows in each sample array and 10,000 samples total.

### Validation boundaries

The [MCP tool specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) uses JSON Schema 2020-12 by default. This tool uses [Ajv](https://ajv.js.org/json-schema.html) with object-root schemas. The other supported dialect is explicit `http://json-schema.org/draft-07/schema#`. Use self-contained synchronous schemas. No external reference loading, format assertions, value coercion or default injection. Use unique JSON keys and JavaScript-safe numeric values. Schemas are compiled locally, so use only trusted inputs.

The matrix checks observed examples independently in each direction. It cannot establish universal schema inclusion, business semantics, tool behavior, traffic frequency or whether a response corresponds to a particular request. A route may change when the fixtures change.

## CI and API

| Exit | Meaning |
| --- | --- |
| 0 | `observed_route` spans the first and last release with passing cells. |
| 1 | `insufficient_samples` if allowing unknown cells could connect the endpoints, otherwise `blocked`. |
| 2 | Malformed manifest, unsupported schema, broken baseline, invalid arguments to the CLI or unreadable input. |

```ts
import { readFileSync } from "node:fs"
import { plan } from "./rollout.ts"

const result = plan(JSON.parse(readFileSync("bridge.json", "utf8")))
console.log(result.matrix[0][2].findings)
console.log(result.route) // zero-based { client, server } steps, including the starting pair
```

The planner uses breadth-first search over the matrix. Each edge advances **one** side to a later version, with skips allowed. All instances of that side must finish transitioning before the next step. It minimizes the number of transitions with a deterministic server-first tie break. A second optimistic search separates insufficient evidence from impossible forward progress. No rollback, simultaneous switch, deployment duration or partially drained multi-cohort state is modeled.

```sh
pnpm run check
pnpm test
```

The tests check both directions, nullable inputs, absent evidence, redacted output and CLI failures. An independent path enumerator checks all 19,683 possible 3 × 3 matrices twice, first under strict and then under optimistic rules.

## 中文说明

MCP Rollout 用历史调用和结构化结果判断客户端和服务端应先升级哪一侧。它将旧请求放进新服务端输入约束，再将新结果放进旧客户端缓存的输出约束。通过、缺少样本和明确失败分别标记。运行 `node cli.ts bridge.json` 可查看示例。

工具只验证给定样本，按每次完整更新一侧的规则求最少步骤。它不调用真实工具，不执行部署，也不能证明未见输入都兼容。

[MIT](LICENSE) · HENGXINMAO
