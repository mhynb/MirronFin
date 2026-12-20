import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregatePnl,
  allNavsSettled,
  buildAssetValueSeries,
  dailyPnlSeries,
  latestSettledDate,
  mergeNavPoints,
  mergeSeries,
  navCoverageByDate,
  parseLatestNavFromHtml,
  pnlPendingHint,
} from "../src/lib/analytics.ts";

const navs = [
  { date: "2026-12-01", nav: 1 },
  { date: "2026-12-02", nav: 1.02 },
  { date: "2026-12-03", nav: 1.01 },
  { date: "2026-12-04", nav: 1.05 },
];

const buy = {
  id: 1,
  date: "2026-12-01",
  asset_id: 1,
  type: "buy",
  shares: 1000,
  price: 1,
  amount: 1000,
  fee: 0,
  account_id: 1,
  pending: 0,
};

const seriesOf = (trades) => mergeSeries([buildAssetValueSeries(trades, navs)]);
const byDate = (points) => Object.fromEntries(points.map((p) => [p.date, p.value]));

test("建仓日不算收益，净值涨跌才是每日盈亏", () => {
  const pnl = byDate(dailyPnlSeries(seriesOf([buy]), [buy]));
  assert.equal(pnl["2026-12-01"], 0);
  assert.equal(pnl["2026-12-02"], 20);
  assert.equal(pnl["2026-12-03"], -10);
  assert.equal(pnl["2026-12-04"], 40);
});

test("追加申购当天只体现净值变动，不把本金算成赚的钱", () => {
  const trades = [
    buy,
    { ...buy, id: 2, date: "2026-12-03", shares: 1000, price: 1.01, amount: 1010 },
  ];
  const pnl = byDate(dailyPnlSeries(seriesOf(trades), trades));
  assert.equal(pnl["2026-12-03"], -10);
  assert.equal(pnl["2026-12-04"], 80);
});

test("pending 申购份额未确认，不制造等额假亏损", () => {
  const trades = [
    buy,
    {
      ...buy,
      id: 3,
      date: "2026-12-03",
      shares: 0,
      price: 0,
      amount: 500,
      pending: 1,
    },
  ];
  const pnl = byDate(dailyPnlSeries(seriesOf(trades), trades));
  assert.equal(pnl["2026-12-03"], -10);
  assert.equal(pnl["2026-12-04"], 40);
});

test("赎回当天不把收回的钱算成收益", () => {
  const trades = [
    buy,
    {
      ...buy,
      id: 4,
      date: "2026-12-03",
      type: "sell",
      shares: 500,
      price: 1.01,
      amount: 505,
    },
  ];
  const pnl = byDate(dailyPnlSeries(seriesOf(trades), trades));
  assert.equal(pnl["2026-12-03"], -10);
  assert.equal(pnl["2026-12-04"], 20);
});

test("四种粒度加总一致，且周月年带出本期投入", () => {
  const daily = dailyPnlSeries(seriesOf([buy]), [buy]).filter(
    (p) => p.date <= "2026-12-04"
  );
  for (const g of ["day", "week", "month", "year"]) {
    const buckets = aggregatePnl(daily, [buy], g);
    const sum = Math.round(buckets.reduce((s, b) => s + b.value, 0) * 100) / 100;
    const flow = Math.round(buckets.reduce((s, b) => s + b.flow, 0) * 100) / 100;
    assert.equal(sum, 50, `${g} 盈亏加总应等于 50`);
    assert.equal(flow, 1000, `${g} 投入加总应等于 1000`);
  }
  assert.equal(aggregatePnl(daily, [buy], "month").length, 1);
});

test("休市日不会凭空生成空周期", () => {
  const daily = dailyPnlSeries(seriesOf([buy]), [buy]).filter(
    (p) => p.date <= "2026-12-04"
  );
  const days = aggregatePnl(daily, [buy], "day");
  assert.equal(days.length, 4);
  assert.ok(days.every((b) => b.key <= "2026-12-04"));
});

test("覆盖度按市值算，倒序净值不影响结果，未结算日会被跳过", () => {
  const assets = [{ id: 1 }, { id: 2 }];
  const trades = [
    { ...buy, id: 1, asset_id: 1, shares: 1000, amount: 1000 },
    { ...buy, id: 2, asset_id: 2, shares: 100, amount: 100 },
  ];
  const navs = new Map([
    [
      1,
      [
        { date: "2026-12-01", nav: 1 },
        { date: "2026-12-02", nav: 1.02 },
        { date: "2026-12-03", nav: 1.01 },
      ],
    ],
    [
      2,
      [
        { date: "2026-12-01", nav: 1 },
        { date: "2026-12-02", nav: 1.02 },
      ],
    ],
  ]);
  const dates = ["2026-12-01", "2026-12-02", "2026-12-03"];
  const asc = navCoverageByDate(assets, trades, navs, dates);
  const desc = navCoverageByDate(
    assets,
    trades,
    new Map([...navs].map(([id, list]) => [id, [...list].reverse()])),
    dates
  );
  assert.deepEqual(desc, asc);
  assert.equal(asc[1].ratio, 1);
  assert.ok(asc[2].ratio < 0.99, "12-03 少了第二只标的，不该算已结算");
  assert.equal(latestSettledDate(asc), "2026-12-02");
});

