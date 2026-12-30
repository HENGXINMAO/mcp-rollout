import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  ManifestError,
  plan,
  shortest,
  markdown,
  type Verdict,
} from "./rollout.ts";

function demo() {
  return JSON.parse(
    readFileSync(new URL("./bridge.json", import.meta.url), "utf8"),
  );
}
function pair() {
  const x = demo().versions[0];
  return { versions: [x, { ...structuredClone(x), id: "new" }] };
}
test("both direct orders fail, a bridge server connects the rollout", () => {
  const bundle = demo();
  const r = plan(bundle);
  assert.deepEqual(r.route, [
    { client: 0, server: 0 },
    { client: 0, server: 1 },
    { client: 2, server: 1 },
    { client: 2, server: 2 },
  ]);
  assert.deepEqual(
    r.matrix[0][2].findings.map((f) => f.direction),
    ["call", "result"],
  );
  bundle.versions.splice(1, 1);
  assert.equal(plan(bundle).outcome, "blocked");
});

test("new results are checked against cached output contracts", () => {
  const b = pair();
  // Old output must have items. New server drops the schema and sends text only.
  delete b.versions[1].tools[0].outputSchema;
  b.versions[1].results = [{ name: "lookup" }];
  const r = plan(b);
  assert.deepEqual(r.matrix[0][1].findings, [
    {
      tool: "lookup",
      direction: "result",
      reason: "no_structured_content",
      sample: 0,
    },
  ]);
  assert.equal(r.matrix[1][0].checkedResults, 0);
  assert.deepEqual(r.route?.[1], { client: 1, server: 0 });
});

test("using an optional input in a new client can require server-first", () => {
  const b = pair();
  b.versions[1].tools[0].inputSchema.properties.limit = { type: "integer" };
  b.versions[1].calls[0].arguments.limit = 2;
  const result = plan(b);
  assert.deepEqual(result.route?.[1], { client: 0, server: 1 });
  assert.equal(result.matrix[1][0].findings[0].keyword, "additionalProperties");
});

test("a tool missing from the target remains a concrete blocker", () => {
  const b = pair();
  const next = b.versions[1];
  next.tools[0].name = "find";
  next.calls[0].name = "find";
  next.results[0].name = "find";
  assert.equal(plan(b).matrix[0][1].findings[0].reason, "missing_tool");
});

test("missing examples never silently pass", () => {
  const b = pair();
  b.versions[1].calls = [];
  let r = plan(b);
  assert.equal(r.route, null);
  assert.equal(r.outcome, "insufficient_samples");
  assert.equal(r.matrix[1][0].verdict, "unknown");
  b.versions[0].results = [];
  r = plan(b);
  assert.equal(r.matrix[1][0].findings.length, 2);
  b.versions[1].tools[0].outputSchema.properties.items.minItems = 2;
  b.versions[1].results[0].structuredContent.items.push("extra");
  assert.equal(plan(b).matrix[1][1].verdict, "unknown");
});

test("classify definite rejection even when evidence is incomplete", () => {
  const b = demo();
  b.versions[0].calls = [];
  assert.equal(plan(b).matrix[0][2].verdict, "blocked");
});
test("wrong baseline, duplicate IDs and unknown tool have sanitized errors", () => {
  const b = pair();
  b.versions[0].calls[0].arguments.q = 3;
  assert.throws(() => plan(b), /own input contract/);
  const c = pair();
  c.versions[1].results[0].structuredContent = { extra: "fixture" };
  assert.throws(() => plan(c), /own output contract/);
  const d = pair();
  d.versions[1].id = d.versions[0].id;
  assert.throws(() => plan(d), /duplicates/);
  const e = pair();
  e.versions[1].results[0].name = "other";
  assert.throws(() => plan(e), /undeclared/);
  const f = pair();
  f.versions[0].tools.push(f.versions[0].tools[0]);
  assert.throws(() => plan(f), /duplicates/);
});

