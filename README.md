# write-guard

解决 Pi 在未读取文件的情况下直接用 `write` 覆盖已有内容的问题。

规则：覆盖已有文件之前，必须在本会话中完整读取该文件。

模型若凭记忆或摘要直接 `write` 一个未读取过的文件，原内容将被覆盖且无法恢复。本扩展把"整文件覆盖"限制为"必须先完整读取"。

## 安装

```powershell
pi install git:github.com/cai7199/pi-write-guard
```

安装后立即生效，无需配置。

## 拦截条件

一次 `write` 必须同时满足以下五个条件才会被拦截：

1. 目标文件**已存在**（新文件直接放行）
2. 文件**非空**
3. 文件不是本会话刚写入、且写入后未被外部修改的
4. 本会话对该文件的读取**未覆盖全文**
5. 读取完成后文件内容未变（当前磁盘文件的 **SHA-256** 与读取时哈希一致；变化则视为未读取）

内容身份只认 SHA-256，不设大小阈值、不降级回 `size + mtime`。只 `touch` mtime 而内容不变的仍放行；大小和 mtime 相同但内容不同的修改也会被发现。

拦截时仅返回：

```text
Read the whole file before overwriting it.
```

不提供解释或建议。放行方式有两种：完整读取一次，或执行 `/write-guard allow <path>`。

## "完整读取"的判定

每次成功的 `read` 都会记录一个行区间：

- 不带 `offset` / `limit`：记录 `1..EOF`
- 带 `limit` 且文件仍有剩余内容：`read` 输出末尾包含 `[N more lines in file. Use offset=X to continue.]`，记录 `offset .. offset+limit-1`
- 带 `limit` 但没有该提示：该段已到文件末尾，记录 `offset .. EOF`

合并这些区间后，检查是否连续覆盖整个文件。**不读取文件内容、不统计行数、不设大小上限**：判定完全依赖 `read` 自身的返回信息。

## 本会话写入的文件

`write` 成功后，文件进入"本会话自有"记录。再次写入时，只要内容 SHA-256 与写入时一致即可免读，因为内容由本会话写入。

若写入后文件被外部修改（shell 重定向、格式化钩子或其他工具），该记录失效，需重新读取；重新完整读取一次即可恢复。

## `edit` 的处理方式

`edit` 的 `oldText` 必须与磁盘内容逐字一致，不匹配会立即失败。因此 `edit` 只能修改它能够准确报告的文本，不存在 `write` 那种凭印象整体覆盖的路径。

但 `edit` 仍会在放行前记录"编辑前哈希"：只有编辑前的内容在本会话中确实被掌握，免读资格才会延续到编辑后的内容；否则失效，避免一次仅了解片段的编辑使整个文件被视为已读。

只认原生 `read` 工具的读取结果（含通过 codemode 嵌套调用的同名工具）；`powershell` 的 `Get-Content` 等 shell 读取不建立读取凭证。

## 命令

| 命令 | 作用 |
|---|---|
| `/write-guard status` | 查看当前开关与本会话的记录计数 |
| `/write-guard allow <path>` | 在本会话中豁免该路径（例如重建构建产物） |
| `/write-guard off` | 在本会话中关闭拦截；切换会话后恢复配置文件中的值 |
| `/write-guard forget` | 清除本会话的读取与豁免记录 |
| `/write-guard reload` | 重新读取 `src/write-guard.json` |

## 配置

`src/write-guard.json` 包含两个键：

| 键 | 含义 |
|---|---|
| `schema` | 版本标记，仅作标识，不改变行为 |
| `enabled` | 总开关，默认 `true` |

配置随包安装、开箱即用。临时关闭请使用 `/write-guard off`，不要修改文件：`pi update --extensions` 会覆盖该文件。

## 已知限制

- bash / PowerShell 的重定向与 `Set-Content` 不经过 `write` 工具，本扩展无法感知（它们改了内容只会让后续受保护 `write` 的哈希比对失败）；`Get-Content` 等 shell 读取也不算读过
- 哈希校验只覆盖 `tool_call` 放行那一刻；放行到真正写盘之间的并发竞态仍需锁或 CAS，扩展钩子无法消除
- `office-docx` 等扩展自带的写入工具不经过 `write` / `edit`，使用独立的"先读后改"记录，两套记录不互通
- 仅防止**误覆盖**（模型凭记忆写入），不防范恶意代码
