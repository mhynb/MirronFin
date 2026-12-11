import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("本地 MCP 暴露只读财务工具并可返回真实快照", async (t) => {
  const loader = pathToFileURL(
    path.join(root, "node_modules", "tsx", "dist", "loader.mjs")
  ).href;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--disable-warning=ExperimentalWarning",
      "--import",
      loader,
      path.join(root, "mcp", "server.ts"),
    ],
    cwd: os.tmpdir(),
    stderr: "pipe",
  });
  const client = new Client({ name: "mirrorfin-test", version: "1.0.0" });
  t.after(async () => {
    await client.close();
  });
  await client.connect(transport);

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "get_benchmark",
    "get_cashflow",
    "get_financial_snapshot",
    "get_holdings",
    "get_legacy_ai_memory",
    "get_transactions",
  ]);
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true);
  }

  const snapshot = await client.callTool({
    name: "get_financial_snapshot",
    arguments: {},
  });
  assert.equal(snapshot.isError, undefined);
  const text = snapshot.content?.[0]?.text;
  assert.equal(typeof text, "string");
  const parsed = JSON.parse(text);
  assert.equal(typeof parsed.资产.家庭净资产, "number");
  assert.equal(typeof parsed.资产.退休测算资产, "number");
  assert.ok(parsed.口径.在途申购.includes("按成本"));

  const holdings = await client.callTool({
    name: "get_holdings",
    arguments: { includeTrades: false },
  });
  assert.equal(holdings.isError, undefined);
  assert.ok(Array.isArray(JSON.parse(holdings.content[0].text).持仓));
});
