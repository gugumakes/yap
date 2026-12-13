# YAP 前端设计规范

YAP 前端采用纸墨账簿与油墨色带打票机视觉体系。界面模拟桌面记账环境，由沉静的台面底板、棉纸账簿页、热敏复写凭条和工业打票机机身组成。全站所有页面共用同一套油墨色板、排版刻度与印刷线条，保证高密度财务数据的扫描效率。

本规范是项目长期遵循的前端视觉与交互标准。新增页面、弹窗、图表或控件时，一律按本文档的材质、色彩、字体、布局与动效规则实现。

## 材质层级与空间世界

界面只允许出现四层物理材质，不用玻璃拟态、渐变文字、发光阴影或通用圆角白色卡片。

| 层级             | 材质定义                                                     | 适用范围                                               | 区分方式                                                |
| ---------------- | ------------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------- |
| L0 台面（Desk）  | 低饱和暖石台面，深色下为暖炭黑                               | 顶栏底色、分栏间隙、Dashboard 外部底衬                 | 最低亮度底板，承载上方纸张投影                          |
| L1 棉纸（Paper） | 暖米棉纸，配 24px 水平淡格线、左侧 14px 装订折痕与朱砂红边线 | 日记账本列、Dashboard 主报表、分类账目录、单账户对账单 | 浅色比台面抬高约 6% 亮度，深色抬高一级暖灰              |
| L2 凭条（Slip）  | 更清亮的凭条白纸，顶边 2px 碳黑印线，按需配 6px 锯齿边       | 已贴入的交易凭条、POS 打票纸、FX 汇率长带、弹窗卡片    | 浅色靠 1px 纸边与轻阴影浮于棉纸之上，深色靠亮度步进区分 |
| L3 机身（Bezel） | 哑光炭黑金属机身、顶部内凹出纸槽与绿色电源指示灯             | 右下角自下而上出纸的交易打票机 `NO.80 PRESS`           | 全站唯一工业机具锚点，不复用到其他容器                  |

## 色彩 Token 与 Tailwind v4 约定

所有语义色取自真实会计印泥与纸墨，全站禁止紫色、薰衣草色和青蓝霓虹渐变。CSS 变量定义在 `src/app.css`，并在 `@theme` 中映射为静态 Tailwind 工具类。源码中只能写静态类名，禁止字符串拼接动态类名。

### 浅色（棉纸）与深色（暗房碳纸）Token 表

