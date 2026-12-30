# TOML 文件

桌面工作区由一个文件夹里的纯文本文件组成。打开账本时，选择包含 `workspace.toml` 的目录。部分文件只在使用相应功能或录入某个期间的数据后出现。

## 目录速查

| 路径 | 内容 |
| --- | --- |
| `workspace.toml` | 展示与格式版本设置 |
| `accounts.toml` | 账户声明 |
| `journals/YYYY-MM.toml` | 每月流水 |
| `prices/YYYY.toml` | 年度汇率 |
| `metadata/projects.toml` | 项目 |
| `metadata/tags.toml` | 标签 |
| `budgets/envelopes.toml` | 信封和预算设置 |
| `budgets/allocations/YYYY.toml` | 年度资金分配 |
| `budgets/settlements/YYYY.toml` | 付款分摊、估值和退款关联 |

YAP 通过文件名识别流水和报价。年份保留四位，月份保留两位，例如 `journals/2026-03.toml`。

## 每月流水缓存

TOML 文件保存完整账本。以可写方式打开工作区时，YAP 按文件内容校验每月流水，并在 `.ledger-state/cache/` 中复用解析结果。保存和撤销时无需更新缓存。下次打开时，YAP 会重新解析变更的月份，自动重建缺失或损坏的缓存。

缓存包含未加密的交易数据，建议将该目录排除在同步和备份之外。关闭应用后可安全删除这个缓存目录。

## 工作区配置示例

```toml
schema_version = 1
display_currency = "CNY"
display_precision = 2
fx_stale_days = 7
```

这里的报表以人民币展示，保留两位小数，汇率过期阈值为七天。显示精度不会改写原始分录金额。修改已有文件时请保留其他设置。

## 查看交易原文

在临时工作区创建一笔练习交易。关闭应用，用文本编辑器打开当月流水，搜索交易备注，查看各条分录。若要试改，请在副本上操作，保留编号与精确的十进制字符串，重新打开后检查诊断信息。[恢复账本](./workspace)时请一起恢复关联文件。
