# 开发指南

先按[快速开始](./start)安装依赖。应用命令在仓库根目录执行。

## 复用 Vite 或构建 macOS 应用

如果 Vite 演示已经占用 1420 端口，在另一个终端用以下命令启动 Tauri，跳过第二次启动服务。

```sh
cargo tauri dev --config '{"build":{"beforeDevCommand":""}}'
```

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

在拉取请求中描述行为变化与验证结果。修改文档时同步编辑中英文 Markdown 文件，单独构建并预览网站。

```sh
cd docs
bun install --frozen-lockfile
bun run build
bun run preview
```
