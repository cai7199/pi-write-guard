/**
 * ledger.ts — write-guard 的会话账本：行区间 / 自有 / allow / 编辑前哈希四张表，加 tool_result 的簿记。
 *
 * 内容身份只认 SHA-256：reads 的每条记录带读取时文件哈希，owned 存写后/编辑后的文件哈希。
 * 保留在 data 层的都是纯函数；只有 recordResult 需要异步算哈希（不阻塞 TUI），
 * 会话过滤与身份校验留在 index.ts 的 tool_result 接线里。
 * knowsContent / textReadResult 与记录类型住在 decision.ts——账本要用它们，
 * 但绝不能再从 index.ts 取：index → ledger → index 的环就是上一版留下的坑。
 */
import { pathKeyAsync } from "../lib/paths.ts";
import { readPathAsync, toolPath } from "../lib/tool-path.ts";
import { knowsContent, textReadContinues, textReadResult } from "./decision.ts";
import type { ReadRecord } from "./decision.ts";
import { hashFile } from "./hash.ts";

export type { ReadRecord };

// ── 运行时状态 ──
/** 进行中的 edit：tool_call 里登记的编辑前内容哈希，tool_result 按 toolCallId 取走。 */
export type PendingEdit = { key: string; absolute: string; beforeHash?: string; at: number };

/**
 * 编辑前哈希的保鲜期。
 *
 * `tool_result` 是正常的取走通道，但**被别的扩展在 tool_call 里拦下**的 edit（cc-safety-net 之类）
 * 宿主不会派发 tool_result，条目只能靠时间兜底——否则 64 条上限会拿它当“最旧的”挤掉还在飞的真条目。
 */
export const PENDING_EDIT_TTL_MS = 120_000;

export type SessionState = {
	reads: Map<string, ReadRecord[]>;
	/** 自己写过、或经自己 edit 顺延过的文件 → 最后一次掌握的内容 SHA-256；拿不到哈希的写入不入账。 */
	owned: Map<string, string>;
	/** 编辑前哈希按 toolCallId 配对；没被取走的最多留 64 条。 */
	pendingEdit: Map<string, PendingEdit>;
	allowed: Set<string>;
};

/**
 * 每个会话最多记多少个文件（reads / owned / allowed 三张表共用这一个上限）。
 * 与会话同寿的表都该有底：会话可以活一整天、跨几十个目录，不封顶就是只进不出。
 * 淘汰按“最久没动过”；被淘汰的代价只是守卫重新要求整读——失败方向是安全的那边。
 */
export const MAX_TRACKED_FILES = 512;

/** 记一条并把它挪到队尾；超上限丢最久没动过的（真 LRU，不是“最早第一次出现”）。 */
export function trackFile<V>(map: Map<string, V>, key: string, value: V): void {
	map.delete(key);
	map.set(key, value);
	if (map.size <= MAX_TRACKED_FILES) return;
	const oldest = map.keys().next();
	if (!oldest.done) map.delete(oldest.value);
}

/** Set 版（allow 的 key 没有值）：重复 allow 不改变顺序，满了丢最早那条。 */
export function trackAllowed(set: Set<string>, key: string): void {
	if (set.has(key)) return;
	set.add(key);
	if (set.size <= MAX_TRACKED_FILES) return;
	const oldest = set.values().next();
	if (!oldest.done) set.delete(oldest.value);
}

/** 记录进行中的 edit 的编辑前哈希；先清过期的，再按上限丢最旧的（只剩被拦或宿主没回报的残条）。 */
export function rememberEdit(
	state: SessionState,
	toolCallId: string,
	key: string,
	absolute: string,
	beforeHash: string | undefined,
	now = Date.now(),
): void {
	for (const [id, pending] of state.pendingEdit) {
		if (now - pending.at > PENDING_EDIT_TTL_MS) state.pendingEdit.delete(id);
	}
	state.pendingEdit.set(toolCallId, { key, absolute, beforeHash, at: now });
	if (state.pendingEdit.size > 64) {
		const oldest = state.pendingEdit.keys().next();
		if (!oldest.done) state.pendingEdit.delete(oldest.value);
	}
}

/** 取走一条编辑前哈希（取走即删），供 tool_result 判断免读资格能否顺延。 */
export function takeEdit(state: SessionState, toolCallId: string): PendingEdit | undefined {
	const pending = state.pendingEdit.get(toolCallId);
	if (pending) state.pendingEdit.delete(toolCallId);
	return pending;
}

type Truncation = {
	truncated?: unknown;
	truncatedBy?: unknown;
	outputLines?: unknown;
	totalLines?: unknown;
	firstLineExceedsLimit?: unknown;
};

