// write-guard 的门禁与记账：默认导出接一个假 pi，用真实临时文件驱动 tool_call / tool_result。
// 重点钉住 edit 的记账规则——编辑前的内容是否真的掌握，决定编辑后的免读资格能否顺延。
// 跑法：node --experimental-transform-types --test test/write-guard.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

const guard = await import("../src/index.ts");

const BLOCK = guard.BLOCK_REASON;
const DEFAULTS = { schema: 1, enabled: true };

type Verdict = { blocked: boolean; reason?: string };
type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

let sessionSeq = 0;
let callSeq = 0;

/** 一套夹具：独立的临时目录、独立的会话 id、可选的 write-guard.json 覆盖值。 */
function makeHarness(t: TestContext, overrides: Record<string, unknown> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "write-guard-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const configFile = join(dir, "write-guard.json");
	writeFileSync(configFile, JSON.stringify({ ...DEFAULTS, ...overrides }));

	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const sessionId = `session-${++sessionSeq}`;
	const ctx = { cwd: dir, sessionManager: { getSessionId: () => sessionId }, ui: { notify() {} } };

	const previous = process.env.WRITE_GUARD_CONFIG;
	process.env.WRITE_GUARD_CONFIG = configFile;
	try {
		guard.default({
			on(name: string, handler: Handler) {
				handlers.set(name, handler);
			},
			registerCommand(name: string, definition: { handler: (args: string, ctx: unknown) => Promise<void> }) {
				commands.set(name, definition);
			},
		} as never);
	} finally {
		if (previous === undefined) delete process.env.WRITE_GUARD_CONFIG;
		else process.env.WRITE_GUARD_CONFIG = previous;
	}

	const run = (name: "tool_call" | "tool_result", event: Record<string, unknown>) => {
		const handler = handlers.get(name);
		if (!handler) throw new Error(`handler not registered: ${name}`);
		return handler(event, ctx);
	};

	const toolCall = (toolName: string, input: unknown, toolCallId: string) =>
		run("tool_call", { toolName, input, toolCallId }) as Verdict | undefined;

	const toolResult = (toolName: string, input: unknown, toolCallId: string, extra: Record<string, unknown> = {}) =>
		run("tool_result", { toolName, input, toolCallId, isError: false, content: [{ type: "text", text: "fixture text" }], details: undefined, ...extra });

	/** write：先过门禁，再按成败决定是否真落盘。 */
	async function write(path: string, content: string): Promise<Verdict> {
		const toolCallId = `write-${++callSeq}`;
		const verdict = await toolCall("write", { path, content }, toolCallId);
		if (verdict) return { blocked: true, reason: verdict.reason };
		writeFileSync(path, content);
		await toolResult("write", { path, content }, toolCallId);
		return { blocked: false };
	}

	/** edit：同上，oldText → newText 用整串替换模拟核心的定点编辑。 */
	async function edit(path: string, oldText: string, newText: string): Promise<Verdict> {
		const toolCallId = `edit-${++callSeq}`;
		const input = { path, edits: [{ oldText, newText }] };
		const verdict = await toolCall("edit", input, toolCallId);
		if (verdict) return { blocked: true, reason: verdict.reason };
		writeFileSync(path, readFileSync(path, "utf8").replace(oldText, newText));
		await toolResult("edit", input, toolCallId, { details: { diff: "", patch: "" } });
		return { blocked: false };
	}

	/** read：门禁不管 read，但仍要走一遍（真实运行时也走）；结果按 pi 的写法生成（后面还有内容时正文末尾带 “Use offset=…”）。 */
	async function read(path: string, params: { offset?: number; limit?: number } = {}): Promise<Verdict> {
		const toolCallId = `read-${++callSeq}`;
		const input = { path, ...params };
		const verdict = await toolCall("read", input, toolCallId);
		if (verdict) return { blocked: true, reason: verdict.reason };
		const lines = readFileSync(path, "utf8").split("\n");
		const start = Math.max(0, (params.offset ?? 1) - 1);
		const end = params.limit === undefined ? lines.length : Math.min(start + params.limit, lines.length);
		const slice = lines.slice(start, end);
		const more = params.limit !== undefined && end < lines.length;
		const text = more
			? `${slice.join("\n")}\n\n[${lines.length - end} more lines in file. Use offset=${end + 1} to continue.]`
			: slice.join("\n");
		await toolResult("read", input, toolCallId, { content: [{ type: "text", text }] });
		return { blocked: false };
	}

	async function command(args: string): Promise<void> {
		const definition = commands.get("write-guard");
		if (!definition) throw new Error("command not registered: write-guard");
		await definition.handler(args, ctx);
	}

	return { dir, write, edit, read, command };
}

// ── 门禁：基本链路 ──

test("新建文件直接放行；自己写过的文件不必读也能再覆盖", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "a.txt");
	assert.deepEqual(await h.write(file, "one\n"), { blocked: false }, "新文件不需要任何读取");
	assert.deepEqual(await h.write(file, "two\n"), { blocked: false }, "本会话写过且没人动过 → 免读");
});

