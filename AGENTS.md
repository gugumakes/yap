# YAP（Yet Another Penny）项目指南

YAP 是本地多币种复式记账桌面应用。用户工作区的 TOML 文件保存账本，Rust 将记录编译成可查询的内存 `Ledger`。Svelte 5 工作台经 Tauri 2 IPC 访问同一个工作区管理器，命令行也复用 Rust 账本规则。产品说明见 [English](README.md) 和 [简体中文](README.zh-CN.md)。

## 按任务找入口

| 任务 | 先读哪里 | 负责的边界 |
| --- | --- | --- |
| 金额、复式规则、查询和估值 | [ledger-core](crates/ledger-core/src/lib.rs) | 纯 Rust，无文件 I/O。`decimal.rs` 管金额与表达式，`model.rs` 管实体，`ledger.rs` 和 [batch.rs](crates/ledger-core/src/ledger/batch.rs) 编译与修改账本，`index.rs` 管索引，`display.rs` 管展示符号与估值。 |
| 多币种预算 | [预算规则](BUDGET.md)、[求值器](crates/ledger-core/src/budget.rs)、[付款归属](crates/ledger-core/src/budget/activity.rs)、[核销](crates/ledger-core/src/budget/resolution.rs) | 资金池按币种扣正预留。演示端在 [budget.ts](src/lib/ledger/budget.ts) 和 [budgetSettlement.ts](src/lib/ledger/budgetSettlement.ts) 复现规则。两端共用 [测试数据](tests/fixtures/budget-settlement.json)。 |
| 持久化、外部编辑、历史 | [WorkspaceManager](crates/ledger-workspace/src/manager.rs)、[codec.rs](crates/ledger-workspace/src/codec.rs) | manager 协调加载、写入、重载和撤销。codec 负责受管文件解析、迁移及规范化输出，[writer.rs](crates/ledger-workspace/src/writer.rs) 执行磁盘写入计划。 |
| 桌面 IPC | [宿主入口](src-tauri/src/lib.rs)、[commands.rs](src-tauri/src/commands.rs)、[mapper.rs](src-tauri/src/mapper.rs) | `AppState` 持有 manager、watcher、事件订阅和 dashboard 缓存。命令读写 manager，mapper 构造概览、流水分页和补全目录。 |
| 工作台与状态 | [App.svelte](src/App.svelte)、[LedgerStore](src/state/ledger.svelte.ts)、[client.ts](src/api/client.ts)、[src/lib/ledger/](src/lib/ledger/account.ts) | App 管全局快捷键、页面和弹窗，store 管全局筛选、快照及分页，`src/lib/ledger/` 放纯领域规则（账户展示、币种汇总、关联链接与自动配平）。桌面使用 IPC，单独运行 Vite 按需懒加载内存中的 [DemoLedgerBackend](src/api/mockBackend.ts)。 |
| 命令行与基准 | [ledger-cli](crates/ledger-cli/src/lib.rs) | 二进制名为 `ledger`。`check` 和 `balances` 只读打开账本。`bench` 生成合成工作区，测量冷加载、筛选、增量修改和磁盘提交。 |

## 工作区与文件格式

桌面端启动时依次检查非空的 `YAP_WORKSPACE`（兼容 `MONEY_WORKSPACE`）、应用配置目录中 `last-workspace.json` 记住的绝对路径和默认目录。上次选择的账本不可访问时提示原因并回退。首次使用时默认打开 `app.yap.ledger/workspace`（相对于平台数据目录）；升级时若新位置没有账本而旧默认位置有账本，则继续使用原目录，取不到应用数据目录时回退到当前目录下的 `workspace`。首次初始化写入 CNY 配置和预置账户。验证工作区写入、迁移或监听时，使用临时目录。

左上角工作区菜单的 `switch_workspace` 打开系统目录选择器。[桌面工作区](src-tauri/src/desktop_workspace.rs) 在独占切换期间打开目标、启动监听、原子保存偏好并替换整个 `AppState`。普通 IPC 在本次调用内共享读取当前工作区，切换后 WebView 重新加载，将前端请求、缓存、筛选和选中行一起重置。

