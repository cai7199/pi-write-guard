# Changelog

## [Unreleased]

### Changed

- 内容身份改为严格 SHA-256：不再用 `size + mtime` 判定内容是否变化（仅用于目标类型/空文件检查与哈希样本稳定核对）；同样大小且 mtime 相同的修改也会被发现，只 touch mtime 而内容不变则放行。
- 每次成功原生 `read` 都为整个文件算哈希并记录行区间；分段读取只有哈希一致才能合并。哈希失败保守拦截/作废。
- 只认原生 `read`/`write`/`edit` 工具事件；`powershell` 的 `Get-Content` 不算读取凭证。
- 哈希、路径解析（`pathKeyAsync` / `readPathAsync`）与账本记录均为异步，避免在工具热路径阻塞事件循环；账本仅驻留内存，不落盘。

## [0.1.2] — 2026-12-24

### Changed

- Path handling now matches Pi 1.11 built-in file tools: leading `@` and Unicode spaces (including U+3000) are preserved by `normalizeToolPath`; `readPath` tries the written spelling, then its AM/PM narrow-space, NFD, and curly-apostrophe variants, then the same variants with Unicode spaces normalized to ASCII spaces, without rewriting `cwd`.
- `textReadResult` also recognizes Pi 1.11's `Read image file <path> [mime]` notice, so image fallback text does not count as having read file content.

## [0.1.1] — 2026-12-04

### Changed

- Refusal reasons include the rejected path and the underlying OS error: `Cannot resolve "<path>": ...` and `Cannot stat "<path>": EACCES`, instead of a generic retry hint.

## [0.1.0] — 2026-12-02

首个公开版本。从 `pi-manager` 的本地实现整理出来，只去掉与本地仓库绑定的部分（共享库内联成 `src/lib/`）。

### Added

- `write` 门禁：目标已存在、非空、不是本会话刚写的、本会话没读全、读完后又变过——五条同时命中才拦。
- 行区间记账：`read` 的结果换算成 `{offset, end}`，合并后判断是否连续覆盖 `1..EOF`。
- `edit` 不拦，但记"编辑前身份"：只有编辑前那份内容掌握着，免读资格才顺延到新内容。
- `/write-guard` 命令：`status` / `on` / `off` / `allow <path>` / `forget` / `reload`。

### Notes

- **EOF 由 `read` 自己交代**：带了 `limit` 而后头还有内容时，正文末尾会有 `[N more lines in file. Use offset=X to continue.]`；没有这句就是读到了文件末尾。所以判"读全了没"不需要文件总行数，也就不需要读盘数行，更不需要一个大小上限——早期版本里的 `maxScanBytes` 与此配套的扫描分支因此删除。
- 配置就两个键，随包发布，不需要用户维护。
