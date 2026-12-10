# YAP 前端设计规范

YAP 前端采用纸墨账簿与油墨色带打票机视觉体系。界面模拟桌面记账环境，由沉静的台面底板、棉纸账簿页、热敏复写凭条和工业打票机机身组成。全站所有页面共用同一套油墨色板、排版刻度与印刷线条，保证高密度财务数据的扫描效率。

本规范是项目长期遵循的前端视觉与交互标准。新增页面、弹窗、图表或控件时，一律按本文档的材质、色彩、字体、布局与动效规则实现。

## 材质层级与空间世界

界面只允许出现四层物理材质，不用玻璃拟态、渐变文字、发光阴影或通用圆角白色卡片。

| 层级 | 材质定义 | 适用范围 | 区分方式 |
| --- | --- | --- | --- |
| L0 台面（Desk） | 低饱和暖石台面，深色下为暖炭黑 | 顶栏底色、分栏间隙、Dashboard 外部底衬 | 最低亮度底板，承载上方纸张投影 |
| L1 棉纸（Paper） | 暖米棉纸，配 24px 水平淡格线、左侧 14px 装订折痕与朱砂红边线 | 日记账本列、Dashboard 主报表、分类账目录、单账户对账单 | 浅色比台面抬高约 6% 亮度，深色抬高一级暖灰 |
| L2 凭条（Slip） | 更清亮的凭条白纸，顶边 2px 碳黑印线，底部按需配 6px 锯齿边 | 已贴入的交易凭条、POS 打票纸、FX 汇率长带、弹窗卡片 | 浅色靠 1px 纸边与轻阴影浮于棉纸之上，深色靠亮度步进区分 |
| L3 机身（Bezel） | 哑光炭黑金属机身、内凹出纸槽与绿色电源指示灯 | 右侧交易编辑打票机机头 `NO.80 PRESS` | 全站唯一工业机具锚点，不复用到其他容器 |

## 色彩 Token 与 Tailwind v4 约定

所有语义色取自真实会计印泥与纸墨，全站禁止紫色、薰衣草色和青蓝霓虹渐变。CSS 变量定义在 `src/app.css`，并在 `@theme` 中映射为静态 Tailwind 工具类。源码中只能写静态类名，禁止字符串拼接动态类名。

### 浅色（棉纸）与深色（暗房碳纸）Token 表