| 工作区文件 | 内容与兼容性 |
| --- | --- |
| `workspace.toml` | Schema 版本、展示币种、精度、汇率过期天数，以及可选的 `owner_mode` 和 `[owner_emojis]`。旧配置省略 `owner_mode` 时按 `false` 读取。 |
| `accounts.toml`、`metadata/projects.toml`、`metadata/tags.toml` | 账户及可选的项目、标签目录。项目以名称引用。加载旧账本时，codec 将旧项目 slug 映射到名称，可写加载会重写受影响的流水和项目文件。 |
| `journals/YYYY-MM.toml` | 按业务日期分月存放交易和余额断言。日期是 TOML 原生日期，实体 ID 是整数，金额和分录表达式是字符串。分录可以带 `links`，磁盘中存储的标识不带界面的 `^` 前缀。 |
| `budgets/envelopes.toml`、`budgets/allocations/YYYY.toml`、`budgets/settlements/YYYY.toml` | 预算配置、普通分配、按生效日分年的确认版本。核销引用持久交易 ID、业务分录序号和来源摘要。 |
| `prices/YYYY.toml` | 按年存放展示用汇率和可选 `source`。 |
| `.ledger-state/app.lock` | 可写 manager 生命周期内持有的进程间独占锁。 |

分片由规范文件名自动发现。可写加载会按记录日期迁移放错分片的记录。冲突副本产生警告，余额只取受管文件。改格式时一并验证旧数据读取、规范输出、再打开和只读检查。[schema.rs](crates/ledger-workspace/src/schema.rs) · [工作区集成测试](tests/workspace_integration.rs)

## 记账规则与索引

- **金额。** `ExactDecimal` 使用 `i128` 尾数，最多 18 位小数，运算检查溢出。`PostingAmount` 保存有序加减项及精确合计。录入 `22.3 + 22.4` 后，余额取合计，重开表单仍可查看表达式。前端表单、自动配平和展示共用 [BigInt 金额工具](src/lib/decimal.ts)。
- **交易。** 每笔交易至少两条分录，逐币种合计为零。兑换交易使用系统保留的 `Equity:Trading:<CCY>` 分录。项目属于交易，交易对手和关联链接属于分录，有效标签是交易标签与分录标签的并集。
- **身份与顺序。** 持久化 `EntityId` 上限为 `2^53 - 1`。`TxIdx`、`PostingIdx` 和 intern 后的名称编号只在当前内存账本中使用。核心事件按 `(date, kind_order, id)` 排序，同日依次为开户、交易、日终断言、销户。流水表在同日同类中另按 `seq.unwrap_or(0)` 和 ID 排序。日终断言不符会留下结果和诊断，账本仍可修正，CLI 的 `check` 会返回失败。
- **内存查询。** 交易修改采用追加槽位和 tombstone，业务读取使用 `live_transactions()`、`transaction_by_id()` 或过滤失效槽位的索引。`raw_transactions()` 包含旧槽位。Roaring 位图支持多维筛选，账户树的 Euler 区间用于子树汇总，月末检查点用于截至日余额。[Ledger](crates/ledger-core/src/ledger.rs) · [索引](crates/ledger-core/src/index.rs)
- **金额展示。** 资产、费用沿用原始符号，负债、权益、收入翻转符号；净资产按原始资产加原始负债计算。展示换汇只使用截至查询日的报价，区分 `Complete / Stale / Partial / Unvalued`。折算与展示舍入只影响视图。[display.rs](crates/ledger-core/src/display.rs)

## 一次交易修改如何落盘

1. 单笔交易由表单走 `saveTransaction → upsert_transaction → save_transaction`。桌面命令将带 ID 的修改分派给 `update_transaction`，删除过的 ID 会返回错误。批量入口 `create_transactions_batch` 可以同时更新一笔已存在的来源交易并创建多笔新交易。单笔增删改和批量最终汇入 manager 的 `write_transactions`。
2. manager 持有 `io_lock`，在读锁下分配 ID、准备兑换分录、确定受影响的月份和缺少的目录项。通常走 `prepare_transaction_batch` 生成与当前账本修订绑定的一次性 `PreparedChange`。若交易引入新账户或新项目，改为构造并验证完整候选账本。仅新增标签时可沿用增量路径。目录文件和各月流水进入同一份 `WritePlan`。余额断言有独立的 `prepare_delta` 路径。
3. 释放状态读锁后，writer 校验路径及 SHA-256 前置条件，按文件临时写入、原子替换并同步目录。多文件中途失败会尽力回滚；跨分片写入没有整体崩溃原子性。磁盘失败时不能发布候选账本、递增版本或增加撤销项。[atomic.rs](crates/ledger-workspace/src/atomic.rs)
4. 写入成功后，`publish_transactions` 在状态写锁下调用 `commit_prepared`，或替换为已验证的候选账本，再更新文件哈希、诊断和快照版本。替换账本时递增 `ledger_generation`。一次批量提交产生一个历史项和一次快照发布，`io_lock` 覆盖准备到发布的全过程。

