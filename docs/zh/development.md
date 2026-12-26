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

## 对比前端

默认的浏览器演示、文档演示和 Tauri 应用使用 Svelte。运行 `bun run dev:nsh` 可在 1420 端口启动 [Native Shell](https://nsh.dev/) 版本。先关闭同端口的 Vite 服务。首次运行会查找 NSH 0.11.1。若未找到，脚本会下载官方命令行工具和 Web 渲染器，校验后通过 `tar` 解压到 `.nsh/tools`。

运行 `bun run verify:nsh` 可检查类型、测试并构建 NSH 版本。运行 `bun run preview:nsh` 可预览 `dist/YAP`，Svelte 构建产物位于 `dist/svelte`。直接用 `file://` 打开打包目录下的 `index.html` 会触发浏览器的跨域限制。

启动 Tauri 时可加上 `--config src-tauri/tauri.nsh.conf.json` 试用 NSH 的 Web 渲染器。运行 `bun run dev:native` 可用原生桌面控件预览示例账本，需先安装[平台依赖](https://nsh.dev/docs/installation)。

设置 `CHROME_BIN` 为 Chrome 或 Chromium 的可执行文件路径，再用 Node.js 22.14+ 和 Bun 运行 `bun run bench:frontend`。脚本会构建两个生产版本，在相同的示例账本、日期和窗口大小下交替测试 30 轮。原始数据和汇总保存在 `dist/frontend-benchmark.json`。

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