test("distinguish omitted, explicit null, and the string null", () => {
  const b = pair();
  const tool = b.versions[0].tools[0];
  tool.inputSchema.required = [];
  tool.inputSchema.properties.q.type = ["null", "string"];
  b.versions[0].calls = [
    { name: "lookup" },
    { name: "lookup", arguments: { q: null } },
    { name: "lookup", arguments: { q: "null" } },
  ];
  const checks = plan(b).matrix[0][1];
  assert.equal(checks.checkedCalls, 3);
  assert.deepEqual(
    checks.findings.map((f) => f.sample),
    [0, 1],
  );
});
test("support both dialects, reject unresolved references and unknown dialects", () => {
  const b = pair();
  b.versions[0].tools[0].inputSchema.$schema =
    "http://json-schema.org/draft-07/schema#";
  b.versions[1].tools[0].inputSchema = {
    type: "object",
    $defs: { term: { type: "string" } },
    properties: { q: { $ref: "#/$defs/term" } },
    unevaluatedProperties: false,
  };
  assert.equal(plan(b).outcome, "observed_route");
  b.versions[1].tools[0].inputSchema.properties.q.$ref =
    "https://example.invalid/not-a-local-definition";
  assert.throws(() => plan(b), ManifestError);
  b.versions[0].tools[0].inputSchema.$schema = "unsupported";
  assert.throws(() => plan(b), /unsupported schema dialect/);
});
test("no actual payload, schema parameter, or free-text description in either report", () => {
  const b = demo();
  b.versions[0].tools[0].description = "private-note";
  b.versions[0].tools[0].inputSchema.properties["customer-secret"] = {
    type: "string",
  };
  b.versions[0].calls[0].arguments["customer-secret"] = "sensitive";
  const snapshot = JSON.stringify(b);
  const r = plan(b);
  assert.equal(snapshot, JSON.stringify(b));
  for (const txt of [JSON.stringify(r), markdown(r)])
    assert.doesNotMatch(
      txt,
      /private-note|customer-secret|sensitive|ceramics|pottery/,
    );
});

test("shortest route agrees with enumeration for every three-by-three verdict matrix", () => {
  const values: Verdict[] = ["pass", "blocked", "unknown"];
  for (let i = 0; i < 3 ** 9; i++) {
    const m = Array.from({ length: 3 }, (_, c) =>
      Array.from(
        { length: 3 },
        (_, s) => values[Math.floor(i / 3 ** (c * 3 + s)) % 3],
      ),
    );
    for (const optimistic of [true, false]) {
      function best(c: number, s: number): number {
        if (m[c][s] === "blocked" || (!optimistic && m[c][s] === "unknown"))
          return Infinity;
        if (c === 2 && s === 2) return 1;
        const options: number[] = [];
        for (let j = 0; j < 3; j++) {
          if (j > c) options.push(best(j, s));
          if (j > s) options.push(best(c, j));
        }
        return 1 + Math.min(...options);
      }
      const route = shortest(m, optimistic);
      assert.equal(route?.length ?? Infinity, best(0, 0));
      if (route) {
        assert.deepEqual(route[0], { client: 0, server: 0 });
        assert.deepEqual(route.at(-1), { client: 2, server: 2 });
        for (const [idx, { client: c, server: s }] of route.entries()) {
          assert.ok(
            m[c][s] === "pass" || (optimistic && m[c][s] === "unknown"),
          );
          if (idx) {
            const prev = route[idx - 1];
            assert.ok(
              (prev.client === c && prev.server < s) ||
                (prev.server === s && prev.client < c),
            );
          }
        }
      }
    }
  }
});

test("CLI reads stdin, distinguishes exit codes and hides invalid samples", () => {
  function run(input: string) {
    return spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./cli.ts", import.meta.url)), "-", "--json"],
      { encoding: "utf8", input },
    );
  }
  const data = demo();
  assert.equal(run(JSON.stringify(data)).status, 0);
  data.versions.pop();
  data.versions[1].results = [];
  const r = run(JSON.stringify(data));
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).route, null);
  for (const text of [
    "sensitive",
    "{}",
    '{"versions":[]}',
    JSON.stringify({ versions: [data.versions[0], {}] }),
  ]) {
    const res = run(text);
    assert.equal(res.status, 2);
    assert.equal(res.stdout, "");
    assert.doesNotMatch(res.stderr, /sensitive|ceramics|pottery|node_modules/);
  }
});

test("invalid catalogs and asynchronous validators fail closed", () => {
  const b = pair();
  b.versions[1].tools[0].inputSchema.$async = true;
  assert.throws(() => plan(b), /asynchronous/);
  const c = pair();
  c.versions[1].results = [{ name: "lookup", isError: true }];
  assert.throws(() => plan(c), /unknown field/);
  const d = pair();
  d.versions[1].calls[0].arguments = null;
  assert.throws(() => plan(d), /own input contract/);
  const e = pair();
  e.versions[1].tools[0].output_schema = {};
  assert.throws(() => plan(e), /unknown schema field/);
});
