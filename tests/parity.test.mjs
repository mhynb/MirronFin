import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  accountTotals,
  buildPortfolioValuation,
} from "../src/lib/financeSemantics.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dbPath =
  process.env.MIRRORFIN_DB ??
  path.join(
    process.env.USERPROFILE ?? os.homedir(),
    "MirrorFin",
    "mirrorfin.db"
  );

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function expectedFromDb() {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA query_only = ON");
  db.exec("BEGIN");
  try {
    const accounts = db
      .prepare(
        `SELECT a.id, a.name, a.type, a.opening_balance,
                ROUND(a.opening_balance + COALESCE(s1.v, 0) + COALESCE(s2.v, 0) + COALESCE(s3.v, 0), 2) AS balance
         FROM accounts a
         LEFT JOIN (SELECT account_id, SUM(CASE type WHEN 'income' THEN amount ELSE -amount END) AS v FROM transactions GROUP BY account_id) s1 ON s1.account_id = a.id
         LEFT JOIN (SELECT to_account_id, ROUND(SUM(amount), 2) AS v FROM transactions WHERE type = 'transfer' GROUP BY to_account_id) s2 ON s2.to_account_id = a.id
         LEFT JOIN (SELECT account_id, SUM(CASE type WHEN 'buy' THEN -amount WHEN 'sell' THEN amount ELSE 0 END) AS v FROM investment_transactions WHERE account_id IS NOT NULL GROUP BY account_id) s3 ON s3.account_id = a.id`
      )
      .all();
    const assets = db
      .prepare("SELECT id, code, name, type, category, last_used FROM assets")
      .all();
    const trades = db
      .prepare("SELECT * FROM investment_transactions ORDER BY date, id")
      .all();
    const navRows = db
      .prepare("SELECT asset_id, date, nav FROM nav_snapshots ORDER BY asset_id, date")
      .all();
    const navs = new Map();
    for (const r of navRows) {
      const list = navs.get(r.asset_id) ?? [];
      list.push({ date: r.date, nav: r.nav });
      navs.set(r.asset_id, list);
    }
    const asOf = todayStr();
    const valuation = buildPortfolioValuation(assets, trades, navs, asOf);
    const totals = accountTotals(accounts);
    return {
      家庭净资产: Math.round(
        (totals.cash + totals.housing + valuation.endValue + Number.EPSILON) * 100
      ) / 100,
      退休测算资产: Math.round((totals.cash + valuation.endValue + Number.EPSILON) * 100) / 100,
      已确认投资市值: valuation.confirmedValue,
      在途申购: valuation.pendingValue,
      组合XIRR: valuation.portfolioXirr,
    };
  } finally {
    db.exec("COMMIT");
    db.close();
  }
}

test("MCP 输出与 App 共享财务口径一致", async (t) => {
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
  const client = new Client({ name: "mirrorfin-parity", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(transport);
  const result = await client.callTool({
    name: "get_financial_snapshot",
    arguments: {},
  });
  assert.equal(result.isError, undefined);
  const snapshot = JSON.parse(result.content[0].text);
  const expected = expectedFromDb();

  assert.equal(snapshot.资产.家庭净资产, expected.家庭净资产);
  assert.equal(snapshot.资产.退休测算资产, expected.退休测算资产);
  assert.equal(snapshot.资产.已确认投资市值, expected.已确认投资市值);
  assert.equal(snapshot.资产.在途申购, expected.在途申购);
  assert.equal(snapshot.资产.组合XIRR, expected.组合XIRR);
});
