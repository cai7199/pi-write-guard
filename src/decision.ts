// write-guard 的纯判定层：读过的行区间、掌握程度、拦还是不拦。
//
// 这里**不含任何会话状态、不碰 I/O**——`ledger.ts` 要回查「这次 read 是否让本会话掌握了它」，
// 若这些谓词留在 index.ts，ledger → index → ledger 就成了循环依赖（ESM 下能跑，但任何一次
// 打包/加载顺序变化都可能炸，而且看不出炸在哪）。所以它们是独立的第一层。
/** 一次成功 read 覆盖的行区间；end 为 null 表示“从 offset 一直读到文件末尾”。 */
export type ReadRecord = { offset: number; end: number | null; size: number; mtimeMs: number };
export type Identity = { size: number; mtimeMs: number };

export function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
	const sorted = ranges.filter(([start, end]) => end >= start).sort((a, b) => a[0] - b[0]);
	const merged: Array<[number, number]> = [];
	for (const [start, end] of sorted) {
		const last = merged[merged.length - 1];
		if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
		else merged.push([start, end]);
	}
	return merged;
}

/** 1..total 里没被覆盖的区间。 */
export function missingRanges(covered: Array<[number, number]>, total: number): Array<[number, number]> {
	if (total <= 0) return [];
	const gaps: Array<[number, number]> = [];
	let cursor = 1;
	for (const [start, end] of mergeRanges(covered)) {
		if (start > cursor) gaps.push([cursor, Math.min(start - 1, total)]);
		cursor = Math.max(cursor, end + 1);
		if (cursor > total) break;
	}
	if (cursor <= total) gaps.push([cursor, total]);
	return gaps;
}

/** 只采信“读取时的文件身份与当前一致”的记录，再换算成覆盖区间。 */
export function coverageGaps(records: ReadRecord[], total: number, id: Identity): Array<[number, number]> {
	const fresh = records.filter(record => record.size === id.size && record.mtimeMs === id.mtimeMs);
	if (fresh.length === 0) return total > 0 ? [[1, total]] : [];
	const ranges = fresh.map<[number, number]>(record => [
		Math.min(record.offset, total),
		Math.min(record.end ?? total, total),
	]);
	return missingRanges(ranges, total);
}

export function staleOnly(records: ReadRecord[], id: Identity): boolean {
	return records.length > 0 && !records.some(record => record.size === id.size && record.mtimeMs === id.mtimeMs);
}

/**
 * 本会话是否掌握了该身份下的完整内容：身份匹配的记录合并后能从第 1 行连续盖到 EOF。
 * 分段读也算整读：每段的 EOF 信号来自 read 的返回（请求 N 行只拿到更少 → 这一段到末尾了），
 * 所以不需要知道文件总行数，也就不需要把文件读一遍。
 */
export function hasFullRead(records: ReadRecord[], id: Identity): boolean {
	const fresh = records.filter(record => record.size === id.size && record.mtimeMs === id.mtimeMs);
	if (fresh.length === 0) return false;
	if (fresh.some(record => record.offset <= 1 && record.end === null)) return true;
	const merged = mergeRanges(fresh.map(record => [record.offset, record.end ?? Number.POSITIVE_INFINITY] as [number, number]));
	const head = merged[0];
	return head !== undefined && head[0] <= 1 && merged.length === 1 && head[1] === Number.POSITIVE_INFINITY;
}

/**
 * 本会话是否掌握该文件在身份 `id` 时刻的完整内容：整读过它，或那份内容就是本会话写下的。
 * edit 之后免读资格能不能顺延，就看这条。
 */
export function knowsContent(records: ReadRecord[], written: Identity | undefined, id: Identity): boolean {
	if (hasFullRead(records, id)) return true;
	return written !== undefined && written.size === id.size && written.mtimeMs === id.mtimeMs;
}

export function textReadResult(content: unknown): boolean {
	if (!Array.isArray(content) || content.length !== 1) return false;
	const block = content[0] as { type?: unknown; text?: unknown } | null;
	// 首行既认 1.10 的 `Read image file [mime]`，也认 1.11 带路径的 `Read image file <path> [mime]`；
	// 图片回落到文本块一律不算“读过正文”。
	return block?.type === "text" && typeof block.text === "string" &&
		!/^Read image file .*\[[^\]\r\n]+\](?:\r?\n|$)/.test(block.text);
}

/**
 * 这一读是不是“后面还有”。
 *
 * 用户给了 limit 但文件没到底时，pi 不在 details 里说话，而是在正文末尾拼一句
 * `[N more lines in file. Use offset=X to continue.]`（`dist/core/tools/read.js:266-273`）。
 * **没这句话就意味着读到了文件末尾**——这就是判 EOF 的信号，不需要知道文件总行数，
 * 也就不需要把文件读一遍（那种做法要上限，而实际上限挡不住任何真实的“分段整读”）。
 */
export function textReadContinues(content: unknown): boolean {
	if (!Array.isArray(content) || content.length !== 1) return false;
	const block = content[0] as { type?: unknown; text?: unknown } | null;
	return block?.type === "text" && typeof block.text === "string" && /Use offset=\d+ to continue\./.test(block.text);
}

// ── 判定 ──

export type Decision =
	| { block: false }
	| { block: true; reason: string };

export type GateInput = {
	display: string;
	size: number;
	gaps?: Array<[number, number]>;
	stale?: boolean;
	/** 本会话写过它，但写完被外部改过（size/mtime 变了）。 */
	ownedChanged?: boolean;
	/** 本会话对它一条读取记录都没有（不是“只读了片段”）。 */
	neverRead?: boolean;
	error?: string;
	/** 拦住时用这一句代替默认文案。 */
	reason?: string;
};

/** 拦住时只说这一句（细节只进调试日志，不把提示词写成教科书）。 */
export const BLOCK_REASON = "Read the whole file before overwriting it.";

export function decision(input: GateInput): Decision {
	const blocked =
		Boolean(input.error || input.stale || input.ownedChanged || input.neverRead) ||
		(input.gaps?.length ?? 0) > 0;
	return blocked ? { block: true, reason: input.reason ?? BLOCK_REASON } : { block: false };
}
