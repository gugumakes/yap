# 开发指南

先完成[快速开始](./start)中的安装步骤。在仓库根目录运行应用命令。启动脚本使用 NSH 0.12.0，缺少对应版本时会下载官方发行包，校验后用 `tar` 解压到 `.nsh/tools`。

## 运行与测试

`bun run dev` 启动桌面应用并开启热重载。`bun run preview` 直接启动桌面应用。验证工作区写入、迁移或文件监听时，请使用临时目录或[复制示例账本](./start#sample)。

```sh
YAP_WORKSPACE="$(mktemp -d)/ledger" bun run dev
```

`verify` 执行静态检查、格式检查、NSH 类型检查和原生测试。`build` 将应用编译成 QuickJS 字节码。性能测试会生成分别含 1,000 笔和 10,000 笔交易的临时账本。

```sh
bun run verify
bun run build
YAP_WORKSPACE="$(mktemp -d)/ledger" cargo test --locked --workspace
bun run bench:frontend
```

## 生成 macOS 应用

在 Apple 芯片的 Mac 上运行以下命令，生成本地签名的应用并打开。发布流程还会生成 DMG 安装包。

```sh
bun run nsh package --target macos --arch arm64 --sign -
open .nsh/out/YAP.app
```

## 代码位置

| 路径 | 职责 |
| --- | --- |
| `nsh/App.tsx`、`nsh/ledgerStore.ts` | 界面、导航和工作区状态 |
| `nsh/zh-CN.json` | 简体中文翻译 |
| `nsh/api`、`ext/yap-native` | Rust 类型接口与工作区事件 |
| `crates/ledger-app` | 工作区会话、Git 和汇率 |
| `crates/ledger-core` | 记账规则与查询 |
| `crates/ledger-workspace` | TOML 文件、校验和读写 |
| `crates/ledger-cli` | 命令行工具 |

## 文档

同步修改中英文页面后，构建并预览文档站。

```sh
cd docs
bun install --frozen-lockfile
bun run build
bun run preview
```
