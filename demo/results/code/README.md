# summarize.py — CSV 营收按 region 汇总

纯 Python 标准库实现的命令行工具：读取 CSV，按 `region` 汇总 `revenue`，按营收从高到低输出。默认输出对齐表格，`--json` 输出 JSON 文档。

## 文件

| 文件 | 说明 |
| --- | --- |
| `outputs/summarize.py` | 主程序（可执行，`#!/usr/bin/env python3`） |
| `outputs/example.csv` | 示例数据：4 个 region、10 行记录，含 `date/channel/orders` 等会被忽略的附加列 |
| `outputs/README.md` | 本文档 |

## 用法

```bash
python3 outputs/summarize.py <CSV 路径> [--top N] [--json]
```

- `CSV`：必填，营收 CSV 文件路径。
- `--top N`：可选，只显示营收最高的 N 个 region，N 必须是正整数。
- `--json`：可选，输出 JSON 文档（替代默认的表格），便于管道/脚本消费。

```bash
# 全部 region（表格）
python3 outputs/summarize.py outputs/example.csv

# 只看营收最高的 2 个 region
python3 outputs/summarize.py outputs/example.csv --top 2

# JSON 输出
python3 outputs/summarize.py outputs/example.csv --json
python3 outputs/summarize.py outputs/example.csv --json --top 2

# 查看帮助
python3 outputs/summarize.py --help
```

## 输入格式

CSV 必须有表头，且包含 `region` 与 `revenue` 两列（列名大小写不敏感、可带首尾空格），其余列一律忽略。

```csv
date,region,channel,orders,revenue
2024-01-05,APAC,direct,412,125000.50
```

解析规则：

- 金额用 `decimal.Decimal` 累加，不使用浮点数，避免 `0.1 + 0.2` 之类的精度误差；输出统一保留两位小数（四舍五入）。
- 容错 `$ € £ ¥ ￥` 货币符号、`,` 千分位、`(12.30)` 会计负数写法、`1 234.56` 空格写法。
- 文件按 `utf-8-sig` 读取，带 BOM 的 Excel 导出文件可直接使用。
- 空行跳过；`region` 为空、`revenue` 为空或不是数字、行字段缺失时报错并指明行号。

## 输出

stdout 输出对齐的两列表格，按营收降序；营收相同时按 region 名称升序，保证结果稳定。

```
region    revenue
------  ---------
APAC    215520.75
AMER    198100.75
EMEA    186790.10
LATAM    23150.00
```

当 `--top N` 截断了结果时，会在 stderr 追加一行提示 `note: showing top N of M regions`，stdout 保持干净（表格和 JSON 两种模式都是如此）。

## JSON 输出（--json）

`--json` 时 stdout 输出一个 JSON 对象（2 空格缩进，`ensure_ascii=False`，非 ASCII 区域名不转义）：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `total_regions` | number | CSV 中去重后的 region 总数 |
| `shown_regions` | number | 本次实际输出的 region 数量（`--top` 截断时小于 `total_regions`） |
| `regions` | array | 营收降序排列的区域列表，元素为 `{"region": string, "revenue": number}` |

```json
{
  "total_regions": 4,
  "shown_regions": 4,
  "regions": [
    {
      "region": "APAC",
      "revenue": 215520.75
    },
    {
      "region": "AMER",
      "revenue": 198100.75
    },
    {
      "region": "EMEA",
      "revenue": 186790.1
    },
    {
      "region": "LATAM",
      "revenue": 23150.0
    }
  ]
}
```

说明：`revenue` 是 JSON 数字，数值与表格一致；JSON 数字不保留末尾的零，所以表格里的 `186790.10` 在 JSON 中写作 `186790.1`，`23150.00` 写作 `23150.0`，数值等价。求和本身仍使用 `decimal.Decimal` 精确计算，只在序列化为 JSON 数字时转成 float。

## 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `1` | 数据错误：文件不存在、缺列、金额非法、无数据行等 |
| `2` | 用法错误：`--top` 取值非法（非整数、非正数）、缺少 CSV 路径等 |

## 实测记录（容器内真实执行）

环境：Python 3.11.2，工作目录 `/data/sessions/47cd6211-af31-428f-ac7c-6f6ce1a22d87/workspace`。

### 正常用例

```console
$ python3 outputs/summarize.py outputs/example.csv ; echo "exit=$?"
region    revenue
------  ---------
APAC    215520.75
AMER    198100.75
EMEA    186790.10
LATAM    23150.00
exit=0
```

`--top 2`：

```console
$ python3 outputs/summarize.py outputs/example.csv --top 2 ; echo "exit=$?"
region    revenue
------  ---------
APAC    215520.75
AMER    198100.75
exit=0
# stderr: note: showing top 2 of 4 regions
```

### JSON 用例

```console
$ python3 outputs/summarize.py outputs/example.csv --json ; echo "exit=$?"
{
  "total_regions": 4,
  "shown_regions": 4,
  "regions": [
    {
      "region": "APAC",
      "revenue": 215520.75
    },
    {
      "region": "AMER",
      "revenue": 198100.75
    },
    {
      "region": "EMEA",
      "revenue": 186790.1
    },
    {
      "region": "LATAM",
      "revenue": 23150.0
    }
  ]
}
exit=0
```

`--json --top 2`（退出码仍为 `0`，stderr 提示 `note: showing top 2 of 4 regions`）：

```json
{
  "total_regions": 4,
  "shown_regions": 2,
  "regions": [
    {
      "region": "APAC",
      "revenue": 215520.75
    },
    {
      "region": "AMER",
      "revenue": 198100.75
    }
  ]
}
```

该输出已用 `python3 -m json.tool` 与 `json.load()` 校验为合法 JSON，且 `regions` 按 `revenue` 降序。

### 无效 `--top` 用例

```console
$ python3 outputs/summarize.py outputs/example.csv --top 0 ; echo "exit=$?"
usage: summarize.py [-h] [--top N] CSV
summarize.py: error: argument --top: value must be a positive integer, got 0
exit=2
```

其余非法取值表现一致（退出码 `2`，stdout 为空，错误信息写到 stderr）：

| 命令 | stderr 关键信息 | 退出码 |
| --- | --- | --- |
| `--top 0` | `value must be a positive integer, got 0` | 2 |
| `--top -1` | `value must be a positive integer, got -1` | 2 |
| `--top abc` | `invalid int value: 'abc'` | 2 |
| `--top 2.5` | `invalid int value: '2.5'` | 2 |

### 其他已验证的错误路径

| 输入 | stderr | 退出码 |
| --- | --- | --- |
| 文件不存在 | `error: file not found: outputs/missing.csv` | 1 |
| 缺 `revenue` 列 | `error: ...: missing required column(s): revenue (header found: 'date', 'region')` | 1 |
| 金额非数字（第 3 行） | `error: row 3: cannot parse revenue 'abc' as a number` | 1 |
| 只有表头无数据行 | `error: no data rows found in the CSV file` | 1 |

## 设计说明

- 仅使用标准库：`argparse`、`csv`、`decimal`、`json`、`pathlib`、`sys`。
- `--json` 与表格模式共用同一份汇总结果，只影响渲染方式，排序、错误处理、退出码完全一致。
- 排序键为 `(-revenue, region)`，避免同营收时输出顺序抖动。
- `--top N` 超过 region 总数时不做特殊处理，正常输出全部 region。