| CSS 变量 | Tailwind `@theme` Token | Light（棉纸） | Dark（暗房碳纸） | 职责 |
| --- | --- | --- | --- | --- |
| `--bg-desk` / `--bg-canvas` | `--color-desk`, `--color-canvas` | `#e2dcd0` | `#11100f` | 台面底板、顶栏、页面外衬 |
| `--bg-paper` / `--bg-surface` | `--color-paper`, `--color-surface` | `#f6f2e7` | `#181715` | 棉纸账簿、报表底面、表格页 |
| `--bg-slip` | `--color-slip` | `#fcfaf3` | `#211f1c` | 交易凭条、POS 纸、FX 汇率带、弹窗 |
| `--bg-surface-subtle` | `--color-surface-subtle` | `#ede8dc` | `#1e1c19` | 微凹输入框、标签底、次级按钮底 |
| `--bg-surface-hover` | `--color-surface-hover` | `#e6e0d2` | `#272420` | 指针悬停底色 |
| `--bg-surface-selected` | `--color-surface-selected` | `#e6eff9` | `#192432` | 选中行与聚焦高亮底色 |
| `--bg-bezel` | `--color-bezel` | `#1d1c1a` | `#0b0a09` | 打票机金属机头 |
| `--border-bezel` | `--color-bezel-edge` | `#35322e` | `#2c2925` | 打票机描边与出纸槽线 |
| `--border-default` | `--color-border` | `#d5cdbd` | `#302c27` | 纸边、虚线分隔线、表头底线 |
| `--border-strong` | `--color-border-strong` | `#b8ae9b` | `#474139` | 聚焦描边、双下划线、弹窗外框 |
| `--paper-ruled` | 纯 CSS 变量 | `rgba(38, 32, 24, 0.08)` | `rgba(238, 232, 220, 0.06)` | 账本 24px 横格线 |
| `--paper-margin` | 纯 CSS 变量 | `rgba(182, 48, 36, 0.25)` | `rgba(232, 104, 92, 0.26)` | 账本左侧装订红边线 |
| `--text-primary` | `--color-ink` | `#1c1916` | `#efe9dc` | 主碳墨黑，不用纯 `#000` 或纯 `#fff` |
| `--text-secondary` | `--color-ink-secondary` | `#514a41` | `#b8b0a1` | 次级石墨字（交易对手、辅助路径） |
| `--text-muted` | `--color-ink-muted` | `#665e52` | `#948b7e` | 铅笔灰（币种、刻度、提示文本，保证棉纸与凭条 >= 4.5:1 对比度） |
| `--accent-primary` | `--color-accent` | `#1d4e85` | `#6aa8eb` | 复写蓝（链接、焦点态、待贴槽位） |
| `--accent-soft` | `--color-accent-soft` | `#e6eff9` | `rgba(106, 168, 235, 0.14)` | 复写蓝浅底 |
| `--semantic-positive` | `--color-positive` | `#186246` | `#4ec493` | 账簿松绿（收入、正向、配平、EOD PASS） |
| `--semantic-positive-soft` | `--color-positive-soft` | `#e6f2ec` | `rgba(78, 196, 147, 0.13)` | 松绿印章底 |
| `--semantic-negative` | `--color-negative` | `#b63024` | `#eb6d60` | 朱砂红（负向、负债、EOD MISMATCH、报错） |
| `--semantic-negative-soft` | `--color-negative-soft` | `#fae8e5` | `rgba(235, 109, 96, 0.14)` | 朱砂印章底 |
| `--semantic-warning` | `--color-warning` | `#9e5614` | `#e2a050` | 赭石印色（Pending、逾期汇率、公式预览） |
| `--semantic-warning-soft` | `--color-warning-soft` | `#f9efe0` | `rgba(226, 160, 80, 0.13)` | 赭石浅底 |
| `--semantic-exchange` | `--color-exchange` | `#1d4e85` | `#6aa8eb` | 复写蓝（FX 兑换、自动 Trading、退款链接） |
| `--semantic-exchange-soft` | `--color-exchange-soft` | `#e6eff9` | `rgba(106, 168, 235, 0.13)` | 复写副本区块底 |
| `--ink-bleed` | 纯 CSS 变量 | `0 0 0.55px rgba(28, 25, 22, 0.34)` | `0 0 0.45px rgba(239, 233, 220, 0.16)` | 模拟油墨渗入纸纤维的微光晕 |

### 账户根类别墨点规范

账户根类别一律用 `5px × 5px`、`rounded-[1px]` 的方形墨点标识，不用超过 `1px` 宽的竖向彩条做装饰边框。

- `expenses`：`bg-warning`（赭石）
- `assets`：`bg-accent`（复写蓝）
- `liabilities`：`bg-negative`（朱砂红）
- `income`：`bg-positive`（松绿）
- `equity`：`bg-ink-muted`（石墨灰）

## 字体与排版体系

全站采用油墨色带打字机字体组合：`Special Elite` 负责带油墨印迹的标题、日期与核心金额，`Courier Prime` 负责严格对齐的等宽正文、路径与数字列，中文回退到系统仿宋与宋体。

### 离线字体资源与字体栈

桌面端必须离线可用，拉丁字体作为本地 `.woff2` 存放在 `public/fonts/`，在 `src/app.css` 中以 `@font-face` 与 `font-display: swap` 声明，不依赖外网字体 CDN：