test("很多只小额 QDII 没更新，不该被当成数据没齐", () => {
  const assets = Array.from({ length: 9 }, (_, i) => ({ id: i + 1 }));
  const trades = assets.map((a) => ({
    ...buy,
    id: a.id,
    asset_id: a.id,
    shares: a.id === 1 ? 1000 : 1,
    amount: a.id === 1 ? 1000 : 1,
  }));
  const navs = new Map(
    assets.map((a) => [a.id, [{ date: "2026-12-03", nav: 1 }]])
  );
  // 只留大额那只的净值：只数 1/9，但市值覆盖 1000/1008 ≈ 99.2%
  navs.forEach((_, id) => {
    if (id !== 1) navs.set(id, [{ date: "2026-12-02", nav: 1 }]);
  });
  const coverage = navCoverageByDate(
    assets,
    trades,
    navs,
    ["2026-12-02", "2026-12-03"]
  );
  assert.ok(coverage[1].ratio > 0.99);
  assert.equal(latestSettledDate(coverage), "2026-12-03");
});

test("补充净值源覆盖同日旧值、按日期去重升序", () => {
  const base = [
    { date: "2026-12-03", nav: 1.3858 },
    { date: "2026-12-04", nav: 1.3523 },
    { date: "2026-12-02", nav: 1.3747 },
  ];
  const extra = [
    { date: "2026-12-07", nav: 1.332 },
    { date: "2026-12-04", nav: 1.3523 },
  ];
  assert.deepEqual(mergeNavPoints(base, extra), [
    { date: "2026-12-02", nav: 1.3747 },
    { date: "2026-12-03", nav: 1.3858 },
    { date: "2026-12-04", nav: 1.3523 },
    { date: "2026-12-07", nav: 1.332 },
  ]);
});

test("补充源修正同日错值，并过滤无效数据", () => {
  const base = [{ date: "2026-12-04", nav: 1.0 }];
  const extra = [
    { date: "2026-12-04", nav: 1.3523 },
    { date: "2026-12-07", nav: NaN },
    { date: "", nav: 1.2 },
  ];
  assert.deepEqual(mergeNavPoints(base, extra), [
    { date: "2026-12-04", nav: 1.3523 },
  ]);
});

test("合并后只保留近 400 条", () => {
  const base = Array.from({ length: 420 }, (_, i) => ({
    date: new Date(Date.UTC(2025, 0, 1) + i * 86400000)
      .toISOString()
      .slice(0, 10),
    nav: i,
  }));
  const out = mergeNavPoints(base, [{ date: "2026-12-07", nav: 1.332 }]);
  assert.equal(out.length, 400);
  assert.equal(out[out.length - 1].date, "2026-12-07");
});

test("基金主页兜底能解析最新净值，跨年按去年推", () => {
  const html = "<div>单位净值 (12-07)：1.3320 ( -1.50% )</div>";
  assert.deepEqual(
    parseLatestNavFromHtml(html, new Date("2026-12-08T12:00:00Z")),
    { date: "2026-12-07", nav: 1.332 }
  );
  const newYear = "<div>单位净值 (12-31)：2.1234</div>";
  assert.equal(
    parseLatestNavFromHtml(newYear, new Date("2026-01-05T12:00:00Z"))?.date,
    "2025-12-31"
  );
  assert.equal(parseLatestNavFromHtml("<div>没有净值</div>"), null);
});

test("半齐状态不算结算完成，允许后续重试", () => {
  const expected = "2026-12-10";
  assert.equal(
    allNavsSettled(Array(8).fill(expected).concat(Array(16).fill("2026-12-09")), expected),
    false,
    "16 只 QDII 还停在昨天，不能写 last_expected 把当天锁死"
  );
  assert.equal(allNavsSettled(Array(24).fill(expected), expected), true);
  assert.equal(allNavsSettled([], expected), false);
  assert.equal(allNavsSettled([expected, null], expected), false);
});

test("周末不再挂「待结算」提示，工作日保留进度", () => {
  const settled = "2026-12-10";
  const latest = "2026-12-11";
  assert.equal(
    pnlPendingHint(settled, latest, 0.8256, new Date("2026-12-12T12:00:00Z")),
    " · 周末休市，下一批净值待公布"
  );
  assert.equal(
    pnlPendingHint(settled, latest, 0.8256, new Date("2026-12-13T12:00:00Z")),
    " · 周末休市，下一批净值待公布"
  );
  assert.equal(
    pnlPendingHint(settled, latest, 0.8256, new Date("2026-12-11T12:00:00Z")),
    " · 12-11 待结算（83%）"
  );
  assert.equal(
    pnlPendingHint(settled, settled, 1, new Date("2026-12-12T12:00:00Z")),
    ""
  );
});