| CSS 变量                      | Tailwind `@theme` Token            | Light（棉纸）                       | Dark（暗房碳纸）                       | 职责                                                           |
| ----------------------------- | ---------------------------------- | ----------------------------------- | -------------------------------------- | -------------------------------------------------------------- |
| `--bg-desk` / `--bg-canvas`   | `--color-desk`, `--color-canvas`   | `#e2dcd0`                           | `#11100f`                              | 台面底板、顶栏、页面外衬                                       |
| `--bg-paper` / `--bg-surface` | `--color-paper`, `--color-surface` | `#f6f2e7`                           | `#181715`                              | 棉纸账簿、报表底面、表格页                                     |
| `--bg-slip`                   | `--color-slip`                     | `#fcfaf3`                           | `#211f1c`                              | 交易凭条、POS 纸、FX 汇率带、弹窗                              |
| `--bg-surface-subtle`         | `--color-surface-subtle`           | `#ede8dc`                           | `#1e1c19`                              | 微凹输入框、标签底、次级按钮底                                 |
| `--bg-surface-hover`          | `--color-surface-hover`            | `#e6e0d2`                           | `#272420`                              | 指针悬停底色                                                   |
| `--bg-surface-selected`       | `--color-surface-selected`         | `#e6eff9`                           | `#192432`                              | 选中行与聚焦高亮底色                                           |
| `--bg-bezel`                  | `--color-bezel`                    | `#1d1c1a`                           | `#0b0a09`                              | 打票机金属底座                                                 |
| `--border-bezel`              | `--color-bezel-edge`               | `#35322e`                           | `#2c2925`                              | 打票机描边与出纸槽线                                           |
| `--book-cloth`                | `--color-book-cloth`               | `#ebe4d5`                           | `#24211e`                              | 合上月度账簿暖米布面主色                                       |
| `--book-cloth-hover`          | `--color-book-cloth-hover`         | `#f1ebdd`                           | `#2c2824`                              | 合上月度账簿悬停提亮色                                         |
| `--book-open-cover`           | `--color-book-open-cover`          | `#282522`                           | `#efe9dc`                              | 唯一已展开月份的深色/高对比固定书脊                            |
| `--book-open-ink`             | `--color-book-open-ink`            | `#fcfaf3`                           | `#181715`                              | 已展开月份书脊上的反色油墨字                                   |
| `--border-default`            | `--color-border`                   | `#d5cdbd`                           | `#302c27`                              | 纸边、虚线分隔线、表头底线                                     |
| `--border-strong`             | `--color-border-strong`            | `#b8ae9b`                           | `#474139`                              | 聚焦描边、双下划线、弹窗外框                                   |
| `--paper-ruled`               | 纯 CSS 变量                        | `rgba(38, 32, 24, 0.08)`            | `rgba(238, 232, 220, 0.06)`            | 账本 24px 横格线                                               |
| `--paper-margin`              | 纯 CSS 变量                        | `rgba(182, 48, 36, 0.25)`           | `rgba(232, 104, 92, 0.26)`             | 账本左侧装订红边线                                             |
| `--text-primary`              | `--color-ink`                      | `#1c1916`                           | `#efe9dc`                              | 主碳墨黑，不用纯 `#000` 或纯 `#fff`                            |
| `--text-secondary`            | `--color-ink-secondary`            | `#514a41`                           | `#b8b0a1`                              | 次级石墨字（交易对手、辅助路径）                               |
| `--text-muted`                | `--color-ink-muted`                | `#665e52`                           | `#948b7e`                              | 铅笔灰（币种、刻度、提示文本，保证棉纸与凭条 >= 4.5:1 对比度） |
| `--accent-primary`            | `--color-accent`                   | `#1d4e85`                           | `#6aa8eb`                              | 复写蓝（链接、焦点态、待贴槽位）                               |
| `--accent-soft`               | `--color-accent-soft`              | `#e6eff9`                           | `rgba(106, 168, 235, 0.14)`            | 复写蓝浅底                                                     |
| `--semantic-positive`         | `--color-positive`                 | `#186246`                           | `#4ec493`                              | 账簿松绿（收入、正向、配平、EOD PASS）                         |
| `--semantic-positive-soft`    | `--color-positive-soft`            | `#e6f2ec`                           | `rgba(78, 196, 147, 0.13)`             | 松绿印章底                                                     |
| `--semantic-negative`         | `--color-negative`                 | `#b63024`                           | `#eb6d60`                              | 朱砂红（负向、负债、EOD MISMATCH、报错）                       |
| `--semantic-negative-soft`    | `--color-negative-soft`            | `#fae8e5`                           | `rgba(235, 109, 96, 0.14)`             | 朱砂印章底                                                     |
| `--semantic-warning`          | `--color-warning`                  | `#9e5614`                           | `#e2a050`                              | 赭石印色（Pending、逾期汇率、公式预览）                        |
| `--semantic-warning-soft`     | `--color-warning-soft`             | `#f9efe0`                           | `rgba(226, 160, 80, 0.13)`             | 赭石浅底                                                       |
| `--semantic-exchange`         | `--color-exchange`                 | `#1d4e85`                           | `#6aa8eb`                              | 复写蓝（FX 兑换、自动 Trading、退款链接）                      |
| `--semantic-exchange-soft`    | `--color-exchange-soft`            | `#e6eff9`                           | `rgba(106, 168, 235, 0.13)`            | 复写副本区块底                                                 |
| `--ink-bleed`                 | 纯 CSS 变量                        | `0 0 0.55px rgba(28, 25, 22, 0.34)` | `0 0 0.45px rgba(239, 233, 220, 0.16)` | 模拟油墨渗入纸纤维的微光晕                                     |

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

字号集中在 `src/app.css` 的 Tailwind `@theme` 中。正文默认使用 `text-body`，紧凑表格使用 `text-compact`，附注、表头和印章分别使用 `text-note`、`text-caption` 和 `text-stamp`。根元素保留 `12.5px` 作为间距基准。

| 等级              | 适用场景                                | 字体栈               | 字号                  | 字重                   | 行高                  | 字距                | 允许 `--ink-bleed` |
| ----------------- | --------------------------------------- | -------------------- | --------------------- | ---------------------- | --------------------- | ------------------- | ------------------ |
| T1 结总大数字     | Dashboard 净资产主金额                  | `--font-ink-display` | `34px`（小数 `22px`）     | `400`                  | `1.05`                | `0.01em`（仅数字）  | 允许               |
| T2 页眉日期与页题 | 日活页日期、单账户页 `h1`               | `--font-ink-display` | `22px`                | `400`                  | `1.15`                | `0.01em`            | 允许               |
| T3 凭条标题       | 凭条摘要、POS 抬头备注                  | `--font-ink-display` | `16px~17px`           | 中文 `600`，拉丁 `400` | `1.35`                | `0`                 | 允许               |
| T4 分录金额       | 凭条金额、POS 金额框、汇率值            | `--font-ink-display` | `16px~19px`           | `400`                  | `1.1`                 | `0`                 | 仅展示态允许       |
| T5 账簿正文       | 账户路径、表格行、输入框、页签          | `--font-ink-mono`    | `14px~15px`           | `400` 或激活 `700`     | `1.45`（中文 `1.55`） | `0`                 | 禁止               |
| T6 附注元信息     | `@payee`、`#tag`、分录备注、公式预览    | `--font-ink-mono`    | `13px`                | `400`                  | `1.4`                 | `0`                 | 禁止               |
| T7 印章与坐标刻度 | `FX`/`NEW`/`EOD PASS`、坐标轴、`№ 0134` | `--font-ink-mono`    | `11px~12px`           | 印章 `700`，刻度 `400` | `1.2`                 | 纯拉丁大写 `0.06em` | 禁止               |

