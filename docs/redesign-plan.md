# YAP 前端纸墨账簿与 POS 打票机重构执行方案

本文档供独立执行 Agent 在实施前端重设计时读取与调用。视觉规范、色彩 Token、字体栈与交互定义以仓库根目录的 [DESIGN.md](../DESIGN.md) 为唯一准绳，项目边界与命令入口以 [AGENTS.md](../AGENTS.md) 为准。

## 改造范围与非目标

- **目标**：把当前 Svelte 5 前端改造为 [DESIGN.md](../DESIGN.md) 定义的纸墨账簿体系，并将流水页切换为常规横向按日分列账本，编辑或新建交易时从右侧滑出 POS 打票机联动工作台。
- **涉及规模**：约 24 个前端文件（超过 8 个文件，按 4 个独立可合并阶段推进），新增 3 个本地 `.woff2` 字体文件，**0 个 Rust / IPC / TOML 文件改动**。
- **明确非目标**：不改动 `crates/`、`src-tauri/`、`src/api/types.ts` 的任何接口或字段；不引入新的图表库、CSS 框架或外网字体请求；不删减现有快捷键、精确 `BigInt` 金额计算与 `owner_mode` 逻辑。
- **现行配置核对**：窗口默认 `1360 × 860`、最小 `1024 × 640`、`security.csp: null`（[tauri.conf.json](../src-tauri/tauri.conf.json)）；Oxfmt 规则为 2 空格、单引号、分号、行宽 100、`svelte: true`（[.oxfmtrc.json](../.oxfmtrc.json)）；Oxlint 为 `--deny-warnings`（[.oxlintrc.json](../.oxlintrc.json)）。

## 核心架构设计与难点方案

### 横向按日分列账本改造（`VirtualRegister.svelte` + `registerLayout.ts`）

当前流水页采用 `@tanstack/svelte-virtual` 的纵向按日块虚拟列表，每块内按 `maxCols (2/3/4/5)` 排布交易卡片。改造后保持分页（`REGISTER_VIEW_PAGE_SIZE = 1000`）与 200 行窗口懒加载不变，将主滚动容器切换为 **横向虚拟化日列**。

1. **虚拟化配置与固定列宽**：
   - 使用已安装的 `@tanstack/svelte-virtual` 原生横向模式：`createVirtualizer({ horizontal: true, count: blocks.length, estimateSize: () => stridePx, overscan: 2 })`。
   - 用列宽档位替代原有每行卡片数：`compact = 292px`、`standard = 324px`（默认）、`wide = 368px`，列间台面缝隙 `12px`，跨月分隔条固定 `28px` 宽。每个日列宽度确定后，展开单日内多腿交易卡片只会增加该列内部的纵向滚动高度，不会引起相邻列横向重排或抖动。
   - [registerLayout.ts](../src/features/register/registerLayout.ts) 演进：保留 `buildRegisterDayBlocks` 与 `findBlockIndexForRow`，新增：
     - `resolveDayColumnWidth(density: DayColumnDensity): number`
     - `buildHorizontalLedgerItems(blocks, draftDate, sortDirection)`：在相邻跨月日块间插入 `kind: 'month-divider'`（`28px`），并在 `draftDate` 落在当前页日期跨度内但当日无记录时，按 `sortDirection` 插入 `kind: 'draft-day'` 临时日列。
     - `findBlockIndexForDate(items, date: IsoDate): number`
