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

## 构建 macOS 应用

在 macOS 上，运行 `cargo tauri build --bundles app` 仅生成应用，打开 `target/release/bundle/macos/YAP.app`。若需要配置中的全部安装包，运行 `cargo tauri build`。

## 源码结构

| 目录 | 职责 |
| --- | --- |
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
