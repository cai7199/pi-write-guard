# write-guard

用于解决 pi 偶发性直接 `write` 覆盖已有文件的毛病。

落地的规矩：覆盖已有文件之前，先在本会话里把它从头读到尾。

模型凭记忆或摘要直接 `write` 一个没读过的文件，内容一丢就找不回。这个扩展把"整文件覆盖"改成"先完整读一遍"。

## 装

```powershell
pi install git:github.com/cai7199/pi-write-guard
```

装完即生效，不需要配置。

## 它拦什么

一次 `write` 要同时命中下面五条才会被拦：

1. 目标**已存在**——新文件直接放行
2. 文件**非空**
3. 不是本会话自己刚写下、且写完没被外人动过的
4. 本会话对它的读取**没有盖住全文**
5. 读完之后文件身份（`size + mtime`）**没变**——变了就当没读过

拦住时只回一句：

```text
Read the whole file before overwriting it.
```

不解释、不给建议。要放行有两条路：整篇读一遍，或者 `/write-guard allow <path>`。

## "读全了"怎么算

`read` 每次成功都会记一条行区间：

- 不带 `offset` / `limit` → 一条覆盖 `1..EOF`
- 带 `limit` 且后面还有内容 → `read` 的正文末尾会留一句 `[N more lines in file. Use offset=X to continue.]`，记 `offset .. offset+limit-1`
- 带 `limit` 但没有那句话 → 这一段就到文件末尾了，记 `offset .. EOF`

把这些区间合并，看是否连续盖住整个文件。**不读文件、不数行、没有大小上限**——判据全在 `read` 自己的回执里。

## 自己写过的文件

`write` 成功之后，文件进"自有"账。下次再写它，只要 `size/mtime` 没变就免读——那内容本来就是我自己放的。

一旦写完被外部动过（shell 重定向、格式化钩子、别的工具），这笔账作废，要求重读；而重读一次全文就能把它洗掉、恢复放行。

## `edit` 为什么不管

`edit` 的 `oldText` 必须与磁盘逐字相同，写错当场失败——能改的只能是它报得出的文本，报得出来就说明它手里确实有那段内容。不存在 `write` 那种"凭印象整个覆盖"的通道。

但 `edit` 仍会在放行前记一笔"编辑前身份"：只有编辑前那份内容本会话确实掌握，免读资格才顺延到编辑后的新内容；不掌握就作废，免得一次"只知道片段"的编辑把整个文件洗白。

## 命令

| 命令 | 作用 |
|---|---|
| `/write-guard status` | 看当前开关与本会话的账本计数 |
| `/write-guard allow <path>` | 本会话对这个路径豁免（重建构建产物之类） |
| `/write-guard off` | 本会话关门禁；换会话自动回到文件值 |
| `/write-guard forget` | 清掉本会话的读取与豁免记录 |
| `/write-guard reload` | 重读 `src/write-guard.json` |

## 配置

`src/write-guard.json`，两个键：

| 键 | 含义 |
|---|---|
| `schema` | 版本标记，只做标识，不改变行为 |
| `enabled` | 总开关，默认 `true` |

装在包里、随装即用。想临时关掉用 `/write-guard off`，别改文件——`pi update --extensions` 会把它盖回去。

## 已知盲区

- bash / PowerShell 里的重定向、`Set-Content` 不走 `write` 工具，这里看不见
- `office-docx` 这类扩展自己的写工具也不叫 `write` / `edit`，它有自己的"先读再改"账本，两套账不互通
- 只防**误伤**（模型凭记忆覆盖），不防恶意代码