test("外部改动之后覆盖被拦（即使大小和 mtime 未变）", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "b.txt");
	assert.equal((await h.write(file, "one\n")).blocked, false);
	writeFileSync(file, "one changed\n"); // 模拟 shell 重定向 / 格式化钩子
	assert.equal((await h.write(file, "two\n")).blocked, true);
	// 同样大小 + 恢复 mtime：size/mtime 检查会漏，SHA-256 必须仍拦截。
	assert.equal((await h.read(file)).blocked, false);
	assert.equal((await h.write(file, "abcd\n")).blocked, false);
	const before = statSync(file);
	writeFileSync(file, "wxyz\n");
	utimesSync(file, before.atimeMs / 1000, before.mtimeMs / 1000);
	const verdict = await h.write(file, "next\n");
	assert.equal(verdict.blocked, true);
	assert.equal(verdict.reason, BLOCK);
});

test("只 touch mtime、内容不变仍放行（哈希优于元数据）", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "b-touch.txt");
	assert.equal((await h.write(file, "same\n")).blocked, false);
	const later = new Date(Date.now() + 5000);
	utimesSync(file, later, later);
	assert.equal((await h.write(file, "next\n")).blocked, false);
});

test("分段读取之间文件变了：不同哈希的记录不能拼成整读", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "chunks.txt");
	writeFileSync(file, "l1\nl2\nl3\nl4\nl5\n");
	assert.equal((await h.read(file, { offset: 1, limit: 2 })).blocked, false);
	writeFileSync(file, "x1\nx2\nx3\nx4\nx5\n");
	assert.equal((await h.read(file, { offset: 3, limit: 3 })).blocked, false);
	assert.equal((await h.write(file, "z\n")).blocked, true, "两段哈希不同，合成不了全文");
	assert.equal((await h.read(file)).blocked, false);
	assert.equal((await h.write(file, "z\n")).blocked, false);
});

test("只读片段不算读；整读 1..EOF 才放行", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "c.txt");
	writeFileSync(file, "l1\nl2\nl3\n");
	assert.equal((await h.write(file, "x\n")).blocked, true, "从没读过 → 拦");
	assert.equal((await h.read(file, { offset: 1, limit: 1 })).blocked, false, "读本身不拦");
	assert.equal((await h.write(file, "x\n")).blocked, true, "只覆盖第 1 行 → 仍拦");
	assert.equal((await h.read(file)).blocked, false);
	assert.equal((await h.write(file, "x\n")).blocked, false, "整读后放行");
});

// ── edit 的记账 ──

test("掌握内容时：写过 → edit → 仍免读（免读资格顺延到新身份）", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "d.txt");
	assert.equal((await h.write(file, "alpha\nbeta\n")).blocked, false);
	assert.equal((await h.edit(file, "beta", "BETA")).blocked, false, "edit 永不拦");
	assert.equal((await h.write(file, "gamma\n")).blocked, false, "编辑后仍算掌握内容");
});

test("不掌握内容时：没读过 → edit → 覆盖仍被拦（edit 洗不白）", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "e.txt");
	writeFileSync(file, "alpha\nbeta\n");
	assert.equal((await h.edit(file, "beta", "BETA")).blocked, false);
	assert.equal((await h.write(file, "gamma\n")).blocked, true, "只动过片段不等于读过全文");
});

test("知识链中途被外部改动：edit 不能把旧账续上", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "f.txt");
	assert.equal((await h.write(file, "alpha\nbeta\n")).blocked, false);
	writeFileSync(file, "alpha\nbeta\ngamma\n"); // 外部追加，oldText 仍能匹配上
	assert.equal((await h.edit(file, "alpha", "ALPHA")).blocked, false);
	assert.equal((await h.write(file, "delta\n")).blocked, true, "编辑前的身份已失配 → 免读资格作废");
});

test("整读过之后 edit 同样能顺延免读资格", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "g.txt");
	writeFileSync(file, "alpha\nbeta\n");
	assert.equal((await h.read(file)).blocked, false);
	assert.equal((await h.edit(file, "beta", "BETA")).blocked, false);
	assert.equal((await h.write(file, "gamma\n")).blocked, false);
});

// ── edit ──

test("edit 永不拦：没读过也放行（oldText 必须逐字匹配，没有凭印象覆盖的通道）", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "h.txt");
	writeFileSync(file, "alpha\nbeta\n");
	assert.equal((await h.edit(file, "beta", "BETA")).blocked, false);
	// 但 write 依旧受管
	assert.equal((await h.write(file, "z\n")).blocked, true);
});

// ── 命令 ──

test("/write-guard allow 让本会话跳过该路径的门禁", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "i.txt");
	writeFileSync(file, "alpha\n");
	assert.equal((await h.write(file, "beta\n")).blocked, true, "先确认基线是拦的");
	await h.command(`allow ${file}`);
	assert.equal((await h.write(file, "beta\n")).blocked, false);
});

// ── 纯函数 ──