### 排版约束

- `Special Elite` 的最小字号为 `12px`。所有 `11px~13px` 的印章、角标和图表坐标轴一律用 `Courier Prime`，避免小字号出现油墨糊边。
- 中文文本禁止负 `letter-spacing`。数字列统一带 `.num`（`font-variant-numeric: tabular-nums`），数值右对齐、文本标签左对齐。
- 禁止在等宽列中用 `Cutive Mono`，它在 Chromium 下遇到中文与 `·`/`✓` 时容易触发回退斜体。

## 几何细节、印刷构件与动效原则

### 圆角阶梯

全站只允许四档圆角，不混用 `rounded-lg` 或胶囊卡片：

- `0px`：绘图仪柱体、刻度格、会计双下划线
- `1.5px`：印章、筛选标签、表单微型输入框、日期按钮
- `3px`：凭条卡片、账本纸面、标准按钮、Popover 与弹窗容器
- `8px 8px 0 0`：仅用于右下角贴底停靠的 `NO.80 PRESS` 打票机金属底座

### 印刷特征构件

- **锯齿撕纸边（`.serrated-edge` / `.serrated-edge-top`）**：高 `6px`，由两层 45° 渐变拼出 `8px × 6px` 重复锯齿，颜色绑定 `var(--bg-slip)`。向上锯齿 `.serrated-edge-top` 用于右下角自下而上吐出的 POS 凭条顶边（容器自身保持透明背景以露出锯齿）；向下锯齿 `.serrated-edge` 用于 Dashboard 右侧 FX Quote Tape 底边和飞行中的撕下凭条底边。普通流水凭条卡片不贴锯齿边。
- **点线引导符（`.slip-dots`）**：连接凭条左侧账户名与右侧金额，`flex: 1; min-width: 10px; border-bottom: 1px dotted var(--border-default)`。
- **双下划线结总（`.accounting-double-rule`）**：用于日列页眉底边、Dashboard 净资产区底边和 POS 校验和顶边，`border-bottom: 3px double var(--border-default)`。
- **装订红边线（`.ledger-spine`）**：左侧 `14px` 留白带极淡折痕渐变和 `1px solid var(--paper-margin)` 竖线。
- **暖米布面书脊与唯一展开书脊（`.book-spine-surface` / `.book-open-cover`）**：流水页月度账簿模式下，合上的月份书脊采用沉静的暖米原色布面（`--book-cloth`）配双线装订带、凹陷白纸月份牌与右侧内嵌书口纸页边，避免多本深色书脊并排产生斑马纹视觉疲劳；仅当前展开的那 1 个月份使用高对比炭黑（深色下反白）左封面书脊（`--book-open-cover`）作为清晰焦点锚点。
- **审计印章行**：`1px dashed` 边框加浅印泥底色，严格保持 `0deg` 水平，不倾斜旋转。

### 动效频率预算

动画是否启用取决于触发频率。凡是用户每天通过键盘触发上百次的操作（`j/k` 选行、`Cmd+K`、页面切换、`=` 自动配平、筛选结果刷新）一律 `0ms` 无动画，避免产生迟滞感。

- 焦点分录展开：`160ms cubic-bezier(0.16, 1, 0.3, 1)`，仅驱动 `grid-template-rows` 与内部 `opacity`。
- 日期切换横向定位：优先平滑滚动或即时对齐，允许随时被下一次按键打断。
- 账簿展开与落票反馈：单月书脊点击展开配 `200ms` 轻展开过渡；向合上账簿贴票时，目标书脊播放 `420ms` 轻震脉冲并弹出 `+1` 松绿印章（`720ms` 淡出）。
- 弹出打票机（`New / Edit / Duplicate / Refund`）：底座自屏幕底缘升起 `220ms`，同时热敏纸在 `.paper-chute` 裁剪槽内自下而上吐出 `280ms`（首行输入框 `0ms` 即可直接键入，不等待动画结束）。
- 撕下并贴入账本（`⌘↵`）：已完成凭条用 Web Animations API 在 `330ms` 内沿轻弧线动态飞向目标日列或目标月份书脊；同时打票机状态同步关闭并由轻量底座幻影在 `200ms` 内向下缩回台面下缘。取消关闭（`Cancel` / `Esc×2`）仅执行 `200ms` 底座缩回，不生成贴纸幻影。
- 连续出票（`⇧⌘↵` / `Save & New`）：已完成凭条撕下飞向账本的同时，底座保持原地不动、电源指示灯闪烁 `320ms`，表单 `0ms` 立即重置并聚焦首行账户，新空白纸张自出纸槽再次向上吐出 `250ms`。
- 禁止 `transition: all`，禁止过渡 `width`、`height`、`padding`、`margin`。全局遵守 `@media (prefers-reduced-motion: reduce)`，减弱动效偏好开启时关闭全部 CSS 动画并跳过 WAAPI 飞行过渡。