**撤销与重做。** 交易历史保存原始交易、目录变化、可用的槽位和可逆文件补丁。同代且有槽位时用 `prepare_toggle_transaction_batch`；重载后根据记录重新准备批量修改，需要时重建账本。磁盘回放先核对来源哈希，再按补丁恢复原始字节。元数据和报价另有各自的历史类型。[undo.rs](crates/ledger-workspace/src/undo.rs) · [journal_patch.rs](crates/ledger-workspace/src/writer/journal_patch.rs)

**外部编辑。** watcher 等事件静默后在同一把 `io_lock` 下比较文件哈希与冲突列表，过滤自身写入。重载成功则安装新账本。解析或结构校验失败时锁定修改，保留已有的最近有效账本（LKG）供读取。若首次打开即失败，界面仍可读取健康状态并请求重载。[watcher.rs](crates/ledger-workspace/src/watcher.rs)

## 桌面工作流与查询口径

- **页面与筛选。** [TopNav](src/features/shell/TopNav.svelte) 切换 Dashboard、Transactions 和 Accounts，三页共用 [FilterBar](src/features/register/FilterBar.svelte) 与 store。流水初始 `dateTo` 为今天，历史截至日限制结束日期。按关联链接查看整组交易时，`filterByLink` 可以临时清除今天的默认上限，显示未来的分期或重复记录。录入补全使用全局目录，流水筛选候选项由 `get_register_filter_options` 按上下文计算。
- **概览与账户树。** `get_overview` 和 `get_account_tree` 都接收全局筛选。桌面宿主的 `DashboardCache` 按快照版本、有效截至日及筛选条件复用聚合。账户、项目、标签等条件按匹配分录汇总；只有起止日期时走期间活动汇总；仅有截至日时可查询历史余额。改动图表或账户余额要核对这三种口径。[DashboardPage](src/features/overview/DashboardPage.svelte) · [mapper.rs](src-tauri/src/mapper.rs)
- **流水与单账户。** `query_register_page` 合并有效交易和断言，排序、分页后生成 DTO。选中账户子树时，逐笔余额按全部匹配交易正序从零累计，按币种计入符合分录条件的金额，再取当前页。全局流水每个显示页最多 1,000 行，按 200 行读取；虚拟列表按天分组。单账户对账单和资金流分析另见 [SingleAccountView](src/features/accounts/SingleAccountView.svelte) 和 [accountAnalysis.ts](src/features/accounts/accountAnalysis.ts)。
- **所有者展示。** `workspace.toml` 中的 `owner_mode` 控制账户所有者页签与分录名称的展示。开启后使用显式 emoji 配置和跨账户根类别出现的第二级路径识别所有者。关闭时后端摘要返回空 emoji 映射，前端按普通账户路径展示。存储和查询均使用完整账户名。[ownerTabs.ts](src/features/accounts/ownerTabs.ts) · [registerLayout.ts](src/features/register/registerLayout.ts)
- **退款、分期与重复。** 在流水表按 `r` 打开 [PostingActionsModal](src/features/entry-form/PostingActionsModal.svelte)。[postingActions.ts](src/features/entry-form/postingActions.ts) 在业务分录上建立或复用 `rf-`、`inst-`、`rep-` 链接。退款生成可编辑的反向草稿，分期精确拆分并验证本金，重复交易按选定日期一次生成。来源交易的链接和新交易一并提交，整组可一次撤销。调整金额、日历或关联规则时要覆盖跨月写入与重载。
- **汇率同步。** `sync_latest_fx_rates` 先读取工作区币种，再释放读锁请求以展示币种为基准的公开报价。主服务是 open.er-api.com，回退服务是 Frankfurter。缺报价的币种列为缺失。同步通过 `upsert_prices` 批量写入，重写年度分片时从磁盘保留其他报价的 `source`。单条 `upsert_price` 仍从编译态还原分片，`fx_rate_to_raw` 返回 `source: None`；改动这条路径时检查同年其他报价的来源。[fx_sync.rs](src-tauri/src/fx_sync.rs)
- **IPC 与异步刷新。** 改接口要同时检查命令注册、[Rust DTO](src-tauri/src/dto.rs)、[TypeScript 契约](src/api/types.ts)、客户端和演示后端。命令名用 snake_case，调用参数与 DTO 字段用 camelCase。`LedgerStore.init()` 先订阅 `ledger:snapshot-published` 和 `ledger:validity-changed` 再读取。保留按版本去重、丢弃迟到响应、独立处理健康事件及跨页版本一致性的行为。[状态回归测试](src/state/ledger.test.ts)

