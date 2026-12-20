# MirrorFin 设计系统 · MASTER

> **本文件是视觉宪法**，依据《财务复盘软件-设计决策.md》§5.1「Apple 风极简」人工校准。
> 页面级覆盖规则放在 `design-system/mirrorfin/pages/[page].md`，存在则优先于本文件。
> ⚠️ 数据库工具自动生成的暗色 OLED 方案已被否决，勿回退。
> 📌 2026-12-19 重构：补齐字体光学尺寸、材质分层、弹簧动效、44px 点击目标。详见文末「§9 2026-12-19 修订」。

**Product:** MirrorFin 财务复盘（Windows 桌面 / Tauri）
**Style:** Apple Human Interface 极简 · 浅色优先 · 信息密度克制

---

## 1. 色彩

| 角色 | Hex | CSS 变量 | 说明 |
|---|---|---|---|
| 主文字 | `#1D1D1F` | `--text-primary` | Apple 标志性近黑 |
| 次文字 | `#6E6E73` | `--text-secondary` | 说明、辅助信息 |
| 三级文字 | `#AEAEB2` | `--text-tertiary` | 占位、弱化 |
| 页面背景 | `#F5F5F7` | `--bg-page` | Apple 灰 |
| 卡片/表面 | `#FFFFFF` | `--bg-surface` | 纯白卡片浮在灰底上 |
| 品牌主色 | `#007AFF` | `--accent` | Apple 蓝，用于主按钮、选中态、链接 |
| 涨/收入/正收益 | `#E13C39` | `--rise` | **中国股市约定：红涨** |
| 跌/负收益 | `#18A058` | `--fall` | **绿跌** |
| 边框/分隔线 | `#E5E5EA` | `--border` | 极浅，靠留白分组而非线条 |
| 危险操作 | `#FF3B30` | `--danger` | 删除等 |
| 导航侧栏底 | `rgba(250,250,252,0.72)` | `--bg-sidebar` / `--material-chrome` | 材质，见 §1.1 |

**铁律：涨红跌绿（中国约定），与美国相反。金额色彩语义：收入=红，负收益=绿，日常支出金额用主文字色（支出不是"跌"，不染色）。**

**铁律：状态色与涨跌色彻底分开。** `--status-good`（teal）/ `--status-warn`（琥珀）/ `--status-bad`（珊瑚）只表示"好/一般/差"，绝不表示涨跌；反之涨跌色也不表示状态。2026-12-19 修掉一处违规：`toast-success` 原用 `--fall`（跌绿）表示"保存成功"，已改 `--status-good`。

图表分类色板（Apple 系统色）：`#007AFF #5AC8FA #34C759 #FF9500 #FF2D55 #AF52DE #FFCC00 #8E8E93`

### 1.1 材质（Material）

层级靠**材质厚度**编码，不是靠边框或投影强度。

| 层级 | CSS 变量 | 用途 | 配方 |
|---|---|---|---|
| chrome（最薄） | `--material-chrome` | 侧栏 | `rgba(250,250,252,0.72)` + `--blur-chrome` |
| thick | `--material-thick` | 分段滑块、吸顶排序栏 | `rgba(255,255,255,0.86)` |
| pop（最厚） | `--material-pop` | modal / tooltip | `rgba(255,255,255,0.92)` + `--blur-pop` |
| 亮顶边 | `--material-highlight` | 所有材质上缘 | `rgba(255,255,255,0.6)`，模拟光打在材质上 |
| 暗缝 | `--material-seam` | 材质外缘 | `rgba(0,0,0,0.06)`，与亮顶边成对 |

**铁律：内容层内部不叠 blur。** 轻材质上不叠轻材质。白卡内部的内嵌块（`.txn-group-head`、`.retire-milestone-card`）必须用实色 `--bg-page`——半透明材质叠在白底上会发灰发脏。

---

## 2. 字体

```css
--font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text",
  "Segoe UI Variable", "Segoe UI",
  "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
--font-display: /* 同上，用于 ≥19px 的数字与标题；Display 效果靠 opsz 轴自动插值 */;
```