## 页面与核心交互规范

### 全局顶栏与筛选栏

- **顶栏（TopNav）**：高 `42px`，底色 `bg-desk`。左侧为双框 `YAP` 印章标和工作区菜单；主导航 `Dashboard`、`Transactions`、`Accounts`、`Analytics`（快捷键 `G D` / `G T` / `G A` / `G R`）做成文件夹索引耳标，当前页耳标底色 `bg-paper` 向下连通内容区并去掉底边线；右侧保留异常才出现的 `DiagnosticsBanner`、撤销/重做、`Command` 与 `New`。
- **筛选栏（FilterBar）**：单行紧凑纸面条（`bg-paper border-b border-border`），搜索框、日期区间与下拉选择器统一为 `rounded-[1.5px] bg-slip border-border`，激活的关联链接标签和 `Clear` 按钮采用方角印章样式。全局筛选同时作用于 Dashboard、Transactions、Accounts 与 Analytics 四个页面。

### 流水页：月度账簿与横向按日分列双模式

流水页默认以 **月度账簿模式（Books）** 打开，同时提供持久化切换器（`Books | Days`）随时切到连续 **逐日排列模式（Days）**。未打开交易编辑时不显示打票机，保持完整桌面浏览空间。

- **月度账簿模式（默认）**：
  - **按年分页与轻量索引**：工具栏用年份分段器（`Year: 2026 | 2025 | ...`）替代 1,000 条分页器。初始渲染只拉取轻量级月度归档索引（`get_register_archive_index`），不加载任何月份的交易明细。
  - **合上账簿书脊**：每个有记录的月份以立在台面上的布面装订书脊呈现，宽度随月内记录量三档变化（`< 25` 条 `68px`、`25~59` 条 `78px`、`>= 60` 条 `88px`）。书脊包含上下堵头带、凹陷棉纸月份牌（年份、`Special Elite` 两位数月份、英文月份缩写）、竖排卷名、总条目数与活跃天数、Pending/EOD 异常微点，以及右侧 `7px` 书口纸页纹理。悬停时书脊轻抬 `5px`。
  - **单月手风琴按需展开与左侧吸顶书脊**：点击任意合上书脊，该月原地展开为 `56px` 左封面手柄（点击折叠合回）+ 该月横向虚拟化日活页列 + `14px` 右封底，与左右相邻的合上书脊共享同一横向虚拟滚动轨道。向右翻阅该月各日活页时，左封面书脊通过原生 CSS `position: sticky; left: 0` 始终固定贴靠在滚动区最左侧，日列纸页从书脊下方平滑滑过，直到滑出该月右封底进入后续月份时再随该月自然退场。同时最多只展开 1 个月：点开另一月份、折叠合回或切换年份时，立即释放之前月份的明细缓存，避免大账本内存膨胀；单月超过 200 条时仍按 200 条窗口懒加载。
  - **智能自动展平**：当用户偏好为 `Books` 且应用筛选后结果较少（命中 `<= 30` 条或仅剩 `<= 1` 个月份，例如筛选特定 Project 或关联链接）时，自动展平为逐日排列视图，并在元信息栏显示轻量复写蓝胶囊按钮（`Auto-expanded · View books`），用户可一键切回账簿视图；筛选变更后重新评估自动展平。
- **逐日排列模式（Days）与单日活页列结构**：
  - 每个有记录的日历日占据一整列棉纸活页，工具栏提供三档列宽切换（`Compact 292px` / `Standard 324px` / `Wide 368px`，列间台面缝隙 `12px`），超过 1,000 条时显示按 1,000 条分页器。跨月份的两列之间插入 `28px` 宽的竖向月份分隔条（`2026 · 05`）。
  - 顶部吸顶日眉（双下划线底边）：左侧为 `Special Elite` 日期（`2026-05-14`）与周几缩写（`Thu`），右侧为当日条目计数和页码标（`№ 0134`）。
  - 列内主体：带 24px 横格线和左侧装订红边线的棉纸区域，垂直叠放当日的交易凭条和 EOD 余额断言印章行。
  - 每张交易凭条为 `bg-slip border border-border border-t-2 border-t-ink rounded-[2px]`：可选头部放状态印章、`FX` 标、交易备注和悬停操作组；正文每条分录为 `5px 墨点` + 可选所有者 emoji + 账户短名 + `.slip-dots` 点线引导符 + 右对齐金额与币种，次级行放 `@payee`、`#tag`、分录备注和括号公式；底部左侧放交易级标签，右侧放项目名；竖向活页内直接完整展示所有可见业务分录，不再按条数折叠。
  - 日记账本视图中不展示单账户逐笔余额或汇总余额，日列内部隐藏原生纵向滚动条以保持纸面纯净。