## 开发环境与验证

所有命令从仓库根目录运行。前端依赖用 `bun install --frozen-lockfile` 安装。`bun run dev` 单独启动 1420 端口的浏览器演示，编辑只保存在内存里。

**前端代码规范。** VS Code 和命令行共用仓库锁定的 Oxlint 和 Oxfmt 版本。Oxlint 检查 JS、TS 和 Svelte 组件的脚本，`svelte-check` 检查模板与类型。Oxfmt 启用 Svelte 文件格式化，按两空格缩进、单引号、分号和 100 列参考宽度排版。规则见 [Oxlint 配置](.oxlintrc.json) 和 [Oxfmt 配置](.oxfmtrc.json)。

用 VS Code 打开仓库根目录并安装[工作区推荐扩展](.vscode/extensions.json)，保存前端文件时会自动格式化并应用 Oxlint 可用的修复。Agent 修改前端后，运行 `bun run lint:fix` 修复可自动处理的问题，运行 `bun run format` 统一排版，提交前运行 `bun run verify` 检查全库前端基线。

**首次启动桌面端。** 需要 Rust、平台 WebView 开发依赖，以及单独安装的 Tauri 2 Cargo CLI。`cargo tauri` 通过 PATH 查找可执行文件 `cargo-tauri`。若提示 `no such command: tauri`，先用 `command -v cargo-tauri` 检查，再安装并验证。默认 Cargo 用户安装目录需在 PATH 内。[Tauri CLI 官方说明](https://v2.tauri.app/reference/cli/)

```sh
export PATH="$HOME/.cargo/bin:$PATH"
cargo install tauri-cli --version '^2' --locked
cargo tauri --version
bun install --frozen-lockfile
YAP_WORKSPACE="$(mktemp -d)" cargo tauri dev
```

[tauri.conf.json](src-tauri/tauri.conf.json) 的 `beforeDevCommand` 会自动运行 `bun run dev`。如果 1420 已运行**本仓库**的 Vite，可复用它：`cargo tauri dev --config '{"build":{"beforeDevCommand":""}}'`。需要保留账本时将 `YAP_WORKSPACE` 指向固定目录，或使用应用默认目录。

| 改动范围 | 验证入口 |
| --- | --- |
| 前端规范、类型、构建、测试 | `bun run verify` 依次运行 `lint`、`format:check`、`check` 和 `test`。生产前端构建用 `bun run build`。测试脚本会加载 happy-dom 和 Svelte 编译器。 |
| 表单、流水、账户、IPC | [分录操作测试](src/features/entry-form/postingActions.test.ts)、[UI 挂载测试](src/features/ui.mount.test.ts)、[流水布局](src/features/register/registerLayout.test.ts)、[账户分析](src/features/accounts/accountAnalysis.test.ts)、[所有者页签](src/features/accounts/ownerTabs.test.ts)、[IPC 契约](src/api/ipcContract.test.ts)。 |
| 核心规则与增量一致性 | `cargo test --locked -p ledger-core`，含对照全量重建的[属性测试](crates/ledger-core/tests/invariants_and_proptests.rs)。 |
| 磁盘写入与恢复 | `cargo test --locked -p ledger-workspace --test workspace_integration`，覆盖跨月批量、目录自动创建、精确字节回放、外部修改、迁移、报价来源和失败恢复。 |
| 桌面命令与完整 Rust 回归 | `cargo test --locked -p yap --lib`；全量运行 `cargo test --locked --workspace`，包含合成账本基准。 |
| 只读检查与性能测量 | `cargo run -p ledger-cli -- check <工作区路径> --json`、`cargo run -p ledger-cli -- balances <工作区路径> --as-of YYYY-MM-DD`、`cargo run --release -p ledger-cli -- bench --preset smoke`。 |
