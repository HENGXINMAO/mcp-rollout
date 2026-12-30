/** Offline evidence for an MCP client and server rollout. */
import { Ajv, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";

type Obj = Record<string, unknown>;
type Tool = {
  name: string;
  input: ValidateFunction;
  output?: ValidateFunction;
  calls: Obj[];
  results: (Obj | undefined)[];
};
type Release = { id: string; tools: Map<string, Tool> };
export type Verdict = "pass" | "blocked" | "unknown";
export type Step = { client: number; server: number };
export type Finding = {
  tool: string;
  direction: "call" | "result";
  reason: "missing_tool" | "no_samples" | "rejected" | "no_structured_content";
  sample?: number;
  keyword?: string;
};
export type Cell = {
  verdict: Verdict;
  checkedCalls: number;
  checkedResults: number;
  findings: Finding[];
};
export type Report = {
  versions: string[];
  matrix: Cell[][];
  route: Step[] | null;
  outcome: "observed_route" | "insufficient_samples" | "blocked";
};

export class ManifestError extends Error {}
function expect(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new ManifestError(msg);
}
function object(x: unknown): x is Obj {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
function list(x: unknown, max: number, label: string): unknown[] {
  expect(
    Array.isArray(x) && x.length <= max,
    label + " must be an array with at most " + max + " entries",
  );
  return x;
}
function only(x: Obj, allowed: string[], path: string) {
  expect(
    Object.keys(x).every((k) => allowed.includes(k)),
    path + " contains an unknown field",
  );
}
function id(x: unknown, path: string) {
  expect(
    typeof x === "string" && /^[A-Za-z0-9_.-]{1,96}$/.test(x),
    path + " requires an ASCII identifier",
  );
  return x;
}

function compile(raw: unknown, path: string) {
  expect(
    object(raw) && raw.type === "object",
    path + " must be an object schema with type object",
  );
  const dialect = raw.$schema;
  expect(!("$async" in raw), path + " cannot be an asynchronous schema");
  const legacy = dialect === "http://json-schema.org/draft-07/schema#";
  expect(
    legacy ||
      dialect === undefined ||
      dialect === "https://json-schema.org/draft/2020-12/schema",
    path + " has an unsupported schema dialect",
  );
  const options = {
    strictSchema: true,
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
    validateFormats: false,
    ownProperties: true,
    logger: false as const,
  };
  try {
    const ajv = legacy ? new Ajv(options) : new Ajv2020(options);
    return ajv.compile(raw);
  } catch {
    throw new ManifestError(
      path + " cannot be compiled. Check the dialect, references and keywords.",
    );
  }
}
function parse(input: unknown): Release[] {
  expect(object(input), "Expected a manifest object");
  only(input, ["versions"], "Manifest");
  const versions = list(input.versions, 16, "versions");
  expect(versions.length >= 2, "Provide two or more ordered versions");
  const seen = new Set<string>();
  let toolCount = 0,
    sampleCount = 0;
  return versions.map((raw, v) => {
    const label = "versions[" + v + "]";
    expect(object(raw), label + " must be an object");
    only(raw, ["id", "tools", "calls", "results"], label);
    const version = id(raw.id, label + ".id");
    expect(!seen.has(version), label + " duplicates a version");
    seen.add(version);
    const tools = new Map<string, Tool>();
    for (const [i, row] of list(raw.tools, 100, label + ".tools").entries()) {
      const place = label + ".tools[" + i + "]";
      expect(object(row), place + " must be an object");
      const name = id(row.name, place + ".name");
      expect(!tools.has(name), place + " duplicates a name");
      expect(++toolCount <= 300, "At most 300 tool declarations per manifest");
      // Tool metadata such as descriptions may be copied from tools/list.
      // Reject near-miss casing for contract fields rather than dropping an output guard.
      for (const k of Object.keys(row)) {
        if (/schema/i.test(k) && !["inputSchema", "outputSchema"].includes(k))
          throw new ManifestError(place + " has an unknown schema field");
      }
      tools.set(name, {
        name,
        input: compile(row.inputSchema, place + ".inputSchema"),
        output:
          row.outputSchema === undefined
            ? undefined
            : compile(row.outputSchema, place + ".outputSchema"),
        calls: [],
        results: [],
      });
    }
    expect(tools.size, label + " has no tools");
    for (const group of ["calls", "results"] as const) {
      const rows = list(
        raw[group] === undefined ? [] : raw[group],
        5000,
        label + "." + group,
      );
      for (const [i, item] of rows.entries()) {
        const pos = label + "." + group + "[" + i + "]";
        expect(++sampleCount <= 10000, "At most 10000 samples per manifest");
        expect(object(item), pos + " must be an object");
        const tool = tools.get(id(item.name, pos + ".name"));
        expect(tool, pos + " refers to an undeclared tool");
        if (group === "calls") {
          only(item, ["name", "arguments"], pos);
          const args = item.arguments === undefined ? {} : item.arguments;
          expect(
            object(args) && tool.input(args),
            pos + " fails its own input contract",
          );
          tool.calls.push(args);
        } else {
          only(item, ["name", "structuredContent"], pos);
          const result = item.structuredContent;
          expect(
            result === undefined || object(result),
            pos + " expects an object for structuredContent",
          );
          expect(
            !tool.output || (result !== undefined && tool.output(result)),
            pos + " fails its own output contract",
          );
          tool.results.push(result);
        }
      }
    }
    return { id: version, tools };
  });
}

function rejected(
  tool: string,
  direction: Finding["direction"],
  sample: number,
  validator: ValidateFunction,
): Finding {
  // No Ajv message, JSON Pointer, property name or actual payload enters the report.
  const keyword = validator.errors?.[0]?.keyword;
  return {
    tool,
    direction,
    sample,
    reason: "rejected",
    keyword: keyword && /^[a-zA-Z0-9_]+$/.test(keyword) ? keyword : "schema",
  };
}

function compare(client: Release, server: Release): Cell {
  let checkedCalls = 0,
    checkedResults = 0;
  const findings: Finding[] = [];
  for (const [name, c] of client.tools) {
    const s = server.tools.get(name);
    if (!s) {
      findings.push({ tool: name, direction: "call", reason: "missing_tool" });
      continue;
    }
    if (!c.calls.length)
      findings.push({ tool: name, direction: "call", reason: "no_samples" });
    c.calls.forEach((args, i) => {
      checkedCalls++;
      if (!s.input(args)) findings.push(rejected(name, "call", i, s.input));
    });
    const accepts = c.output;
    if (!accepts) continue;
    if (!s.results.length)
      findings.push({ tool: name, direction: "result", reason: "no_samples" });
    s.results.forEach((value, i) => {
      checkedResults++;
      if (value === undefined)
        findings.push({
          tool: name,
          direction: "result",
          reason: "no_structured_content",
          sample: i,
        });
      else if (!accepts(value))
        findings.push(rejected(name, "result", i, accepts));
    });
  }
  const verdict = findings.some((f) => f.reason !== "no_samples")
    ? "blocked"
    : findings.length
      ? "unknown"
      : "pass";
  return { checkedCalls, checkedResults, verdict, findings };
}

/** Breadth-first search. Each edge advances one whole cohort. A release can be skipped. */
export function shortest(
  matrix: Verdict[][],
  optimistic = false,
): Step[] | null {
  const n = matrix.length;
  const possible = (v: Verdict) =>
    v === "pass" || (optimistic && v === "unknown");
  if (!n || !possible(matrix[0][0])) return null;
  const queue = [0],
    parents = new Map<number, number>([[0, -1]]);
  function visit(parent: number, c: number, s: number) {
    const index = c * n + s;
    if (!parents.has(index) && possible(matrix[c][s])) {
      parents.set(index, parent);
      queue.push(index);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const index = queue[head],
      c = Math.floor(index / n),
      s = index % n;
    if (index === n * n - 1) {
      const steps = [];
      for (let p = index; p !== -1; p = parents.get(p)!)
        steps.push({ client: Math.floor(p / n), server: p % n });
      return steps.reverse();
    }
    for (let next = n - 1; next > s; next--) visit(index, c, next);
    for (let next = n - 1; next > c; next--) visit(index, next, s);
  }
  return null;
}

export function plan(input: unknown): Report {
  const versions = parse(input);
  const matrix = versions.map((c) => versions.map((s) => compare(c, s)));
  const states = matrix.map((row) => row.map((x) => x.verdict));
  const route = shortest(states);
  return {
    versions: versions.map((v) => v.id),
    matrix,
    route,
    outcome: route
      ? "observed_route"
      : shortest(states, true)
        ? "insufficient_samples"
        : "blocked",
  };
}

export function markdown(report: Report): string {
  const { versions, matrix, route } = report;
  const code = (v: string) => "\x60" + v + "\x60";
  const cells = (values: string[]) => "| " + values.join(" | ") + " |";
  const output = [
    "# MCP rollout",
    "",
    cells(["Client ↓ / Server →", ...versions.map(code)]),
    cells(new Array(versions.length + 1).fill("---")),
  ];
  matrix.forEach((row, i) =>
    output.push(cells([code(versions[i]), ...row.map((x) => x.verdict)])),
  );
  output.push(
    "",
    "## " +
      {
        observed_route: "Shortest observed route",
        insufficient_samples: "No proven route with these samples",
        blocked: "No forward route",
      }[report.outcome],
    "",
  );
  if (route)
    route.forEach(({ client, server }, i) =>
      output.push(
        i +
          1 +
          ". Client " +
          code(versions[client]) +
          " / server " +
          code(versions[server]),
      ),
    );
  else
    output.push(
      report.outcome === "blocked"
        ? "Even treating unknown cells as passes cannot connect these releases."
        : "Collect missing samples before choosing an upgrade order.",
    );
  const findings: string[] = [];
  matrix.forEach((row, i) =>
    row.forEach((cell, j) =>
      cell.findings.forEach((f) => {
        findings.push(
          "- " +
            code(versions[i]) +
            " / " +
            code(versions[j]) +
            " · " +
            code(f.tool) +
            " · " +
            f.direction +
            (f.sample === undefined ? "" : " #" + f.sample) +
            " · " +
            code(f.reason) +
            (f.keyword ? " (" + code(f.keyword) + ")" : ""),
        );
      }),
    ),
  );
  if (findings.length)
    output.push(
      "",
      "## Findings by client / server",
      "",
      ...findings.slice(0, 60),
    );
  if (findings.length > 60)
    output.push(
      "",
      "Showing the first 60 of " +
        findings.length +
        " findings. Use --json for all rows.",
    );
  output.push(
    "",
    "Pass means the supplied examples fit. Unseen values and behavior are outside this check.",
  );
  return output.join("\n");
}