- `/fonts/special-elite-latin-400.woff2`（Apache-2.0，约 25 KB）
- `/fonts/courier-prime-latin-400.woff2`（SIL OFL 1.1，约 22 KB）
- `/fonts/courier-prime-latin-700.woff2`（SIL OFL 1.1，约 23 KB）

字体栈顺序固定为拉丁在前、中文衬线在后，让英数走油墨打字机、汉字自然落入仿宋：

- `--font-ink-display`: `'Special Elite', 'STFangsong', 'FangSong', 'FangSong_GB2312', 'Noto Serif SC', 'Songti SC', serif`
- `--font-ink-mono`: `'Courier Prime', 'STFangsong', 'FangSong', 'FangSong_GB2312', 'Noto Serif SC', 'Songti SC', serif`
- `--font-ink-sans`（仅作极小辅助控件或长诊断文本兜底）: `-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif`

macOS 原生自带 `STFangsong`，Windows 原生自带 `FangSong` 与 `FangSong_GB2312`，Linux 按系统 `Noto Serif SC` 或 `serif` 回退。

### 排版等级表

| 等级 | 适用场景 | 字体栈 | 字号 | 字重 | 行高 | 字距 | 允许 `--ink-bleed` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T1 结总大数字 | Dashboard 净资产主金额 | `--font-ink-display` | `30px`（小数 `19px`） | `400` | `1.05` | `0.01em`（仅数字） | 允许 |
| T2 页眉日期与页题 | 日活页日期、单账户页 `h1` | `--font-ink-display` | `18px~19px` | `400` | `1.15` | `0.01em` | 允许 |
| T3 凭条标题 | 凭条摘要、POS 抬头备注 | `--font-ink-display` | `13.5px~14.5px` | 中文 `600`，拉丁 `400` | `1.35` | `0` | 允许 |
| T4 分录金额 | 凭条金额、POS 金额框、汇率值 | `--font-ink-display` | `13px~16px` | `400` | `1.1` | `0` | 仅展示态允许 |
| T5 账簿正文 | 账户路径、表格行、输入框、页签 | `--font-ink-mono` | `12px~12.5px` | `400` 或激活 `700` | `1.45`（中文 `1.55`） | `0` | 禁止 |
| T6 附注元信息 | `@payee`、`#tag`、分录备注、公式预览 | `--font-ink-mono` | `10.5px~11px` | `400` | `1.4` | `0` | 禁止 |
| T7 印章与坐标刻度 | `FX`/`NEW`/`EOD PASS`、坐标轴、`№ 0134` | `--font-ink-mono` | `9.5px~10px` | 印章 `700`，刻度 `400` | `1.2` | 纯拉丁大写 `0.06em` | 禁止 |

### 排版约束

- `Special Elite` 的最小字号为 `12px`。所有 `9.5px~11px` 的印章、角标和图表坐标轴一律用 `Courier Prime`，避免小字号出现油墨糊边。
- 中文文本禁止负 `letter-spacing`。数字列统一带 `.num`（`font-variant-numeric: tabular-nums`），数值右对齐、文本标签左对齐。
- 禁止在等宽列中用 `Cutive Mono`，它在 Chromium 下遇到中文与 `·`/`✓` 时容易触发回退斜体。

## 几何细节、印刷构件与动效原则

### 圆角阶梯

全站只允许四档圆角，不混用 `rounded-lg` 或胶囊卡片：

- `0px`：绘图仪柱体、刻度格、会计双下划线
- `1.5px`：印章、筛选标签、表单微型输入框、日期按钮
- `3px`：凭条卡片、账本纸面、标准按钮、Popover 与弹窗容器
- `7px 7px 3px 3px`：仅用于右侧 POS 打票机顶部金属机身

### 印刷特征构件