- **滚轮与触控板仲裁（竖向滚轮横向翻页）**：
  - 鼠标滚轮上下滚动（`deltaY`）默认驱动书架/日列容器左右平滑平移（`scrollLeft += deltaY`）。
  - 触控板原生双指横向滑动（`|deltaX| > |deltaY|`）直接交由浏览器原生横向滚动处理，不拦截。
  - 当单日交易较多、该日列内部出现纵向滚动溢出（`scrollHeight > clientHeight + 1`）时，指针悬停在该列且当前滚动方向尚有余量时，优先完成该列内部纵向滚动；触达该列顶部或底部边界时，先吸收单次惯性尾流并以轻微的末端纸页拉伸动画提示触边，只有在用户继续主动施加超出阻尼阈值的滚轮推力后，才衔接为整本账本的横向平移。按住 `Shift` 滚轮，或指针停在合上书脊/日眉/缝隙/无溢出日列上时，始终直接横向平移。
- **键盘导航**：
  - 在 `Days` 模式或 `Books` 模式的已展开月份中，`j` / `ArrowDown` 向下移动选中条目，`k` / `ArrowUp` 向上移动，`ArrowRight` / `ArrowLeft` 在相邻日列之间横向跳转。`Books` 模式下若全部账簿均处于合上状态，不触发隐藏行的快捷编辑。

### 交易录入与编辑：统一底部居中自下而上出纸 `NO.80 PRESS`

无论新建、编辑、复制还是退款，也不论当前处于 Dashboard、Transactions、Analytics 还是 Accounts，交易表单一律统一以底部居中贴底弹出的 `NO.80 PRESS` 自下而上出纸打票机呈现（`>= 1200px` 宽 `424px`，`1024px~1199px` 宽 `396px`，贴齐底缘 `0px`）。全局 Toast 保持右下角定位，避开居中机身与左侧联动日列。

- **物理结构（下底座 + 上出纸）**：
  - 底部为固定不动的哑光炭黑金属底座（`NO.80 PRESS`），顶缘内凹黑色出纸槽，其下为绿色状态灯、型号标识、关闭按钮，以及位于金属机身正面的机械操作键（`Cancel`、`Save & New`、主提交键 `Save Transaction / Save Changes / Save Refund`）。
  - 底座上方为 `overflow: clip` 的出纸通道（`.paper-chute`），热敏凭条带向上锯齿边（`.serrated-edge-top`）自底座出纸槽向上吐出；凭条内容区上限为 `calc(100vh - 192px)`，内部滚动，确保在 `1024 × 640` 最小窗口下也能完整操作多腿分录。
- **与流水页账本的实时联动（三档响应对齐）**：
  - 在流水页打开打票机时，不加阻断暗幕，底层账簿与日列保持可见可滚，同时横向虚拟列表按当前视口自动补充首尾滑动余量，确保第一列与最后一列均可准确滚至目标位。
  - **宽屏（默认）**：打票机严格居底正中，对应目标日列（或筛选外只读预览列）自动停靠在打票机左侧 `16px` 处，完整展示且零遮挡。
  - **中屏（如 `1024px` 最小设计窗口或展开吸顶书脊后的 `1280px`）**：当 `[目标日列 + 16px + 打票机]` 仍可并排容纳时，打票机仅向右微移最小像素差额，确保左侧完整展示整列日期且零遮挡。
  - **窄屏（如半屏分窗无法并排容纳日列与打票机）**：打票机回落至正中，同时目标日列水平居中对齐，保证整列日期落在视口内不被左右裁切。
  - **在合上账簿态**：当前表单日期所属年份自动切到台前，目标月份书脊高亮复写蓝边框与 `TARGET` 印标（目标月份尚无记录时临时显示虚线 `DRAFT LEDGER` 书脊）；保存后撕下的凭条直接飞入目标书脊并触发脉冲与 `+1`/`✓` 印章。
  - **在已展开月份态或 `Days` 模式**：编辑已有交易时原凭条变为复写蓝虚线已揭下留白槽，目标日列自动对齐到打票机左侧并显示「⇢ Pending paste slot」。切换日期时：同月或当前页已有日列直接对齐；同月/当前范围无记录日插入临时空白 `Draft Folio` 列；在账簿展开态切到其他已有月份时自动翻开该月份账簿（保持单月展开）；若日期被 `FilterBar` 排除或落在其他 1,000 条分页，保留原筛选不动并在打票机左侧同位浮出只读目标日预览列。