2. **智能滚轮仲裁（竖向滚轮横向翻页，不吞掉高交易量日的纵向滚动）**：
   - 在横向滚动容器 `scrollEl` 上绑定非 passive 的 `wheel` 监听（组件卸载时清理）。
   - 仲裁顺序：
     1. 若 `Math.abs(e.deltaX) > Math.abs(e.deltaY)`（触控板原生双指横滑），直接 `return`，交给浏览器原生横向滚动。
     2. 若 `e.shiftKey` 或指针未命中任何 `[data-day-col-body]`（比如停在吸顶日眉或列间缝隙），调用 `e.preventDefault()` 并执行 `scrollEl.scrollLeft += e.deltaY`。
     3. 若指针命中某个日列内容区 `colEl` 且 `colEl.scrollHeight > colEl.clientHeight + 1`：判断该列在 `e.deltaY` 方向上是否还有滚动余量（向下时 `colEl.scrollTop + colEl.clientHeight < colEl.scrollHeight - 1`，向上时 `colEl.scrollTop > 1`）。有余量则直接 `return` 让列内自然纵向滚动；已到顶/底边界则 `e.preventDefault()` 并衔接为 `scrollEl.scrollLeft += e.deltaY`。
3. **键盘导航与 [App.svelte](../src/App.svelte) 对齐**：
   - `j` / `ArrowDown` 与 `k` / `ArrowUp` 保持调用 `ledger.moveSelection(1 / -1)`，在当前日列内上下移动并在列头列尾自然跨入相邻日列；`VirtualRegister` 监听 `selectionNavSeq` 后，同时横向把目标日列滚入视口并把目标卡片纵向滚入该列视口。
   - `ArrowRight` / `ArrowLeft` 在流水页新增日列级跳转（调用 `ledger.moveSelectionByDay(1 / -1)`，按当前视觉日块跳到相邻日列对应条目）；在 `SingleAccountView` 的表格态下仍保持原有 `moveSelection(1 / -1)`。

### 右侧停靠 POS 工作台与状态数据流

编辑或新建交易时，交易表单从居中遮罩 Modal 转为右侧停靠工作台 `NO.80 PRESS`；关闭时流水页恢复全宽横向按日分列视图。

```text
                       +-----------------------------------------------+
                       |                 App.svelte                    |
                       |  (TopNav + FilterBar + Split/Overlay Host)    |
                       +-----------+-----------------------+-----------+
                                   |                       |
                    reads/mutates  v                       v keyed by modal.seq
              +--------------------------------+   +-----------------------------------+
              |       LedgerStore (.svelte.ts) |<--|     TransactionFormModal.svelte   |
              |  + activeDraftDate: IsoDate    |   |     (NO.80 PRESS Docked Printer)  |
              |  + editingTxId: EntityId|null  |   |  - date change -> setDraftDate    |
              |  + lastPastedTx: {id,date,seq} |   |  - save ok -> markJustPasted      |
              |  + draftDatePreview (read-only)|   |  - unmount -> clearDraftSync      |
              +---------------+----------------+   +-----------------------------------+
                              | reactive reads (one-way, zero cycle)
                              v
              +--------------------------------+
              |    VirtualRegister.svelte      |
              |  - scrollToDate(draftDate)     |
              |  - detached ghost slot         |
              |  - out-of-filter Folio Preview |
              |  - slipLand paste feedback     |
              +--------------------------------+
```

**日期联动 3 态状态机（+0 新增 Rust IPC）**：

1. **状态 A（目标日在当前已加载项中）**：横向 `virtualizer.scrollToIndex(idx, { align: 'end' })` 使目标日列紧贴右侧打票机左边缘，高亮日眉；编辑态原凭条变为蓝色虚线留白槽，列尾显示 `⇢ 待贴入槽位`。
2. **状态 B（目标日在当前筛选与分页日期范围内，但当日无条目）**：通过 `buildHorizontalLedgerItems` 在对应时间位置插入 `draft-day` 临时日列并横向对齐至打票机左侧。
3. **状态 C（目标日被 `FilterBar` 筛选排除，或位于其他 1,000 行分页）**：禁止修改 `ledger.filter`。在 `LedgerStore` 中防抖 `120ms` 调用现有 `ledger.api.queryRegister({ filter: { ...EMPTY_REGISTER_FILTER, dateFrom: draftDate, dateTo: draftDate }, offset: 0, limit: 50, sortDirection: 'desc' })`（由单调 `previewGen` 防乱序），在左侧账本右边缘紧贴打票机固定渲染一列只读目标日活页预览列，标注「当前筛选/分页外，仅预览 YYYY-MM-DD」。

