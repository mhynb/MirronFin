import test from "node:test";
import assert from "node:assert/strict";
import { allocationTrend } from "../src/lib/analytics.ts";

const accounts = [
  { id: 1, name: "活钱", type: "wechat", opening_balance: 1000 },
  { id: 2, name: "公积金", type: "housing_fund", opening_balance: 0 },
];
const assets = [
  { id: 1, code: "TEST", name: "测试基金", type: "fund", category: "bond" },
];
const txns = [
  { id: 1, date: "2026-09-15", type: "income", amount: 5000, account_id: 1, to_account_id: null },
  { id: 2, date: "2026-10-15", type: "transfer", amount: 2000, account_id: 1, to_account_id: 2 },
  { id: 3, date: "2026-11-15", type: "expense", amount: 300, account_id: 1, to_account_id: null },
];
const trades = [
  { id: 1, date: "2026-09-20", asset_id: 1, type: "buy", shares: 1000, price: 1, amount: 1000, fee: 0, account_id: 1, pending: 0 },
];
const navs = new Map([
  [
    1,
    [
      { date: "2026-09-20", nav: 1 },
      { date: "2026-10-31", nav: 1.1 },
      { date: "2026-11-30", nav: 1.2 },
    ],
  ],
]);
const ends = ["2026-09-30", "2026-10-31", "2026-11-30"];

test("allocationTrend 不依赖输入顺序：流水/交易/净值倒序结果相同", () => {
  const asc = allocationTrend(ends, txns, trades, assets, navs, accounts);
  const desc = allocationTrend(
    ends,
    [...txns].reverse(),
    [...trades].reverse(),
    assets,
    new Map([[1, [...navs.get(1)].reverse()]]),
    accounts
  );
  assert.deepEqual(desc, asc);
});

test("历史月末累加更早的流水，不会退化成只剩期初余额", () => {
  const [sep, oct, nov] = allocationTrend(
    ends,
    txns,
    trades,
    assets,
    navs,
    accounts
  );
  assert.equal(sep.cash, 5000);
  assert.equal(oct.housing, 2000);
  assert.ok(oct.cash > 1000, "10 月末现金不能只剩期初余额");
  assert.ok(Math.abs(nov.cash - oct.cash + 300) < 1e-9);
});
