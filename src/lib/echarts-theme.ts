import * as echarts from "echarts";

/** Apple 系统色分类色板 */
export const PALETTE = [
  "#007AFF",
  "#5AC8FA",
  "#34C759",
  "#FF9500",
  "#FF2D55",
  "#AF52DE",
  "#FFCC00",
  "#8E8E93",
];

export const RISE = "#E13C39"; // 涨/收入：红
export const FALL = "#18A058"; // 跌/负收益：绿

// 字体栈必须与 global.css 的 --font-sans 一致，否则图表里的数字会退回雅黑、
// 和页面上的数字不是同一套字形（2026-12-20 与全局字体栈同步）。
// 铁律：Segoe UI Variable 排在雅黑前面 —— 雅黑自带拉丁字形，排前面会吃掉所有数字。
// 注意："Segoe UI Variable Text/Display" 是 fvar 的命名实例、不是独立 family，
// 写进 font-family 匹配不到；只写真实家族名，光学尺寸由 auto 控制。
const FONT =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';

echarts.registerTheme("mirrorfin", {
  color: PALETTE,
  textStyle: { fontFamily: FONT },
  categoryAxis: {
    axisLine: { lineStyle: { color: "#E5E5EA" } },
    axisTick: { show: false },
    axisLabel: { color: "#6E6E73", fontSize: 12, fontFamily: FONT },
    splitLine: { show: false },
  },
  valueAxis: {
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: "#6E6E73", fontSize: 12, fontFamily: FONT },
    splitLine: { lineStyle: { color: "#E5E5EA", type: "dashed" } },
  },
  legend: {
    textStyle: { color: "#6E6E73", fontSize: 12, fontFamily: FONT },
    itemWidth: 12,
    itemHeight: 8,
    icon: "roundRect",
  },
  tooltip: {
    backgroundColor: "rgba(255, 255, 255, 0.92)",
    borderWidth: 0,
    textStyle: { color: "#1D1D1F", fontSize: 12, fontFamily: FONT },
    extraCssText:
      "backdrop-filter: saturate(190%) blur(32px); box-shadow: 0 0 0 0.5px rgba(0,0,0,0.06), 0 12px 40px -8px rgba(0,0,0,0.16), 0 2px 8px rgba(0,0,0,0.05); border-radius: 10px; padding: 10px 12px;",
  },
});