**非流水页打开交易表单的兼容策略**：在 Dashboard、Accounts 或 SingleAccountView 按 `⌘N` 或点击新建时，不强行切走 `activePage`（既保留用户当前报表上下文，也兼容 [ui.mount.test.ts](../src/features/ui.mount.test.ts) 在 Dashboard 页挂载表单的既有回归测试）。右侧以抽屉式 `NO.80 PRESS` 滑入，左侧覆盖 `bg-black/25` 暗幕，并在凭条顶部附一条紧凑的当日已有笔数预览与「在日记账本中打开」快捷按钮。

## 现有测试与 DOM 契约核对

执行改造前，必须区分 **不可修改的既有契约** 与 **因改为横向日列而同步更新的 2 处测试**（基线文件为 [ui.mount.test.ts](../src/features/ui.mount.test.ts) 与 [registerLayout.test.ts](../src/features/register/registerLayout.test.ts)）。

### 必须原样保留的契约

- **表单与分录编辑**：继续保留组件路径与导出名 `TransactionFormModal.svelte` 及全部 props，以便测试直接 `mount(TransactionFormModal)`。保留 `div[aria-label="Transaction Form"]`、`#tx-memo` 及 4 种英文 placeholder、`input[aria-label="Date year/month/day"]`、`[data-testid="date-weekday"]`、`input[aria-label="Posting N account/amount/currency/payee/memo"]`、`[data-testid="posting-expr-sum-N"]`、`[data-testid="tx-balance-status"]`，以及 `Exchange Mode`、`Equity:Trading:*`、`Save Transaction`、`Save Changes`、`Save Refund`、`Save & New`、`id ${editingId}` 文本。
- **焦点行展开 DOM 规则**：[PostingRowEditor.svelte](../src/features/entry-form/PostingRowEditor.svelte) 严禁用 `{#if isActive}` 卸载非焦点行的 `payee`、`tags`、`memo` 输入框。必须常驻 DOM，通过 CSS `grid-template-rows: 0fr` / `1fr` 折叠视觉高度，并在任意子输入框触发 `focusin` 时自动切换 `activeRowIdx` 展开该行，确保 `ArrowUp`/`ArrowDown` 跨行导航与 `querySelector` 测试全部通过。
- **命令面板不卸载草稿（P1.7）**：打开 `Cmd+K` 或 `?` 快捷键帮助时，右侧打票机保持挂载与草稿状态不丢失。
- **其余页面选择器**：完整保留 `top-nav`、`workspace-menu-trigger`、`workspace-popover`、`nav-dashboard/transactions/accounts`、`toolbar-diagnostics-trigger`、`diagnostics-popover`、`register-filter-bar`、`transactions-page`、`data-day-group`、`data-tx-card`、`data-posting-row`、`data-card-tags`、`data-card-project`、`data-owner-emoji`、`register-top-pager`、`register-pagination-bar`、`dashboard-overview`、`dashboard-pending-attention`、`fx-sync-btn`、`fx-sync-status`、`fx-quotes-table`、`fx-quote-row-*`、`accounts-page`（且正文禁止出现 `as of`）、`accounts-left-column`、`accounts-right-column`、`owner-subtabs`、`owner-tab-*`、`single-account-view`、`mn-pool-badge`、`balanced-journal-drawer`（含 `COMPLETE BALANCED JOURNAL`、`THIS`、`CO-LEG`、`Σ = 0.00 ✓`）、`posting-actions-modal` 与 `shortcuts-help-modal`。

### 因横向日列布局同步更新的 2 处测试（在 Phase 2 中随代码一起更新）