/**
 * 把一次 read 换算成行区间。
 *
 * EOF 信号有两个来源：
 *   - 被上限截断（details.truncation.truncatedBy = lines/bytes）→ 只记到这一段末尾
 *   - 否则看正文末尾有没有 `Use offset=… to continue.`（`continues`）——没有就是读到底了
 * 所以“跳着读/分段读有没有盖到末尾”完全能从记录里推出来，不需要把文件读一遍。
 */
export function readRecord(
	input: { offset?: unknown; limit?: unknown },
	details: unknown,
	sha256: string,
	continues = false,
): ReadRecord | null {
	const rawOffset = Number(input.offset);
	const offset = Number.isFinite(rawOffset) && rawOffset >= 1 ? Math.trunc(rawOffset) : 1;
	const rawLimit = input.limit === undefined || input.limit === null ? undefined : Number(input.limit);
	const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : undefined;
	if (limit !== undefined && limit <= 0) return null;
	if (details !== undefined && details !== null) {
		if (typeof details !== "object" || Array.isArray(details) ||
			Object.keys(details).some((key) => key !== "truncation")) return null;
		const truncation = (details as { truncation?: Truncation }).truncation;
		if (truncation !== undefined) {
			if (!truncation || typeof truncation !== "object" || Array.isArray(truncation) ||
				truncation.firstLineExceedsLimit) return null;
			const { truncatedBy, outputLines } = truncation;
			if (truncatedBy !== "lines" && truncatedBy !== "bytes") return null;
			if (typeof outputLines !== "number" || !Number.isSafeInteger(outputLines) || outputLines <= 0) return null;
			return { offset, end: offset + outputLines - 1, sha256 };
		}
	}
	// 没有截断：正文里还有“Use offset=…”的，就是后面还有内容。
	if (limit !== undefined && continues) return { offset, end: offset + limit - 1, sha256 };
	return { offset, end: null, sha256 };
}

/**
 * tool_result 事件字段子集：宿主的事件类型没有经 lib/host.ts 再出口，
 * 按用到面立一份结构类型，窄面才好单测。
 */
type ToolResultEventLike = {
	toolName: string;
	toolCallId: string;
	isError?: boolean;
	input: Record<string, unknown>;
	content: unknown;
	details?: unknown;
};

/**
 * tool_result 簿记：write 成功后入自有账、edit 成功后顺延/作废免读、read 记行区间。
 * 只改传入的 state；路径解析用传入的 cwd，不认识宿主上下文。
 * 哈希失败时保守处理：不入账/清自有，等待下一次整读。全程吞掉 I/O 错误，绝不拒绝宿主钩子。
 */
export async function recordResult(state: SessionState, event: ToolResultEventLike, cwd: string): Promise<void> {
	// 不论成败都取走：失败的 edit 不该把半截状态留给后面的调用复用。
	const pending = event.toolName === "edit" ? takeEdit(state, event.toolCallId) : undefined;
	if (event.isError !== false) return;

	if (event.toolName === "write") {
		let key: string | undefined;
		try {
			const absolute = toolPath((event.input as { path?: unknown }).path, cwd);
			key = await pathKeyAsync(absolute);
			const sha256 = await hashFile(absolute);
			trackFile(state.owned, key, sha256);
		} catch {
			if (key) state.owned.delete(key);
		}
		return;
	}
	if (event.toolName === "edit") {
		if (!pending) return;
		try {
			if (!pending.beforeHash) {
				state.owned.delete(pending.key);
				return;
			}
			const afterHash = await hashFile(pending.absolute);
			// 编辑前那份内容确实掌握，编辑又是本会话亲手做的 → 新内容同样掌握，免读资格顺延；
			// 否则这次 edit 只是“动过一个自己不了解的文件”，下一次 write 必须先整读。
			if (knowsContent(state.reads.get(pending.key) ?? [], state.owned.get(pending.key), pending.beforeHash)) {
				trackFile(state.owned, pending.key, afterHash);
			} else {
				state.owned.delete(pending.key);
			}
		} catch {
			state.owned.delete(pending.key);
		}
		return;
	}
	if (event.toolName !== "read" || !textReadResult(event.content)) return;

	let key: string;
	let absolute: string;
	let sha256: string;
	try {
		absolute = await readPathAsync((event.input as { path?: unknown }).path, cwd);
		key = await pathKeyAsync(absolute);
		sha256 = await hashFile(absolute);
	} catch {
		return;
	}
	const record = readRecord(
		event.input as { offset?: unknown; limit?: unknown },
		event.details,
		sha256,
		textReadContinues(event.content),
	);
	if (!record) return;
	const records = state.reads.get(key) ?? [];
	records.push(record);
	// 同一内容身份下保留最近 64 段就足够表达“读遍全文”，超出后按记录数裁剪最旧的。
	if (records.length > 64) records.splice(0, records.length - 64);
	trackFile(state.reads, key, records);
}
