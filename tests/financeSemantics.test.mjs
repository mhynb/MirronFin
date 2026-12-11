import test from "node:test";
import assert from "node:assert/strict";
import {
  accountTotals,
  buildPortfolioValuation,
  latestNavOnOrBefore,
  recentActiveMonthSums,
} from "../src/lib/financeSemantics.ts";

const asOf = "2026-11-11";

test("最近 12 个有流水完整月份排除当前月，包含转账-only 月份", () => {
  const txns = [
    { date: "2026-11-03", type: "expense", amount: 9999 },
    { date: "2026-10-02", type: "income", amount: 10000 },
    { date: "2026-10-08", type: "expense", amount: 3000 },
    { date: "2026-09-20", type: "transfer", amount: 500 },
    { date: "2026-08-01", type: "expense", amount: 2000 },
  ];
  const rows = recentActiveMonthSums(txns, 12, new Date("2026-11-11T12:00:00"));
  assert.deepEqual(rows, [
    { month: "2026-08", income: 0, expense: 2000 },
    { month: "2026-09", income: 0, expense: 0 },
    { month: "2026-10", income: 10000, expense: 3000 },
  ]);
});

test("估值只用估值日当天或之前的最新净值", () => {
  assert.deepEqual(
    latestNavOnOrBefore(
      [
        { date: "2026-11-08", nav: 1.25 },
        { date: "2026-11-12", nav: 99 },
      ],
      asOf
    ),
    { date: "2026-11-08", nav: 1.25 }
  );
  assert.equal(latestNavOnOrBefore([{ date: "2026-11-12", nav: 99 }], asOf), null);
});

test("pending 按成本计入期末价值且不制造假亏损", () => {
  const asset = {
    id: 1,
    code: "F001",
    name: "测试基金",
    type: "fund",
    category: "bond",
    last_used: 0,
  };
  const trades = [
    {
      id: 1,
      asset_id: 1,
      date: "2026-11-01",
      type: "buy",
      amount: 1000,
      shares: 100,
      price: 10,
      account_id: 1,
    },
    {
      id: 2,
      asset_id: 1,
      date: "2026-11-02",
      type: "buy",
      amount: 500,
      shares: 0,
      price: 0,
      account_id: 1,
      pending: 1,
    },
  ];
  const v = buildPortfolioValuation(
    [asset],
    trades,
    new Map([[1, [{ date: "2026-11-08", nav: 10 }]]]),
    asOf
  );
  assert.equal(v.confirmedValue, 1000);
  assert.equal(v.pendingValue, 500);
  assert.equal(v.endValue, 1500);
  assert.equal(v.netInvested, 1500);
  assert.equal(v.totalPnl, 0);
  assert.equal(v.unvalued.length, 0);
  assert.notEqual(v.portfolioXirr, null);
});

test("没有净值的持仓标记为无法估值，不用买入价或 0 元伪装", () => {
  const asset = {
    id: 2,
    code: "S001",
    name: "无行情股票",
    type: "stock",
    category: "stock",
    last_used: 0,
  };
  const trades = [
    {
      id: 1,
      asset_id: 2,
      date: "2026-11-01",
      type: "buy",
      amount: 1000,
      shares: 10,
      price: 100,
      account_id: 1,
    },
  ];
  const v = buildPortfolioValuation([asset], trades, new Map(), asOf);
  assert.equal(v.holdings[0].marketValue, null);
  assert.equal(v.confirmedValue, 0);
  assert.equal(v.unvalued.length, 1);
  assert.equal(v.portfolioXirr, null);
});

test("净资产包含公积金，退休资产可单独排除", () => {
  const totals = accountTotals([
    { id: 1, name: "微信", type: "wechat", opening_balance: 0, balance: 2000 },
    {
      id: 2,
      name: "公积金",
      type: "housing_fund",
      opening_balance: 0,
      balance: 8000,
    },
  ]);
  assert.deepEqual(totals, { cash: 2000, housing: 8000 });
});