- **底部锯齿边（`.serrated-edge`）**：高 `6px`，由两层 `45deg`/`135deg` 的 CSS 线性渐变拼出 `8px × 6px` 重复锯齿，颜色绑定 `var(--bg-slip)`。全站只出现在右侧 POS 出纸底边和 Dashboard 右侧 FX Quote Tape 底边，不贴在普通流水卡片上。
- **点线引导符（`.slip-dots`）**：连接凭条左侧账户名与右侧金额，`flex: 1; min-width: 10px; border-bottom: 1px dotted var(--border-default)`。
- **双下划线结总（`.accounting-double-rule`）**：用于日列页眉底边、Dashboard 净资产区底边和 POS 校验和顶边，`border-bottom: 3px double var(--border-default)`。
- **装订红边线（`.ledger-spine`）**：左侧 `14px` 留白带极淡折痕渐变和 `1px solid var(--paper-margin)` 竖线。
- **审计印章行**：`1px dashed` 边框加浅印泥底色，严格保持 `0deg` 水平，不倾斜旋转。

### 动效频率预算

动画是否启用取决于触发频率。凡是用户每天通过键盘触发上百次的操作（`j/k` 选行、`Cmd+K`、页面切换、`=` 自动配平、筛选结果刷新）一律 `0ms` 无动画，避免产生迟滞感。

- 焦点分录展开：`160ms cubic-bezier(0.16, 1, 0.3, 1)`，仅驱动 `grid-template-rows` 与内部 `opacity`。
- 日期切换横向定位：优先平滑滚动或 `130ms` 轻过渡，允许随时被下一次按键打断。
- 撕下并贴入账本（`⌘↵`）：`240ms cubic-bezier(0.16, 1, 0.3, 1)`，只动 `transform` 与 `opacity`（凭条向下轻拉并向左移出，紧邻的目标日列在 `280ms` 内完成落位并闪烁一次顶部松绿印线）。
- 连续出票（`⇧⌘↵`）：提交后 `0ms` 立即送出新空白凭条并聚焦首行账户，不等待前一张贴入动画播完。
- 禁止 `transition: all`，禁止过渡 `width`、`height`、`padding`、`margin`。全局遵守 `@media (prefers-reduced-motion: reduce)`，减弱动效偏好开启时关闭全部过渡与关键帧动画。

## 页面与核心交互规范

### 全局顶栏与筛选栏

- **顶栏（TopNav）**：高 `42px`，底色 `bg-desk`。左侧为双框 `YAP` 印章标和工作区菜单；主导航 `Dashboard`、`Transactions`、`Accounts` 做成文件夹索引耳标，当前页耳标底色 `bg-paper` 向下连通内容区并去掉底边线；右侧保留异常才出现的 `DiagnosticsBanner`、撤销/重做、`Command` 与 `New`。
- **筛选栏（FilterBar）**：单行紧凑纸面条（`bg-paper border-b border-border`），搜索框、日期区间与下拉选择器统一为 `rounded-[1.5px] bg-slip border-border`，激活的关联链接标签和 `Clear` 按钮采用方角印章样式。

### 流水页：常规横向按日分列账本

流水页在没有打开交易编辑时保持纯粹的浏览视图，不显示右侧打票机。页面采用 **横向按日分列布局**：每个有记录的日历日占据一整列棉纸活页（固定宽度），多天从左向右平铺，按当前排序方向排列。