- 不加载任何网络字体，纯系统字体栈
- **铁律：`Segoe UI Variable` 必须排在 `Microsoft YaHei` 前面。** 雅黑自带拉丁字形，排前面会把所有数字/英文吃成雅黑的；Segoe UI Variable 没有 CJK，中文会逐字回退到雅黑——这才是想要的分工。（2026-12-19 修掉的正是这个：旧栈里雅黑在 Segoe 前面，`Segoe UI` 永远轮不到。）
- ⚠️ **禁止写 `Segoe UI Variable Text` / `... Display`**（2026-12-20 修正）：那是 `SegUIVar.ttf` 里 opsz 轴上的**命名实例**（nameID 273/274），不是独立 family。系统里只有一份字体、注册名仅 `Segoe UI Variable`；把实例名写进 `font-family` 匹配不到，会静默回退。Edge headless 实测确认 `document.fonts.check('60px "Segoe UI Variable"') === true`
- Win11 自带 `SegUIVar.ttf`：带 `wght 300–700` + `opsz 5–36` 两个轴。`font-optical-sizing: auto` 让字形随字号自动收紧——60px 时自动用 Display 光学实例，这是 Windows 上最接近 SF Pro Display 的东西。（opsz 只调笔画细节、不改 advance width，量宽度测不出差异是正常的）
- **`Segoe UI Variable` 有 `tnum` 特性，微软雅黑没有。** 换字体栈之后 `tabular-nums` 才第一次真正生效，金额列终于真对齐了
- 数字：`font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1;`
- **Hero 大数字：60px / 400 / letter-spacing -2px**（`.hero-value`）——超大数字用**细字重**（Apple 做法，粗黑大数字显愣）；**小数部分拆出降级**为 0.47em + 三级文字色（`.hero-dec`），视觉重量全给整数
- Hero 数字右侧可配 220×56 迷你走势曲线（`.hero-spark`）
- 卡片内统计数字：28px / 600（`.stat-value`）；指标带次级数字：19px / 500（`.hero-metric-value`，无竖分隔线、gap 32 纯留白分组）；其余页面指标：19px / 600（`.stat-mid` / `.pace-value` 体系）
- 页面标题：34px / 700 / letter-spacing -0.7px；卡片标题：13px / 600 次文字 + letter-spacing 0.2px；正文：15px / 400
- **字距随字号变**：大字号收负字距（-0.3 ~ -2px），小字号微加正字距（0.1 ~ 0.3px）。一个固定字距值一定在某个字号上是错的
- **每页只允许一个 hero 视觉焦点**，其余信息用更小的字级主动退让：
  - 首页 = 净资产 60px / 400（+ 迷你走势曲线 + 较上月环比）
  - 收支 = 日均支出 40px / 400（`.pace-cell.lead`，小数降级）
  - 持仓 = 选中标的当前市值 40px / 400（`.stat-hero`，持有收益 20px 伴随，其余指标收 hairline 下）
  - 复盘 = XIRR 年化 60px / 400（首页同款 hero 卡，市值/累计收益/回撤收指标带）
  - 退休 = 进度百分比 52px / 400（% 符号 `.hero-dec` 降级）
  - 录入 = 金额输入 52px / 400

### 字号阶梯 token（2026-12-20）

**全站只有 7 档，新增字号优先取 token，禁止随手写字面量。** 之前 11/12/13px 三档碎片化、body 提到 15px 又传不下去（80 处写死字号），根因就是没有语义档。

| Token | 值 | 语义 |
|---|---|---|
| `--fs-caption` | 12px | 三级辅助、时间戳、脚注、badge（原 11px 太小，已统一提到 12） |
| `--fs-footnote` | 13px | 次要说明、卡片副标题 |
| `--fs-body` | 15px | 正文（= body 基准） |
| `--fs-subhead` | 17px | 次级指标值 |
| `--fs-title` | 20px | 区块标题 |
| `--fs-large` | 34px | 页面 Large Title |
| `--fs-hero` | 60px | 每页唯一 hero 数字 |

每页 hero 体系内的响应式降档（48/40/28/24/19px）保留字面量，属独立显示子系统，不塞进 token。

## 3. 形状与空间

| Token | 值 | 用途 |
|---|---|---|
| `--radius-sm` | 10px | 输入框、小按钮、内嵌块 |
| `--radius-md` | 16px | 卡片 |
| `--radius-lg` | 22px | 弹层、大容器 |
| `--radius-pill` | 999px | 胶囊、进度条 |
| `--shadow-card` | `0 0 0 0.5px rgba(0,0,0,0.04), 0 1px 2px ..., 0 6px 20px -6px ...` | 卡片 |
| `--shadow-pop` | `0 0 0 0.5px rgba(0,0,0,0.06), 0 12px 40px -8px ..., 0 2px 8px ...` | 浮层 |
| 间距节奏 | 4 / 8 / 12 / 16 / 24 / 32 | 严格 4 的倍数 |