1. **列宽档位替代每行卡片数**：[ui.mount.test.ts:150-160](../src/features/ui.mount.test.ts#L150-L160) 原断言 `[aria-label="Max cards per row"] button`（`2/3/4/5`），随横向日列改为 `[aria-label="Day column width"] button`（`Compact / Standard / Wide`）；[registerLayout.test.ts](../src/features/register/registerLayout.test.ts) 中 `computeEffectiveColumns` 与 `estimateDayBlockHeight` 的单元测试替换为 `resolveDayColumnWidth`、`buildHorizontalLedgerItems`（含跨月分隔条与 `draft-day`）和 `findBlockIndexForDate` 测试。
2. **happy-dom 横向虚拟化视口宽度**：[ui.mount.test.ts:119-123](../src/features/ui.mount.test.ts#L119-L123) 原仅 stub 了 `HTMLDivElement.prototype.clientHeight = 600`；改为横向虚拟化后，该测试需同时 stub `clientWidth = 1200`（并在 `finally` 中恢复），以便 `@tanstack/svelte-virtual` 在无布局 DOM 环境下正常计算可视列。

## 四阶段独立可合并实施计划

每个阶段完成后，应用都保持视觉自洽、交互可用，且 `bun run verify && bun run build` 全绿。

### Phase 1：离线字体、纸墨 Token 与全局壳层

- **文件清单**：
  - 新增 `public/fonts/special-elite-latin-400.woff2`、`public/fonts/courier-prime-latin-400.woff2`、`public/fonts/courier-prime-latin-700.woff2`
  - 修改 [src/app.css](../src/app.css)、[index.html](../index.html)、[TopNav.svelte](../src/features/shell/TopNav.svelte)、[FilterBar.svelte](../src/features/register/FilterBar.svelte)、[DiagnosticsBanner.svelte](../src/features/overview/DiagnosticsBanner.svelte)、[ModalShell.svelte](../src/lib/components/ModalShell.svelte)、[LinkBadge.svelte](../src/lib/components/LinkBadge.svelte)、[TxStatusToggle.svelte](../src/lib/components/TxStatusToggle.svelte)、[PaginationBar.svelte](../src/lib/components/PaginationBar.svelte)
- **阶段产出**：全站切换为纸墨浅色与暗房碳纸深色主题、离线油墨打字机字体、文件夹索引顶栏、方角筛选栏与纸面弹窗底壳。

### Phase 2：横向按日分列账本、分类账与单账户视图

- **文件清单**：
  - [src/lib/ledger/account.ts](../src/lib/ledger/account.ts)（新增 `rootDotClass`，全站以 `5px` 墨点替换 `2.5px` 竖条）
  - [registerLayout.ts](../src/features/register/registerLayout.ts)、[registerLayout.test.ts](../src/features/register/registerLayout.test.ts)、[VirtualRegister.svelte](../src/features/register/VirtualRegister.svelte)、[App.svelte](../src/App.svelte)（新增日列级 `ArrowLeft`/`ArrowRight` 导航）、[ledger.svelte.ts](../src/state/ledger.svelte.ts)（新增 `moveSelectionByDay`）
  - [AccountsPage.svelte](../src/features/accounts/AccountsPage.svelte)、[AccountTreeNode.svelte](../src/features/accounts/AccountTreeNode.svelte)、[SingleAccountView.svelte](../src/features/accounts/SingleAccountView.svelte)、[AccountHeader.svelte](../src/features/accounts/AccountHeader.svelte)、[AccountKpiStrip.svelte](../src/features/accounts/AccountKpiStrip.svelte)、[AccountChartBand.svelte](../src/features/accounts/AccountChartBand.svelte)、[BalancedJournalDrawer.svelte](../src/features/accounts/BalancedJournalDrawer.svelte)
  - 同步更新 [ui.mount.test.ts](../src/features/ui.mount.test.ts) 中上述 2 处横向虚拟化/列宽档位断言，并补充滚轮仲裁单元测试。
- **阶段产出**：流水页完成横向按日分列布局与智能滚轮翻页；分类账书脊分栏、单账户绘图仪图表与复写蓝拆单抽屉全部换装。

### Phase 3：Dashboard 绘图仪图表与 FX 热敏长带

- **文件清单**：
  - [DashboardPage.svelte](../src/features/overview/DashboardPage.svelte)
- **阶段产出**：两栏纸面布局、双下划线结总、松绿实心 + 45° 碳墨斜线纹柱图、方形空心节点净资产折线、20 格热敏刻度条、底部锯齿 `FX QUOTE TAPE` 与 `Audit Stamps`。

### Phase 4：右侧停靠 POS 打票机联动、日期翻页与撕贴动效

- **文件清单**：
  - [ledger.svelte.ts](../src/state/ledger.svelte.ts)（新增 `activeDraftDate`、`editingTxId`、`lastPastedTx`、`draftDatePreview` 与防抖单日只读查询）
  - [App.svelte](../src/App.svelte)（在流水页编辑时切分左右分屏工作台；非流水页以右侧抽屉停靠）
  - [TransactionFormModal.svelte](../src/features/entry-form/TransactionFormModal.svelte)、[PostingRowEditor.svelte](../src/features/entry-form/PostingRowEditor.svelte)、[TxMetaStrip.svelte](../src/features/entry-form/TxMetaStrip.svelte)
  - [VirtualRegister.svelte](../src/features/register/VirtualRegister.svelte)、[registerLayout.ts](../src/features/register/registerLayout.ts)（接入 `draft-day` 临时日列、编辑留白槽、筛选外目标日只读预览列与 `slipLand` 落位动画）
  - 其余辅助弹窗墨点细节统一：[BalanceAssertionModal.svelte](../src/features/entry-form/BalanceAssertionModal.svelte)、[PostingActionsModal.svelte](../src/features/entry-form/PostingActionsModal.svelte)、[InstallmentPlanModal.svelte](../src/features/entry-form/InstallmentPlanModal.svelte)、[RepeatTransactionModal.svelte](../src/features/entry-form/RepeatTransactionModal.svelte)、[CommandPaletteModal.svelte](../src/features/command-palette/CommandPaletteModal.svelte)、[ShortcutsHelpModal.svelte](../src/features/shortcuts/ShortcutsHelpModal.svelte)
  - 补充回归测试（[ui.mount.test.ts](../src/features/ui.mount.test.ts) 与 [ledger.test.ts](../src/state/ledger.test.ts)）：改日期自动翻页、无记录日插入临时列、筛选外日期只读预览不改 `FilterBar`、焦点行 CSS 展开键盘跨行导航、`⇧⌘↵` 连续出票零阻塞。

## Simplicity Gate 与风险评估

- **最小方案对比**：最小改动是只替换 `app.css` 配色与字体并保留纵向卡片和居中 Modal，但无法实现横向日列翻阅、右侧弹出小票机以及改日期联动翻页。当前四阶段方案在 **+0 Rust 命令、+0 环境变量、+0 TOML Schema 字段、+0 新第三方包** 下完成全部目标。
- **防御层审计**：每个防护逻辑均对应真实故障点：`previewGen` 单调计数防快速改日期时的异步乱序回写；列内纵向滚动余量检测防单日 20+ 条交易无法下滑查看；`deltaX` 优先放行防 macOS 触控板双指横滑卡顿；焦点行常驻 DOM 防破坏 `ArrowUp`/`ArrowDown` 键盘流。不加多余抽象或通用动画框架。
- **最脆弱假设（Premise Collapse）**：
  - 假设 1：用户在单日内交易不多，整屏只需横向滚动。若单日有 15~30 笔交易，直接全局劫持 `deltaY` 会让用户看不到底部条目。通过列内纵向滚动优先、到边界后衔接横向平移以及 `Shift+Wheel` 强制横滑机制消除该风险。
  - 假设 2：目标编辑日期恰好在当前页已加载的日块中。若目标日在筛选外或另一分页，强行翻页会丢失筛选或触发全表扫描。通过保留 `FilterBar` 不动并展示单日只读 `queryRegister` 预览列消除该风险。
- **10× 规模与依赖检查**：10 万笔账本下单日预览按日期索引 `O(log N)` 返回（limit 50）；横向虚拟化只挂载可视的 4~7 个日列 DOM；字体文件全部本地打包，完全断网可用；全部为纯前端视图改造，回滚零数据风险。

## 分阶段 Agent 执行提示词

给独立 Agent 派发任一阶段任务时，要求其先通读 [DESIGN.md](../DESIGN.md)、[AGENTS.md](../AGENTS.md) 与本文档，再按对应提示词执行。

### Phase 1 执行提示词

> 先阅读 `DESIGN.md`、`AGENTS.md` 与 `docs/redesign-plan.md` 的 Phase 1。下载并提交 `Special Elite`（400）与 `Courier Prime`（400/700）的 Latin `.woff2` 到 `public/fonts/`；按 `DESIGN.md` 更新 `src/app.css` 的 `@font-face`、浅色棉纸（`#e2dcd0/#f6f2e7/#fcfaf3/#1c1916`）与深色暗房碳纸（`#11100f/#181715/#211f1c/#efe9dc`）Token、`@theme` 静态映射及 `.ink-display`/`.serrated-edge`/`.accounting-double-rule`/`.ledger-spine` 类；同步改造 `index.html`、`TopNav.svelte`（双框 `YAP` 印章 + 文件夹耳标页签）、`FilterBar.svelte`、`DiagnosticsBanner.svelte`、`ModalShell.svelte`、`LinkBadge.svelte`、`TxStatusToggle.svelte` 与 `PaginationBar.svelte`。保留所有 `data-testid` 与 `aria-label`，完成后运行 `bun run lint:fix && bun run format && bun run verify && bun run build`。

### Phase 2 执行提示词

> 先阅读 `DESIGN.md`、`AGENTS.md` 与 `docs/redesign-plan.md` 的「横向按日分列账本改造」及 Phase 2。在 `src/lib/ledger/account.ts` 增加 `rootDotClass`（`5px` 方形墨点）；重构 `registerLayout.ts` 与 `VirtualRegister.svelte` 为 `@tanstack/svelte-virtual` 横向虚拟化按日分列布局（列宽档位 `Compact 292px / Standard 324px / Wide 368px`、跨月分隔条、装订红边线与横格线、点线引导符凭条、虚线 EOD 印章、智能滚轮仲裁与日列级 `ArrowLeft`/`ArrowRight` 跳转，不展示 running/final balance）；同步换装 `AccountsPage.svelte`、`AccountTreeNode.svelte`、`SingleAccountView.svelte`、`AccountHeader.svelte`、`AccountKpiStrip.svelte`、`AccountChartBand.svelte`（45° 斜线纹柱图与 EOD 印点阶梯图）和 `BalancedJournalDrawer.svelte`。按 `docs/redesign-plan.md` 更新 `ui.mount.test.ts` 的 2 处横向虚拟化/列宽断言与 `registerLayout.test.ts`，完成后运行 `bun run lint:fix && bun run format && bun run verify`。

### Phase 3 执行提示词

> 先阅读 `DESIGN.md` 的 Dashboard 章节与 `docs/redesign-plan.md` 的 Phase 3。改造 `src/features/overview/DashboardPage.svelte` 为 `lg:grid-cols-[minmax(0,1.55fr)_300px]` 两栏布局：左侧棉纸报表实现双下划线净资产与月度流结总（净资产用 `Special Elite` `30px` + `--ink-bleed`）、SVG 绘图仪图表（实心松绿直角收入柱 + `<pattern id="ink-hatch">` 45° 碳墨斜线支出柱；净资产用 `6×6` 方形棉纸空心节点）、20 格热敏刻度块 Top Expenses/Assets；右侧实现带顶部碳黑线与底部 `.serrated-edge` 的 `FX QUOTE TAPE`（三列定宽右对齐、逾期标赭石 `STALE`，保留 `fx-quotes-table` 与 `fx-quote-row-*`）与 `Audit Stamps`。完成后运行 `bun run lint:fix && bun run format && bun run verify`。

### Phase 4 执行提示词

> 先阅读 `DESIGN.md` 的 POS 打票机章节与 `docs/redesign-plan.md` 的「右侧停靠 POS 工作台与状态数据流」及 Phase 4。在 `src/state/ledger.svelte.ts` 增加 `activeDraftDate`、`editingTxId`、`lastPastedTx` 与 `draftDatePreview`（防抖 `120ms` 复用 `queryRegister` 拉取筛选外单日只读上下文，绝不改写 `ledger.filter`）；在 `src/App.svelte` 实现流水页编辑时的左右分屏工作台（左 `minmax(0,1fr)` 横向账本 + 右 `436px`/`396px` `NO.80 PRESS` 停靠打票机）及非流水页右侧抽屉态；改造 `TransactionFormModal.svelte`、`PostingRowEditor.svelte`（双层分录 + CSS `grid-template-rows` 焦点行展开，输入控件常驻 DOM）、`TxMetaStrip.svelte`、复写蓝 `Equity:Trading:*` 区、底部条码与 `240ms` 非阻塞撕贴动效（`⇧⌘↵` 零等待）；在 `VirtualRegister.svelte` 与 `registerLayout.ts` 接入改日期横向紧贴对齐、`draft-day` 临时日列、编辑留白槽、筛选外只读预览列与 `slipLand` 动效；统一其余辅助弹窗的 `5px` 墨点样式。补齐 `ui.mount.test.ts` 与 `ledger.test.ts` 回归测试，完成后运行 `bun run lint:fix && bun run format && bun run verify && bun run build`。

## 验收与手工 QA 检查表

- **自动化命令**：每阶段及全部完成后执行 `bun run lint:fix && bun run format && bun run verify && bun run build`，必须零警告、零错误通过。
- **窗口与主题**：在 `1024 × 640` 最小窗口和 `1360 × 860` 默认窗口下，分别切换浅色棉纸与深色暗房碳纸，确认无顶栏挤压、无文字溢出、`FX QUOTE TAPE` 小数点对齐、断网时本地字体正常加载。
- **横向日列滚轮与导航**：
  - 鼠标在 2 笔交易的日列上上下滚轮 -> 账本平稳左右移动。
  - 鼠标在 15+ 笔交易的高密度日列上上下滚轮 -> 先在列内纵向看完全部条目，到顶/底后衔接横向翻页；按住 `Shift` 滚轮直接横向移动。
  - macOS 触控板双指左右滑 -> 原生顺滑横滚，不反向卡顿。
  - 键盘 `j`/`k` 列内及跨列连续移动，`ArrowLeft`/`ArrowRight` 按日列横向切换。
- **右侧 POS 联动与复杂交易**：
  - 常规浏览流水页时右侧无打票机；按 `e`/`a`/`⌘N` 或双击凭条后右侧滑出 `NO.80 PRESS`，目标日列自动滑到打票机紧邻左侧，原凭条变为蓝色虚线留白槽。
  - 修改打票机日期：有记录日自动滑到该列；无记录日临时插入空白日列；筛选外或未来日期在打票机旁弹出只读目标日活页且不改动 `FilterBar`。
  - 按 `⌘↵` 提交播放 `240ms` 横向撕贴动效；按 `⇧⌘↵` 连续出票无输入阻塞；开启系统减弱动效后全部动效关闭。
  - 输入 `22.3 + 22.4` 显示 `= 44.70`；输入 `-100 USD` 与 `720.50 CNY` 按 `=` 自动切换 Exchange 并展示复写蓝 `Equity:Trading:*`；键盘 `ArrowUp`/`ArrowDown` 可直接进入任意行的 `payee`/`tags`/`memo` 并自动展开焦点行；打开 `Cmd+K` / `?` 不丢失未保存草稿；中文 IME 组合回车不误触提交。