test("mergeRanges / missingRanges：相邻区间合并，缺口按 1..total 报", () => {
	assert.deepEqual(guard.mergeRanges([[5, 6], [1, 2], [3, 4]]), [[1, 6]], "相邻（中间空一格）也算连上");
	assert.deepEqual(guard.mergeRanges([[1, 3], [2, 5]]), [[1, 5]]);
	assert.deepEqual(guard.mergeRanges([[4, 3]]), [], "end < start 的脏区间丢掉");
	assert.deepEqual(guard.missingRanges([[1, 3]], 5), [[4, 5]]);
	assert.deepEqual(guard.missingRanges([[1, 5]], 5), []);
	assert.deepEqual(guard.missingRanges([], 3), [[1, 3]]);
	assert.deepEqual(guard.missingRanges([], 0), [], "空文件没有缺口");
});

test("coverageGaps：只采信哈希一致的记录，end=null 视作读到 EOF", () => {
	const hash = "a".repeat(64);
	const other = "b".repeat(64);
	assert.deepEqual(guard.coverageGaps([{ offset: 1, end: 3, sha256: hash }], 5, hash), [[4, 5]]);
	assert.deepEqual(guard.coverageGaps([{ offset: 1, end: 3, sha256: hash }, { offset: 4, end: null, sha256: hash }], 5, hash), []);
	assert.deepEqual(guard.coverageGaps([], 5, hash), [[1, 5]]);
	const stale = [{ offset: 1, end: null, sha256: other }];
	assert.deepEqual(guard.coverageGaps(stale, 5, hash), [[1, 5]], "哈希过期的整读记录不认");
	assert.equal(guard.staleOnly(stale, hash), true);
	assert.equal(guard.staleOnly([], hash), false);
});

test("hasFullRead / knowsContent：整读与“自己写过”是两种掌握内容的方式", () => {
	const hash = "a".repeat(64);
	const other = "b".repeat(64);
	assert.equal(guard.hasFullRead([{ offset: 1, end: null, sha256: hash }], hash), true);
	assert.equal(guard.hasFullRead([{ offset: 2, end: null, sha256: hash }], hash), false, "offset 不从 1 开始不算整读");
	assert.equal(guard.hasFullRead([{ offset: 1, end: 3, sha256: hash }], hash), false, "读到 EOF 才算");
	assert.equal(guard.knowsContent([{ offset: 1, end: null, sha256: hash }], undefined, hash), true);
	assert.equal(guard.knowsContent([], hash, hash), true);
	assert.equal(guard.knowsContent([], other, hash), false, "哈希不同就是不知道");
	assert.equal(guard.knowsContent([], undefined, hash), false);
});

test("readRecord：按参数与截断详情换算出覆盖区间", () => {
	const hash = "a".repeat(64);
	assert.deepEqual(guard.readRecord({}, undefined, hash), { offset: 1, end: null, sha256: hash }, "无参 = 整文件");
	assert.deepEqual(guard.readRecord({ offset: 3 }, undefined, hash), { offset: 3, end: null, sha256: hash });
	assert.deepEqual(guard.readRecord({ offset: 3, limit: 4 }, undefined, hash, true), { offset: 3, end: 6, sha256: hash }, "后面还有内容 → 只覆盖到这一段末尾");
	assert.deepEqual(guard.readRecord({ offset: 3, limit: 4 }, undefined, hash, false), { offset: 3, end: null, sha256: hash }, "没有下文 → 这一段读到 EOF");
	assert.deepEqual(guard.readRecord({}, { truncation: { truncatedBy: "lines", outputLines: 5 } }, hash), {
		offset: 1,
		end: 5,
		sha256: hash,
	});
	assert.equal(guard.readRecord({}, { truncation: { firstLineExceedsLimit: true } }, hash), null, "首行超长不记");
	assert.equal(guard.readRecord({ limit: 0 }, undefined, hash), null, "limit=0 没读到任何行");
});

test("pathKeyAsync / readPathAsync 与同步版结果一致", async t => {
	const h = makeHarness(t);
	const file = join(h.dir, "async.txt");
	writeFileSync(file, "async\n");
	assert.equal(await guard.pathKeyAsync(file), guard.pathKey(file));
	assert.equal(await guard.readPathAsync("async.txt", h.dir), guard.readPath("async.txt", h.dir));
	const missing = join(h.dir, "missing.txt");
	assert.equal(await guard.pathKeyAsync(missing), guard.pathKey(missing));
});

test("normalizeConfig：非法值回落默认，未知字段忽略", () => {
	assert.deepEqual(guard.normalizeConfig(undefined), DEFAULTS);
	assert.deepEqual(guard.normalizeConfig({ enabled: false }), { ...DEFAULTS, enabled: false });
	const coerced = guard.normalizeConfig({ schema: 0, rememberOwned: true, maxScanBytes: 1024 });
	assert.equal(coerced.schema, 1, "非正数回落默认");
	assert.deepEqual(Object.keys(coerced).sort(), ["enabled", "schema"], "旧字段不再出现在配置里");
});
