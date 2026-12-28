# 开发指南

先按[快速开始](./start)安装依赖。应用命令在仓库根目录执行。

## 启动桌面应用

通常只需运行以下命令，Tauri 会自动启动 Vite。

```sh
cargo tauri dev
```

如果已经在 1420 端口运行了本地演示，可以先按 `Ctrl+C` 停止演示，再运行上面的命令。

::: details 保留正在运行的 Vite 服务
在另一个终端执行以下命令。它仅在本次启动时清空 `beforeDevCommand`，让 Tauri 复用现有的 Vite 服务，避免端口冲突。

```sh
cargo tauri dev --config '{"build":{"beforeDevCommand":""}}'
```
:::

## NSH 原生应用

浏览器演示、文档站和 Tauri 应用默认使用 Svelte。NSH 通过进程内的 Rust 模块读写本地账本。安装 Rust 和 [NSH 平台依赖](https://nsh.dev/docs/installation)后，启动脚本会查找 NSH 0.11.1，必要时下载并校验官方发行包，用 `tar` 解压到 `.nsh/tools`。

在 POSIX 终端运行 `YAP_WORKSPACE="$(mktemp -d)" bun run dev:nsh` 可用临时账本启动热重载。将 `dev:nsh` 换成 `dev:native` 可直接运行。省略环境变量时，应用会按照工作区偏好打开账本。

`bun run verify:nsh` 依次检查类型、运行测试并将 QuickJS 包构建到 `.nsh/out`。`bun run nsh bench` 在临时目录中测试 1,000 笔和 10,000 笔交易的账本，输出原生调用的计时结果。

## 构建 macOS 应用

在 macOS 上，运行 `cargo tauri build --bundles app` 仅生成应用，打开 `target/release/bundle/macos/YAP.app`。若需要配置中的全部安装包，运行 `cargo tauri build`。

## 源码结构

| 目录 | 职责 |
| --- | --- |
| `nsh` | Native Shell 页面、控件与交互测试 |
| `src/state` | 两个前端共用的账本状态 |
| `src/features` | Svelte 页面与表单 |
| `src/lib/i18n` | 界面翻译 |
| `src/api/mockBackend.ts` | 内存演示 |
| `src-tauri` | Tauri 命令和窗口配置 |
| `ext/yap-native` | NSH 原生模块与工作区事件 |
| `crates/ledger-app` | 共用的工作区会话、Git 与汇率 |
| `crates/ledger-core` | 记账规则与查询 |
| `crates/ledger-workspace` | TOML、校验与文件操作 |

## 参与贡献

验证工作区写入、迁移和文件监听时使用临时目录。安装 Tauri 所需依赖后，在 POSIX 终端执行与本次修改相关的检查。

```sh
bun run verify
bun run build
YAP_WORKSPACE="$(mktemp -d)" cargo test --locked --workspace
```

在拉取请求中描述行为变化与验证结果。修改文档时同步编辑中英文 Markdown 文件，从仓库根目录开始，构建并预览网站和内嵌演示。

```sh
bun install --frozen-lockfile
cd docs
bun install --frozen-lockfile
bun run build
bun run preview
```
