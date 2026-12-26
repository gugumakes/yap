# 开发指南

先按[快速开始](./start)安装依赖。应用命令在仓库根目录执行。

## 启动桌面应用

Tauri 会在 1420 端口启动 [Native Shell](https://nsh.dev/) 开发服务，通过 Web 渲染器显示界面，并连接 Rust 工作区服务。

```sh
cargo tauri dev
```

如果已经在 1420 端口运行了本地演示，可以先按 `Ctrl+C` 停止演示，再运行上面的命令。

::: details 保留正在运行的 NSH 服务
在另一个终端执行以下命令。它仅在本次启动时清空 `beforeDevCommand`，让 Tauri 复用现有的 NSH 服务，避免端口冲突。

```sh
cargo tauri dev --config '{"build":{"beforeDevCommand":""}}'
```
:::

## 开发前端

运行 `bun run dev` 可启动浏览器演示。首次运行时，启动脚本会在 PATH 中查找 NSH 0.11.1。若未找到，则下载官方命令行工具和 Web 渲染器，校验后安装到 `.nsh/tools`。解压需要 `tar`。运行 `bun run verify:nsh` 可检查类型、测试并打包。运行 `bun run test:nsh:web` 可在无界面的 Chromium 上测试相同场景。再用 `bun run preview` 预览 `dist/YAP` 中的文件。

运行 `bun run dev:native` 可使用原生桌面控件预览同一套 TSX 界面。Linux 需要 GTK 4.14 及以上和 glibc 2.39 及以上版本。运行 `bun run nsh test nsh --target linux --headless` 可测试 GTK 渲染。两种独立预览都使用内存中的示例数据。要保存真实账本，请使用 Tauri。

原有的 Svelte 界面可用 `bun run dev:classic` 启动，用 `bun run build:classic` 构建到 `dist/svelte`。

## 构建 macOS 应用

在 macOS 上，运行 `cargo tauri build --bundles app` 仅生成应用，打开 `target/release/bundle/macos/YAP.app`。若需要配置中的全部安装包，运行 `cargo tauri build`。

## 源码结构

| 目录 | 职责 |
| --- | --- |
| `nsh` | NSH 页面、通用控件、图表和交互测试 |
| `src/state` | 通过 `#yap-runtime` 在两套界面间共享的账本状态 |
| `src/features` | 共用的表单逻辑与原有 Svelte 页面 |
| `src/lib/i18n` | 共用的界面翻译，NSH 新增文案在 `nsh/zh-CN.json` |
| `src/api/mockBackend.ts` | 内存演示 |
| `src-tauri` | 桌面命令、Git 与汇率 |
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
