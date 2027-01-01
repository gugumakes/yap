<h1 align="center">
  <img src="assets/yap-wordmark.png" alt="YAP · Yet Another Penny" width="360">
</h1>

[English](README.md) | **简体中文** · [使用手册](https://yap.gugumakes.com/zh/)

YAP 是一款本地多币种复式记账桌面应用。账本以 TOML 纯文本保存在自己的电脑上，每月一个流水文件。分层账户和余额核对的设计借鉴了 [Beancount](https://github.com/beancount/beancount)。

**目录** · [主要功能](#主要功能) · [从源码运行](#从源码运行) · [许可证](#许可证) · [致谢](#致谢)

## 主要功能

- **界面语言。** 点击侧栏 Git 下方的「设置」，在「语言（Language）」中选择简体中文、English 或跟随系统。偏好保存在本机，切换账本后仍然生效。
- **交易录入。** 在表单中新增或修改交易，每行一条分录。一笔付款可以拆到多个账户，也可以涉及多种货币。保存时，YAP 会逐币种检查借贷是否平衡。
- **分期、重复交易和退款。** 自动拆分本金、生成每期日期，并可单列利息。房租等固定支出可以按周期批量生成。全额或部分退款都可以关联回原消费。
- **多币种预算。** 每个周期开始时按币种自动为信封分配资金，支持手动调拨和概览页缺口提醒。可将外币付款拆到不同预算项，确认前预览核销和退款对预留的影响。
- **高速筛选。** 按账户、项目、标签、交易对手和日期组合筛选流水，例如查出某次旅行中付给同一家酒店的所有款项。各笔交易保留原币金额，账户余额可按指定日期折算为展示币种。
- **类 Vim 快捷键。** 按 `/` 搜索，按 `j` 或 `k` 在流水间移动，按 `e` 编辑选中的交易。按 `?` 查看全部快捷键。
- **Git 备份。** 保存本地提交，或与自己的私有远程仓库同步。详见[备份与同步](https://yap.gugumakes.com/zh/workspace.html)。
- **本地存储。** 录入、修改和查询都可离线完成。每月的流水文件可以用文本编辑器打开，复制工作区目录即可备份。手动更新汇率时，应用会向报价服务发送展示币种代码，交易明细留在本机。

## 从源码运行

<a id="quick-start"></a>

<a id="desktop"></a>

YAP 使用 [Native Shell](https://nsh.dev/) 和进程内的 Rust 账本。安装 [Bun](https://bun.sh/)、[Rust](https://rustup.rs/) 和 [NSH 平台依赖](https://nsh.dev/docs/installation) 后，在仓库根目录运行以下命令。

```sh
bun install --frozen-lockfile
bun run dev
```

点击侧栏 Git 下方的「设置」，选择「切换工作区」。选中含有 `workspace.toml` 的目录即可打开已有账本，选中空目录则会新建账本。YAP 会记住上次选择的目录。设置 `YAP_WORKSPACE` 可以覆盖本次启动的目录。

如需体验[示例账本](tests/fixtures/sample)，在 POSIX 终端运行以下命令，打开临时副本。

```sh
sample="$(mktemp -d)"
cp -R tests/fixtures/sample/. "$sample/"
YAP_WORKSPACE="$sample" bun run preview
```

测试、性能基准和桌面打包步骤见[开发指南](docs/zh/development.md)。

## 屏幕截图

![概览中的净资产、现金流和汇率](assets/screenshot-dashboard-zh-CN.png)
![已平衡的 35 元午餐交易](assets/screenshot-create-zh-CN.png)

## 许可证

YAP 源代码采用 [Apache License 2.0](LICENSE)。

应用图标、浏览器标签页图标和文字标志单独授权。分发 YAP 原版时可以保留这些标识。衍生产品须使用自己的图标和文字标志。

## 致谢

Logo 由 [@gugucoolsxy-git](https://github.com/gugucoolsxy-git) 设计。

内置字体包括 Special Elite（Apache 2.0）和 Courier Prime（SIL 开放字体许可证 1.1）。

本项目在开发过程中使用了 Google Gemini 和 OpenAI ChatGPT 辅助。