- **卡片不画 hairline 边框。** 层级靠「白表面浮在灰底上」+ 极柔投影；投影里那圈 `0.5px` 扩散环就是边框的替代品——不占布局宽度，也不会和相邻卡片叠成粗线
- 桌面窗口内容最大宽度 1080px，左右留白 ≥32px
- 分组靠留白（24-32px），不靠分割线；必须用线时用 `--border` 1px

## 4. 组件基调

- **按钮**：主按钮 = `--accent` 实底白字 + 顶部内高光；次按钮 = 白底 + 0.5px 环。高 40px（`.btn-lg` 48px）；`:active` scale(0.97)
- **输入框**：白底、1px `--border`、radius 10、高 40px；focus = 边框变 `--accent` + 4px `#007AFF29` 外环
- **卡片**：白底、radius 16、`--shadow-card`、padding 26px；非可点卡片无 hover 态
- **Hero 卡**（`.hero-card`）：padding 30px；hero 数字下方用 hairline 分隔 + 横向指标带（`.hero-metrics`，纯留白 gap 分组、无竖线）收编次级指标，禁止再摆一排平起平坐的统计卡。**指标带最多三格**，不属于同一口径的数字挪到 `.hero-foot` 单独一行
- **分段控件**：`rgba(0,0,0,0.055)` 凹槽轨道 + 白色材质滑块（内高光 + 微阴影）
- **导航**：左侧栏 232px，macOS 风；**分组小标题**（账本 / 复盘 / 操作）；选中项 = 立体 pill（材质底 + 内高光 + 极柔投影），不是平涂色块；**点击目标 44px**
- **图标**：内联 SVG，1.5px 描边、圆角线帽，Phosphor 风格；**禁止 emoji 当图标**
- **行内图标按钮**：视觉 28px，用 `::after { inset: -8px }` 透明外扩把可点区域补到 44px——**视觉尺寸和点击尺寸可以分开**，不必为了达标把按钮画胖

## 5. 动效

- 三个时长：`--dur-fast 150ms` / `--dur-base 240ms` / `--dur-slow 380ms`
- 两条曲线：`--spring` = `cubic-bezier(0.32, 0.72, 0, 1)`（临界阻尼，无 overshoot，新代码首选）；`--ease` 保留给存量 transition
- **按下即反馈，不等松手**：所有可点元素 `:active` scale(0.96–0.98)
- **只动画 `transform` 和 `opacity`**
- modal 进场 = `modalIn`（位移 + 0.97→1 缩放 + 淡入），比纯位移更接近"从触发处弹出"
- **modal 退场（2026-12-20）**：经 `ModalShell` 统一处理——点遮罩 / ESC 先切 `is-closing` 播 `modalOut`（150ms，比进场快），结束再真正卸载。4 个弹窗全部走这个壳。桌面端无拖拽手势，"可打断"指 ESC 随时可关 + 退场中闸门防重复触发，不是跟手拖动
- **列表 stagger（2026-12-20）**：流水行 / 持仓标的 / 账户行 / 分类胶囊挂载时 `rowIn`（8px 上移 + 240ms），nth-child 错峰 30ms 递增、**第 6 项起封顶 150ms**；纯 CSS、不引入 JS。`prefers-reduced-motion` 时连 `animation-delay` 一起清零
- 禁止弹性 overshoot、禁止 >400ms 动画

## 6. 图表（ECharts Apple 主题）

- 坐标轴线 `#E5E5EA`，刻度标签 `#6E6E73` 12px，网格只留横向虚线
- tooltip：白底、`--shadow-pop`、radius 10、无边框
- 折线 2px 宽、平滑、面积渐变透明度 0.12→0；对比基准线（沪深300）用 `#8E8E93` 细线
- 涨红跌绿同上；图例文字 12px 次文字色

## 7. 无障碍

- **点击目标**：桌面端视觉 40px（按钮）/ 28px（小控件），实际可点区域一律 ≥44px
- 键盘聚焦用 `:focus-visible` 画外环，鼠标点击不画粗环
- **四条 media query 必须存在**：
  - `prefers-reduced-motion` → 动画与 transition 降到 0.01ms
  - `prefers-reduced-transparency` → 材质退回实色
  - `prefers-contrast: more` → 投影层级换成明确边框
  - 触屏/无悬停（`hover: none`）→ 行内操作常驻显示，否则根本点不到