- **在 Dashboard 与 Accounts 页打开**：
  - 保留当前页面作为背景并加轻量点按关闭暗幕（`bg-black/15`），凭条顶部显示一行目标日期条目摘要与 `Open in Journal →` 按钮，点击后保留全部未保存草稿无缝切入流水页。
- **双层凭条与焦点行渐进展开（容纳复杂复式字段）**：
  - 顶部依次为状态控制条（`NEW/EDIT/DUP/REFUND`、`Standard / Exchange`、`Cleared / Pending`）、大号油墨备注栏、单行 `YYYY-MM-DD` 日期分段输入与 `Project + Tx Tags` 条。
  - 每条分录采用双层结构：主行固定显示 `5px 墨点` + 可选所有者 emoji + 账户自动补全框 + 右对齐大号金额框与币种选择框；非焦点分录将已填写的 `@payee`、`#tags`、分录备注、链接或算术公式折叠成 `13px` 浅墨摘要；当前焦点分录通过 CSS `grid-template-rows: 0fr -> 1fr` 原地展开（输入控件始终保留在 DOM 中，确保键盘 `Tab` 与 `ArrowUp`/`ArrowDown` 跨行顺畅通行）。
  - `Exchange` 模式下，系统自动生成的 `Equity:Trading:<CCY>` 展示在分录区下方的复写蓝虚线框内，附参考汇率与折叠切换。
  - 纸尾以双下划线引出校验和状态（`Balanced`、`Δ ...` 或 `Exchange Mode`）、交易 ID 与装饰条码，紧接底座出纸槽。

### Dashboard 概览报表

Dashboard 为两栏纸面布局（`lg:grid-cols-[minmax(0,1.55fr)_300px]`），左侧是棉纸主报表，右侧是汇率热敏长带与待核对印章区。

- **结总区（Zone 1）**：底边 `3px double`。左列以 `Special Elite` `34px` 显示净资产（过滤态显示过滤净影响）与 Assets/Liabilities 拆解；右列以竖向虚线分隔，展示当期 Income、Expenses、单线结总的 Net Savings 及储蓄率。
- **绘图仪图表（Zone 2，固定高度 `166px`）**：
  - 水平参考线用 `stroke-dasharray="2 3"`，坐标轴刻度用 `Courier Prime` `10px`。
  - 月度收支柱图：收入柱采用实心松绿直角柱（`rx="0"`）；支出柱采用 SVG `<pattern>` 45° 碳墨斜线纹配 `1px` 碳墨描边，在色盲与灰度阅读下同样清晰可辨。未手动限定起始日期时，标题栏提供 `6M | 1Y | ALL` 窗口切换与可选储蓄率折线叠加（`+ Rate`）。
  - 净资产曲线：`1.75px` 碳墨折线配 `6×6` 方形棉纸空心节点。
  - 悬停月份在图表右上角即时打印明细数值（或显示凭条式 Tooltip），点击钻取该月筛选；标题栏右侧附轻量 `Analytics →` 链接直达对应分析子页。
- **分类支出与资产分布（Zone 3）**：采用 20 格热敏刻度块（每格 5%，默认碳墨填格，悬停行改用赭石填格），左侧分类名保证完整不截断，右侧金额与占比等宽右对齐，标题栏右侧附轻量 `Treemap →` 链接直达对应层级分解分析子页。
- **右侧 FX Quote Tape 与 Audit Stamps**：
  - `FX QUOTE TAPE` 采用 `bg-slip border-t-2 border-t-ink` 加底部 `.serrated-edge`，汇率表三列定宽右对齐，逾期报价盖赭石 `STALE` 印，顶部附 `Sync rates` 按钮。点击表格中任意币种行，可在凭条内原地展开该币种的本地历史汇率绘图仪迷你折线（数据来自 `prices/YYYY.toml`，零网络请求）。
  - `Audit Stamps` 用赭石浅底展示待入账条目、用朱砂浅底展示失败 EOD 断言，均支持一键钻取。

### 绘图仪与数据可视化规范（Charts & Analytics）

全站所有图表统一采用 **无头 D3 几何计算（`d3-scale` / `d3-shape` / `d3-hierarchy` / `d3-sankey` / `d3-array`）+ Svelte 5 原生 SVG 渲染**，遵循「纸墨绘图仪报表」美学：高对比印刷线条、零圆角几何块、色盲友好的油墨纹理与精准等宽数字。禁止引入紫色/彩虹调色板、3D 立体阴影、渐变填充文字或悬浮毛玻璃提示框。

#### 油墨序列色与印刷纹理词典

所有多系列图表必须仅从现有 5 个会计印泥语义色衍生，并通过 SVG `<pattern>` 纹理叠加区分同色系或相邻系列（每个 SVG 组件内的 `<pattern id="...">` 必须带实例前缀，避免同页多个图表 ID 冲突）：