- **列宽档位**：工具栏提供三档列宽切换（`Compact 292px` / `Standard 324px` / `Wide 368px`，列间台面缝隙 `12px`），替代传统卡片行多列网格。在 `1360px` 窗口下 Standard 档可同时完整显示约 4 天，在 `1024px` 最小窗口下可完整显示 3 天。
- **单日活页列结构**：
  - 顶部吸顶日眉（双下划线底边）：左侧为 `Special Elite` 日期（`2026-05-14`）与周几缩写（`Thu`），右侧为当日条目计数和页码标（`№ 0134`）。跨月份的两列之间插入 `28px` 宽的竖向月份分隔条（`2026 · 05`）。
  - 列内主体：带 24px 横格线和左侧装订红边线的棉纸区域，垂直叠放当日的交易凭条和 EOD 余额断言印章行。
  - 每张交易凭条为 `bg-slip border border-border border-t-2 border-t-ink rounded-[2px]`：可选头部放状态印章、`FX` 标、交易备注和悬停操作组；正文每条分录为 `5px 墨点` + 可选所有者 emoji + 账户短名 + `.slip-dots` 点线引导符 + 右对齐金额与币种，次级行放 `@payee`、`#tag`、分录备注和括号公式；底部左侧放交易级标签，右侧放项目名；竖向活页内直接完整展示所有可见业务分录，不再按条数折叠。
  - 日记账本视图中不展示单账户逐笔余额或汇总余额，日列内部隐藏原生纵向滚动条以保持纸面纯净。
- **滚轮与触控板仲裁（竖向滚轮横向翻页）**：
  - 鼠标滚轮上下滚动（`deltaY`）默认驱动账本容器左右平滑平移（`scrollLeft += deltaY`），带来顺手的横向翻页手感。
  - 触控板原生双指横向滑动（`|deltaX| > |deltaY|`）直接交由浏览器原生横向滚动处理，不拦截。
  - 当单日交易较多、该日列内部出现纵向滚动溢出（`scrollHeight > clientHeight + 1`）时，指针悬停在该列且当前滚动方向尚有余量时，优先完成该列内部纵向滚动；触达该列顶部或底部边界时，先吸收单次惯性尾流并以轻微的末端纸页拉伸动画提示触边，只有在用户继续主动施加超出阻尼阈值的滚轮推力后，才衔接为整本账本的横向平移。按住 `Shift` 滚轮，或指针停在顶部日眉/列间缝隙/无溢出日列上时，始终直接横向平移。
- **键盘导航**：
  - `j` / `ArrowDown` 在当前日列内向下移动选中条目，到达列底后自动跳到下一日列的第一条并将该列滚入视口；`k` / `ArrowUp` 向上移动，到达列顶后跳到上一日列的最后一条。
  - `ArrowRight` / `ArrowLeft` 在相邻日列之间横向跳转（优先落到目标日列相同序号或末尾条目）。

### 交易录入与编辑：右侧滑出 POS 打票机联动工作台

只有在新建、编辑、复制或退款交易时，才从界面右侧滑出 `NO.80 PRESS` 停靠工作台。

- **在流水页打开（左右分屏联动）**：
  - 左侧横向按日分列账本自动收缩为 `minmax(0, 1fr)`，右侧停靠 `NO.80 PRESS`（`>= 1200px` 时宽 `436px`，`1024px~1199px` 时宽 `396px`）。
  - 左侧账本自动横向滑动，把当前编辑日期对应的日列紧贴在右侧打票机左侧边缘，让用户直接对照当天既有流水。
  - 编辑已有交易时，原凭条在左侧日列中变为复写蓝虚线的已揭下编辑留白槽；该日列末尾同时显示「⇢ 待贴入槽位」。
  - 在打票机中修改日期时，左侧账本按以下三种情况自动翻页同步：
    1. 目标日期在当前页已有日列：横向滑至该列紧贴打票机左侧，高亮其日眉并移动待贴入槽位。
    2. 目标日期在当前筛选范围与当前分页跨度内但还没有记录：在对应时间顺序位置临时插入一列空白日活页（Draft Day Column）并滑到打票机旁。
    3. 目标日期被当前 `FilterBar` 筛选排除（比如超过默认截止日的未来分期日期）或落在其他分页：保留用户既有筛选不动，在账本最右侧紧贴打票机处弹出只读的目标日活页预览列，标注「当前筛选/分页外，仅预览 YYYY-MM-DD」，拉取该日真实记录供核对。
  - 提交保存（`⌘↵`）后，右侧凭条向下撕下并横向左移落入紧邻 12px 外的目标日列，完成贴入落位动画。
