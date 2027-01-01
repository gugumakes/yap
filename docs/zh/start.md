# 快速开始

已经打开 YAP？直接跳到[创建或打开账本](#workspace)。

## 从源码启动

安装 Git、[Bun](https://bun.sh/)、[Rust](https://rustup.rs/) 和 [Native Shell 平台依赖](https://nsh.dev/docs/installation)。首次启动会编译 Rust 依赖，可能需要几分钟。

```sh
git clone https://github.com/gugumakes/yap.git
cd yap
bun install --frozen-lockfile
bun run dev
```

## 体验示例账本 {#sample}

退出 YAP，在仓库根目录的 POSIX 终端运行以下命令。YAP 会打开一份独立副本，练习时的修改只会写入这个临时目录。

```sh
sample="$(mktemp -d)"
cp -R tests/fixtures/sample/. "$sample/"
YAP_WORKSPACE="$sample" bun run preview
```

将查看日期设为 `2026-11-30`，试试[记录一顿午餐](./transactions)。重新执行这组命令即可换用一份新副本。要继续使用自己的账本，退出后运行 `bun run dev`。

## 创建或打开账本 {#workspace}

1. 点击侧栏 Git 下方的「设置」，选择「切换工作区」。
2. 选一个空目录新建账本，或选择包含 `workspace.toml` 的文件夹打开已有账本。建议把账本放在应用源码目录之外。
3. 核对工作区名称后[记下第一笔交易](./transactions)。退出并重新打开 YAP，确认它记住了这个目录。

首次启动时，YAP 默认使用应用数据目录下的工作区。启动时设置 `YAP_WORKSPACE` 会覆盖本次打开的目录。移动账本前请先[备份整个文件夹](./workspace)。