| 语义角色            | 填充色 / 描边色 Token                                       | 默认纹理                                               | 典型用途                                         |
| ------------------- | ----------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------ |
| 收入 / 正向 / 储蓄  | `--semantic-positive`（松绿）                               | 实心或淡松绿底（`--semantic-positive-soft`）           | 收入柱、桑基收入侧与净储蓄节点、正向面积         |
| 支出 / 消费热度     | `--text-primary`（碳墨）配 `--semantic-warning`（赭石）强调 | 45° 碳墨斜线纹（`hatch-45`）配 `1px` 碳墨描边          | 支出柱、桑基支出节点、热力日历、Treemap 支出块   |
| 资产 / 下钻焦点     | `--accent-primary`（复写蓝）                                | 实心细框或 `-45°` 复写蓝斜线纹（`hatch-neg45-accent`） | 资产堆叠面积、Treemap 资产块、汇率曲线、悬停高亮 |
| 负债 / 赤字 / 缺口  | `--semantic-negative`（朱砂红）                             | 稀疏交叉网纹（`crosshatch-negative`）配 `1px` 朱砂描边 | 负向负债堆叠、桑基储蓄动用（赤字）、未定价警示   |
| 辅助分类 / 次级维度 | `--text-secondary` / `--text-muted`（石墨/铅笔灰）          | 水平细纹（`lines-h`）或点阵纹（`dots`）                | 堆叠面积第 3+ 分类、未来“其他”排期、参考基线     |

#### 通用绘图仪语法

- **画布容器（`ChartFrame`）**：放在棉纸主报表内（`bg-paper`），区块之间用 `border-b border-dashed border-border` 分隔；标题行左侧用 `10px` 大写粗体 `Courier Prime`（`tracking-[0.06em]`），右侧放方角 `1.5px` 分段控制器或印刷图例。
- **坐标轴与网格**：水平辅助线用 `1px`、`var(--border-default)`、`stroke-dasharray="2 3"`；零基线用 `1px` 实线 `var(--border-strong)`；刻度标签统一 `Courier Prime` `12px` `.num`（禁止在 `< 12px` 刻度上使用 `Special Elite`）。
- **几何与标记**：所有柱体、Treemap 矩形、热力日历格子、桑基节点均用直角 `rx="0"`；折线主线宽 `1.75px`，数据点用 `5×5` 或 `6×6` 直角棉纸空心方框（`fill="var(--bg-paper)"` + `stroke-width="1.5"`），仅悬停或断言点实心高亮。
- **热敏凭条检查器（`ChartTooltip`）**：统一使用 L2 凭条材质（`bg-slip border border-border-strong border-t-2 border-t-ink rounded-[3px] shadow-md`），经 `@floating-ui/dom` 定位并自动防裁切。内容自上而下为：标题与日期/周期、`Special Elite` 折算金额、以 `.slip-dots` 对齐的原生多币种明细列表、以及条件显示的估值审计印章。
- **估值降级视觉语言**：所有金额图元必须忠实反映 `ValuationStatus`：
  - `stale`：图形保持绘制，描边切虚线（`stroke-dasharray="3 2"`），Tooltip 与标题区盖赭石 `STALE` 方角虚线印。
  - `partial`：绘制已折算部分，Tooltip 明确列出 `EXCLUDING: <CCY>` 并盖赭石 `PARTIAL` 印，不隐瞒未定价币种。
  - `unvalued`：严禁强行画成 `0`；以空槽/淡边框留白呈现，并在 Tooltip 与图例中盖朱砂 `UNVALUED` 印。
- **动效与键盘无障碍**：悬停高亮、Tab 切换、Treemap 下钻、点击筛选钻取一律 `0ms` 即时响应；所有可交互图元必须支持 `tabindex="0"`、`role="button"`、`aria-label` 与 `Enter`/`Space` 激活，遵守 `prefers-reduced-motion`。

#### Analytics 分析报表页（`G R`）

Analytics 为第 4 个顶层页面，位于 `bg-desk` 台面之上，主体为最大宽 `1260px` 的棉纸账簿报告（`.ledger-spine bg-paper border border-border rounded-[3px]`），与全局 `FilterBar` 实时联动。页首提供 4 枚文件夹索引式子页签，切换子页签时按需懒加载对应后端聚合，不影响其他页面性能：

1. **Cashflow（资金流向与收支）**：
   - 上半区为 **资金流向桑基图（Sankey）**：左列 `Income` 源账户 → 中枢汇总柱（赤字时自动补充朱砂色 `Savings Drawdown` 输入；存在退款冲正或组合舍入差额时自动补充 `adjustment:cashflow` 平衡节点）→ 右列 `Expenses` 分类与松绿色 `Net Savings` 沉淀；支持 `Depth: 1 | 2 | 3` 切换，流带默认透明度 `0.24`，悬停某节点或流带时高亮关联链路（`opacity: 0.62`）并暗化无关流带（`opacity: 0.1`），点击分类节点直接钻取对应流水。
   - 下半区为 **长周期月度收支与储蓄率组合图**：保留实心松绿收入柱 + 45° 碳墨斜线支出柱，右轴叠加复写蓝/赭石储蓄率折线（`Savings Rate %`），支持 `6M | 1Y | 3Y | ALL` 窗口，点击月份柱筛选该月。