- **在 Dashboard、Accounts 或单账户页打开（保上下文右抽屉）**：
  - 保留当前页面在左侧不被强行切走，右侧以抽屉式 `NO.80 PRESS` 滑入停靠（左侧加 `bg-black/25` 轻暗幕）。
  - 凭条顶部附一行紧凑的目标日期摘要（显示该日已有几笔记录），并提供「在日记账本中打开」按钮供按需切换。
- **双层凭条与焦点行渐进展开（容纳复杂复式字段）**：
  - 机头下方为状态控制条（`NEW/EDIT/DUP/REFUND` 标、`Standard / Exchange` 切换、`Cleared / Pending` 切换），其下是 `YYYY-MM-DD` 日期分段输入（改动实时驱动左侧翻页）、大号油墨备注栏，以及单行虚线 `Project + Tx Tags` 条。
  - 每条分录采用双层结构：主行固定显示 `5px 墨点` + 可选所有者 emoji + 账户自动补全框 + 右对齐大号金额框与币种选择框。
  - 非焦点分录只把已填写的 `@payee`、`#tags`、分录备注、链接或算术公式折叠成一行 `10.5px` 浅墨摘要，无内容时不占额外高度。
  - 当前获得焦点的分录原地平滑展开（通过 CSS `grid-template-rows: 0fr -> 1fr`，所有输入控件始终保留在 DOM 中，确保键盘 `Tab` 与 `ArrowUp`/`ArrowDown` 跨行顺畅通行），展示公式求值条（`22.3 + 22.4 = 44.70`）、`@Payee`、`#Tags`、分录备注以及 `=` 自动配平、复制、删除微操作。
  - `Exchange` 模式下，系统自动生成的 `Equity:Trading:<CCY>` 展示在分录区下方的复写蓝虚线框内，附参考汇率与折叠切换。
  - 底部以双下划线引出校验和状态（`Balanced`、`Δ ...` 或 `Exchange Mode`）、以交易 ID 生成的装饰条码、主提交按钮（配剪刀图标与快捷键提示）、`Save & New` 连续出票按钮和底部锯齿撕纸边。

### Dashboard 概览报表

Dashboard 为两栏纸面布局（`lg:grid-cols-[minmax(0,1.55fr)_300px]`），左侧是棉纸主报表，右侧是汇率热敏长带与待核对印章区。

- **结总区（Zone 1）**：底边 `3px double`。左列以 `Special Elite` `30px` 显示净资产（过滤态显示过滤净影响）与 Assets/Liabilities 拆解；右列以竖向虚线分隔，展示当期 Income、Expenses、单线结总的 Net Savings 及储蓄率。
- **绘图仪图表（Zone 2，固定高度 `166px`）**：
  - 水平参考线用 `stroke-dasharray="2 3"`，坐标轴刻度用 `Courier Prime` `10px`。
  - 月度收支柱图：收入柱采用实心松绿直角柱（`rx="0"`）；支出柱采用 SVG `<pattern id="ink-hatch">` 45° 碳墨斜线纹配 `1px` 碳墨描边，在色盲与灰度阅读下同样清晰可辨。
  - 净资产曲线：`1.75px` 碳墨折线配 `6×6` 方形棉纸空心节点。
  - 悬停月份在图表右上角即时打印明细数值，点击钻取该月筛选。
- **分类支出与资产分布（Zone 3）**：采用 20 格热敏刻度块（每格 5%，默认碳墨填格，悬停行改用赭石填格），左侧分类名保证完整不截断，右侧金额与占比等宽右对齐。
- **右侧 FX Quote Tape 与 Audit Stamps**：
  - `FX QUOTE TAPE` 采用 `bg-slip border-t-2 border-t-ink` 加底部 `.serrated-edge`，汇率表三列定宽右对齐，逾期报价盖赭石 `STALE` 印，顶部附 `Sync rates` 按钮。
  - `Audit Stamps` 用赭石浅底展示待入账条目、用朱砂浅底展示失败 EOD 断言，均支持一键钻取。

