# 快速开始

先在[主页试用示例账本](./#demo)，无需安装。可以跟着[午餐示例](./transactions)记一笔账。刷新或重置后修改会清空。

已经打开桌面应用？直接跳到[创建账本](#workspace)。

## 在本地运行演示

如果需要在本机运行源码，请先安装 [Bun](https://bun.sh/) 和 Git，并确认 `tar` 命令可用。首次运行时可能会从 GitHub 官方发布页下载 NSH。

```sh
git clone https://github.com/gugumakes/yap.git
cd yap
bun install --frozen-lockfile
bun run dev
```

打开 `http://localhost:1420`，试试[午餐记账示例](./transactions)。刷新页面就能重新开始。需要长期保留的数据请用桌面应用记录。

## 运行桌面应用

安装 [Rust 和 Tauri 2 平台开发依赖](https://v2.tauri.app/start/prerequisites/)。若演示仍在运行，先用 `Ctrl+C` 停止它，释放 1420 端口。完成上面的依赖安装后，在同一个仓库目录运行以下命令。

```sh
cargo install tauri-cli --version '^2' --locked
cargo tauri dev
```

首次编译 Rust 依赖可能需要几分钟。如需生成 macOS 应用或复用正在运行的演示服务，请参阅[开发指南](./development)。

## 创建或打开账本 {#workspace}

1. 打开「设置」，选择「切换工作区」。
2. 选一个空目录新建账本，或选择包含 `workspace.toml` 的文件夹打开已有账本。建议把账本放在应用源码目录之外。
3. 核对工作区名称后[记下第一笔交易](./transactions)。退出并重新打开 YAP，确认它记住了这个目录。

首次启动时，YAP 默认使用应用数据目录下的工作区。启动时设置 `YAP_WORKSPACE` 会覆盖本次打开的目录。移动账本前请先[备份整个文件夹](./workspace)。