2. **Breakdown（层级结构与币种敞口）**：
   - 顶部提供 `Expenses | Assets | Liabilities | Income` 四类切换器。
   - 左侧为主区 **可下钻层级矩形树图（Interactive Treemap）**：`d3-hierarchy` squarified 布局，`1.5px` 棉纸缝隙分隔直角块，顶部带路径面包屑（如 `Expenses / Food / Dining`）；面积足够时块内直接印刷分类名、折算额与占比，狭小块自动隐藏文字交由凭条 Tooltip 展示；点击父分类原地缩放下钻，点击叶子节点钻取流水或单账户对账单。
   - 右侧附 **多币种敞口印带与明细表（Currency Exposure）**：100% 堆叠直角色带 + 按原币和展示币种双列对齐的占比明细，直接反映多币种账本的货币集中度。
3. **Net Worth（资产负债演进）**：
   - 顶部支持 `6M | 1Y | 3Y | ALL` 时间跨度与 `Category | Currency | Owner` 分组切换（`Owner` 仅在工作区开启 `owner_mode` 时出现）；图表上方配紧凑的期初/期末对比结总条（双下划线结总，展示区间净变化与涨跌幅）。
   - 主图为 **资产负债双向堆叠面积 + 净资产折线图**：零基线以上按分组堆叠正资产（复写蓝、松绿、碳墨及对应斜线/点阵纹理），零基线以下堆叠负负债（朱砂交叉网纹），顶层绘制 `2px` 碳墨 `Net Worth` 主折线配空心方节点。
4. **Activity & Projects（活动热力、专题与未来排期）**：
   - **年度消费热力日历（Calendar Heatmap）**：年份切换器 + 53 周 × 7 天直角碳墨/赭石 5 档浓度方格，顶部对齐月份标，点击单日直接筛到当日流水。
   - **维度专题拆解（Projects / Tags / Payees）**：切换三维度排行；Project 视图同时标出毛支出与扣除 `rf-` 退款后的净支出，点选单个项目展开其内部支出分类与累计支出曲线。
   - **未来已排期现金流（Upcoming Commitments）**：汇总 `date > effectiveAsOfDate` 的未来 6/12 个月已录入支出，按分期（`inst-`，复写蓝）、重复交易（`rep-`，碳墨斜线）与其他未来交易（铅笔灰点阵）堆叠展示，点击未来月份可临时放开默认 `dateTo = today` 上限跳转查看该月排期流水。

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

- **窗口适配**：主设计尺寸为 `1360 × 860`，最小支持 `1024 × 640`。在 `1024px` 宽度下，顶栏与筛选栏不产生重叠或横向溢出；底部居中的 `NO.80 PRESS` 打票机收窄至 `396px`，纸面内容区独立滚动，在流水页联动时按视口自动让出左侧整列展示空间（超窄半屏下回退居中完整展示日列）。
- **键盘与焦点**：所有仅图标按钮必须带 `aria-label`；交互元素必须使用原生 `<button>` 或 `<a>`；焦点环采用 `focus-visible` 高对比复写蓝轮廓，禁止无替代地清除 `outline`。
- **对比度与缩放**：浅色和深色主题下正文油墨与纸面对比度均不低于 WCAG AA（`>= 4.5:1`），金额与主标题均高于 `7:1`。

## 设计护栏（Do / Don't）

- **Do**：`Special Elite` 只用在 `>= 12px` 的标题、日期、金额与主印章；`11px~13px` 细节一律用 `Courier Prime`。
- **Do**：POS 表单的非焦点分录折叠仅靠 CSS 隐藏视觉高度，输入控件始终留在 DOM 内以维持跨行键盘导航。
- **Do**：用实心松绿配 45° 碳墨斜线纹区分收支柱图，用 20 格热敏块替代常规圆角进度条。
- **Do**：在 `VirtualRegister` 中先仲裁悬停日列的纵向滚动余量，再把纵向滚轮映射为横向翻页。
- **Don't**：在普通流水凭条卡片上滥用锯齿边，锯齿边全站只留给 POS 出纸口与 FX 汇率长带。
- **Don't**：引入紫色、玻璃拟态、`background-clip: text`、倾斜旋转的贴纸效果或宽度大于 `1px` 的彩色侧边装饰条。
- **Don't**：在 `j/k`、`Cmd+K`、`=` 自动配平等高频键盘操作上加过渡动画。
- **Don't**：在切日期联动翻页时偷偷改写用户的全局 `FilterBar` 筛选条件。
- **Don't**：在中文文本上加负 `letter-spacing`，或在生产构建中请求外网字体 CDN。