### 分类账目录与单账户对账单

- **分类账目录（AccountsPage）**：左栏放 Assets、Liabilities、Equity，右栏放 Income、Expenses，中间用竖向 `3px double` 书脊线分隔。开启 `owner_mode` 时，所有者切换做在纸面顶部作为实体索引耳标。账户树节点取消粗左边框，选中态用复写蓝浅底配小蓝墨点。
- **单账户对账单（SingleAccountView）**：
  - 抬头以 `Special Elite` `18px` 展示叶账户名，配面包屑、`30D/90D/YTD/ALL` 方角切换器与 `Display ± / Raw ±` 开关。
  - 三栏虚线 KPI 条展示余额/流额、周期统计与最新 EOD 对账结果。
  - 账户图表沿用 Dashboard 绘图仪语法：Flow 账户用 45° 斜线纹月度柱配最新月实心碳墨及赭石均值虚线；Stock 账户用碳墨阶梯折线配松绿/朱砂 EOD 印点。
  - 展开多腿或 `M:N` 拆单抽屉（`BalancedJournalDrawer`）采用复写蓝虚线凭证盒，左右对比流出源与流入分配。

### 辅助弹窗与快捷面板

余额断言、分录后续操作（退款/分期/重复）、命令面板和快捷键帮助共用同一 `ModalShell` 纸墨样式（`bg-slip border border-border-strong border-t-2 border-t-ink rounded-[3px]`），弹窗内所有账户行统一改用 `5px` 墨点，快捷键提示统一用方角等宽 `.kbd`。

## 响应式窗口与无障碍基线

- **窗口适配**：主设计尺寸为 `1360 × 860`，最小支持 `1024 × 640`。在 `1024px` 宽度下，顶栏与筛选栏不产生重叠或横向溢出；流水页进入分屏编辑时，左侧至少保留 1.5 列可视宽度，右侧打票机收窄至 `396px`。
- **键盘与焦点**：所有仅图标按钮必须带 `aria-label`；交互元素必须使用原生 `<button>` 或 `<a>`；焦点环采用 `focus-visible` 高对比复写蓝轮廓，禁止无替代地清除 `outline`。
- **对比度与缩放**：浅色和深色主题下正文油墨与纸面对比度均不低于 WCAG AA（`>= 4.5:1`），金额与主标题均高于 `7:1`。

## 设计护栏（Do / Don't）

- **Do**：`Special Elite` 只用在 `>= 12px` 的标题、日期、金额与主印章；`9.5px~11px` 细节一律用 `Courier Prime`。
- **Do**：POS 表单的非焦点分录折叠仅靠 CSS 隐藏视觉高度，输入控件始终留在 DOM 内以维持跨行键盘导航。
- **Do**：用实心松绿配 45° 碳墨斜线纹区分收支柱图，用 20 格热敏块替代常规圆角进度条。
- **Do**：在 `VirtualRegister` 中先仲裁悬停日列的纵向滚动余量，再把纵向滚轮映射为横向翻页。
- **Don't**：在普通流水凭条卡片上滥用锯齿边，锯齿边全站只留给 POS 出纸口与 FX 汇率长带。
- **Don't**：引入紫色、玻璃拟态、`background-clip: text`、倾斜旋转的贴纸效果或宽度大于 `1px` 的彩色侧边装饰条。
- **Don't**：在 `j/k`、`Cmd+K`、`=` 自动配平等高频键盘操作上加过渡动画。
- **Don't**：在切日期联动翻页时偷偷改写用户的全局 `FilterBar` 筛选条件。
- **Don't**：在中文文本上加负 `letter-spacing`，或在生产构建中请求外网字体 CDN。