- 文字对比度 ≥4.5:1（`#6E6E73` 白底为 4.6:1，达标；更浅的 `#AEAEB2` 仅用于非关键信息）

## 8. 反模式（禁止）

- ❌ 暗色主题（宪法未定，二期再议）
- ❌ 高饱和渐变背景、毛玻璃滥用、重投影
- ❌ **材质进内容层**（白卡内嵌块用半透明材质 = 发灰）
- ❌ **雅黑排在 Segoe UI Variable 前面**（数字会被吃成雅黑的）
- ❌ **用涨跌色表示状态**（`toast-success` 用跌绿 = 语义污染）
- ❌ emoji 充当功能图标
- ❌ 信息密度堆叠——留白是 Apple 风的本体
- ❌ 美国式绿涨红跌

## 9. 交付前检查

- [ ] 金额数字 tabular-nums 且千分位
- [ ] 可点元素 cursor:pointer + hover 反馈 ≤250ms + `:active` 按压反馈
- [ ] 文字对比度 ≥4.5:1
- [ ] 点击目标 ≥44px（含透明外扩）
- [ ] 四条无障碍 media query 都在
- [ ] 新增材质只出现在 chrome / 浮层，没进内容层
- [ ] 窗口缩到 960×640 不横向滚动

## 10. 2026-12-19 修订记录

**问题诊断**（用户反馈"样式差点味道"）：

1. **字体栈在 Windows 上根本没生效**——`-apple-system` / `SF Pro` / `PingFang SC` 在 Windows 上全都不存在，所有数字和英文都掉到雅黑的拉丁字形；`Segoe UI` 排在雅黑后面永远轮不到。连带 `tabular-nums` 从未生效（雅黑无 `tnum`）。
2. **层级只有"白卡 / 灰底"两档**，全站唯一一处 `backdrop-filter` 在侧栏，没有材质厚度。
3. **交互没有手感**——只有 150ms 颜色过渡，无按压反馈、无弹簧曲线。

**改动**：`global.css` token 层重写（字体栈、材质、圆角 10/16/22、去 hairline、弹簧曲线、时长、无障碍）；侧栏加导航分组 + 立体 pill；首页 hero 指标带 4 格收 3 格，「本月投资已实现」移到 `.hero-foot`。

**兼容性**：旧 CSS 变量名**全部保留**（只改值 + 新增），任何页面/组件里的 `var(--xxx)` 都不会失效；旧动画关键帧名（`fadeIn` / `slideUp`）保留。

**新增 CSS 变量白名单**（除原有那批外）：`--font-sans` `--font-display` `--material-chrome` `--material-thick` `--material-pop` `--material-highlight` `--material-seam` `--blur-chrome` `--blur-pop` `--radius-pill` `--spring` `--dur-fast` `--dur-base` `--dur-slow` `--tap-min`

## 11. 2026-12-20 修订记录（细节补齐）

**背景**：上一轮自评"可能只改了表面"，逐条对文件核查后确认三类问题——

1. **字体名写错（真 bug）**：`--font-sans/display` 里写的 `Segoe UI Variable Text/Display` 是 opsz 轴上的命名实例、不是 family。查注册表 + 解析 `SegUIVar.ttf` name 表（nameID 272–274）+ Edge headless `document.fonts.check` 三重确认：系统只有 `Segoe UI Variable` 一个家族名。已删假名，光学尺寸交给 `font-optical-sizing: auto`。`echarts-theme.ts` 同步。
2. **三条空头支票**：提案写了「列表 stagger 淡入」「modal/sheet 可打断」「流水行 hover 更轻」，但 CSS 里一行都没有。本轮全部补上。
3. **正文 15px 白改**：body 提到 15px，但全站 80 处写死字号（13×40 / 12×32 / 11×8），1px 根本传不到屏幕。已建 7 档 `--fs-*` token，全部字面量收敛到 token；11px 统一提到 12px（真实可读性提升），其余映射保持数值不变。

**新增**：`ModalShell.tsx`（4 个弹窗统一退场 + ESC 关闭 + 退场中闸门）、`rowIn`/`modalOut` 关键帧、`--fs-caption/footnote/body/subhead/title/large/hero` 七个字号 token。

**验证**：tsc 零错误、npm test 全绿、`cargo build --release --features tauri/custom-protocol` 成功；产物抽查假字体名归零、真字体名在、新动画/token 全进包。

**新增 CSS 变量白名单**：`--fs-caption` `--fs-footnote` `--fs-body` `--fs-subhead` `--fs-title` `--fs-large` `--fs-hero`

