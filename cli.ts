import { createReadStream } from "node:fs";
import { ManifestError, markdown, plan } from "./rollout.ts";

const usage = "Usage: node cli.ts <manifest.json | -> [--json]";
async function read(name: string) {
  const input = name === "-" ? process.stdin : createReadStream(name);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of input) {
    size += part.length;
    if (size > 4 * 1024 * 1024) throw new ManifestError("Input exceeds 4 MiB");
    chunks.push(part);
  }
  const json = new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.concat(chunks),
  );
  return JSON.parse(json);
}
async function run() {
  const [file, flag, ...extra] = process.argv.slice(2);
  if (file === "--help") {
    console.log(usage);
    return 0;
  }
  if (!file || extra.length || (flag !== undefined && flag !== "--json")) {
    console.error(usage);
    return 2;
  }
  try {
    const report = plan(await read(file));
    console.log(flag ? JSON.stringify(report) : markdown(report));
    return report.route ? 0 : 1;
  } catch (error) {
    console.error(
      "mcp-rollout: " +
        (error instanceof ManifestError
          ? error.message
          : "Cannot read or validate the manifest. Expected UTF-8 JSON and supported schemas."),
    );
    return 2;
  }
}
process.exitCode = await run();
