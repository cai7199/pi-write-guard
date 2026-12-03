/**
 * write-guard.ts — 覆盖已有文件前，必须在本会话内完整读过它
 *
 * 目的：模型有时会凭记忆或摘要直接 write 覆盖一个没读过（或只读过片段）的重要文件，
 * 内容一丢就找不回。本扩展把“整文件覆盖”改成“先完整读一遍再说”。
 *
 * 同时满足以下条件才拦：
 *   - 目标已存在（新建文件不拦）
 *   - 文件非空（空文件没有内容可丢）
 *   - 不是本会话自己写过/建的文件（刚写下的内容算“已读”，但写完被改过就要求重读；
 *     一旦在本会话里重读全文，这笔过期账就作废，重新放行）
 *   - 本会话对它的读取没有覆盖全文（按行区间合并后必须 1..EOF 连续）
 *   - 读取之后文件未被外部改动（size + mtime 与读取时一致，否则要求重读）
 *
 * 授权只按会话算，不跨会话：新会话没读过就是没读过，不继承任何历史授权（不做内容哈希账本）。
 * 唯一的“已知内容”豁免是本会话用 write 写下的文件，且写完没人动过（size + mtime 未变）。
 *
 * 只拦 write（整文件替换）。edit 不拦：它的 oldText 必须与磁盘逐字匹配，写错当场失败——
 * 能改的只能是它报得出的文本，报得出来就说明它手里有那段内容，不存在“凭印象覆盖”这个通道。
 *
 * 但 edit 成功之后照样记账：只有“编辑前那份内容本会话确实掌握”
 * （整读过，或那份内容就是本会话写下的）才把免读资格顺延到编辑后的新身份；不掌握就直接作废，
 * 免得一次“只知道片段”的 edit 把整个文件洗成“已读”。
 *
 * 放行方式：
 *   /write-guard off              本会话关掉门禁——换会话（/new）即回到配置文件的值，
 *                                 /reload 与重启同样清掉它。
 *   /write-guard allow <路径>     本会话对该路径放行（重新生成构建产物之类）
 *   write-guard.json 里 enabled:false
 *
 * 拦住时只回一句英文，不解释原因、不给 offset 建议：
 *   Read the whole file before overwriting it.
 *
 * 没有“文件太大就不查”这种分支：判“读全了没”只看 read 自己记下的行区间与 EOF 信号（见 readRecord），
 * 不读文件、也不数行，所以不存在需要设上限的地方。
 *
 * 明确不覆盖的盲区：bash / powershell 里的重定向、Set-Content 等写文件方式不经过本扩展。
 */
import { lstat, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { pathKey } from "../lib/paths.ts";
import { loadJsonConfig } from "../lib/json-config.ts";
import { toolPath } from "../lib/tool-path.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { recordResult, rememberEdit, trackAllowed } from "./ledger.ts";
import type { SessionState } from "./ledger.ts";
export * from "./ledger.ts";

// 纯判定层：行区间账本 + 拦不拦（实现在 decision.ts，这里的名字全部转出去）。
// ledger.ts 反向要用 knowsContent / textReadResult，依赖方向是 ledger → decision ← index，不再成环。
export * from "./decision.ts";
import {
	BLOCK_REASON,
	coverageGaps,
	decision,
	hasFullRead,
	staleOnly,
} from "./decision.ts";
import type { GateInput, Identity } from "./decision.ts";
export type GuardConfig = {
	schema: number;
	enabled: boolean;
};

export const DEFAULT_CONFIG: GuardConfig = {
	schema: 1,
	enabled: true,
};

export const CONFIG_PATH = fileURLToPath(new URL("./write-guard.json", import.meta.url));

/** 实际生效的配置文件：`WRITE_GUARD_CONFIG` 覆盖时就不再是包内那份。 */
export function configPathInUse(): string {
	return process.env.WRITE_GUARD_CONFIG || CONFIG_PATH;
}

export function normalizeConfig(raw: unknown): GuardConfig {
	const value = (raw ?? {}) as Record<string, unknown>;
	const int = (input: unknown, fallback: number) =>
		typeof input === "number" && Number.isFinite(input) && input > 0 ? Math.trunc(input) : fallback;
	// 旧字段 rememberOwned / ownedScope 已删除：跨会话账本不存在，一律按“本会话没读过”处理。
	return {
		schema: int(value.schema, DEFAULT_CONFIG.schema),
		enabled: typeof value.enabled === "boolean" ? value.enabled : DEFAULT_CONFIG.enabled,
	};
}

export function loadConfig(
	file = configPathInUse(),
	onError?: (error: Error) => void,
): GuardConfig {
	return loadJsonConfig(file, DEFAULT_CONFIG, normalizeConfig, onError);
}

// ── 路径归一化：实现在 lib/（内置工具的前缀处理在 core 内部，不可 import）──

export { normalizeToolPath, readPath, toolPath } from "../lib/tool-path.ts";
export { pathKey } from "../lib/paths.ts";

// ── 显示路径 ──

export function displayPath(absolute: string, cwd: string): string {
	if (!isAbsolute(absolute)) return absolute;
	const rel = relative(cwd, absolute);
	return !rel || rel.startsWith("..") ? absolute : rel;
}

// ── 运行时状态 ──
type SessionIdentity = { kind: "session"; id: string } | { kind: "no-session" | "stale" | "unavailable" };

function sessionIdentity(ctx: ExtensionContext): SessionIdentity {
	try {
		const manager = ctx.sessionManager;
		const id = manager.getSessionId();
		if (typeof id === "string" && id) return { kind: "session", id };
		if ((id === undefined || id === null || id === "") && typeof manager.getSessionFile === "function" && manager.getSessionFile() == null) {
			return { kind: "no-session" };
		}
	} catch (error) {
		if (error instanceof Error && error.message.includes("stale after session replacement")) return { kind: "stale" };
	}
	return { kind: "unavailable" };
}

const SESSION_BLOCK_REASON = "Cannot verify the session identity for this overwrite. Reopen the session and retry.";

export default function writeGuard(pi: ExtensionAPI) {
	let config = loadConfig();
	// on/off 只影响本运行期，不写配置文件：
	// 宿主在 /new、/resume、/fork、/reload 时会重建运行期并**重新调用本工厂**（pi 的 loader 用
	// `loadExtensionsCached` 复用模块、但工厂函数每次重新执行），闭包里的开关自然清空——
	// /new 之后守卫回到配置文件的值，这正是我们要的，不需要自己记账。
	// 同一运行期内的 session_start（重挂、会话重建）不得把 off 改回文件值：
	// 用户刚关的守卫在自己跳起来，那是最容易出事故的时候。
	let enabledOverride: boolean | undefined;
	const sessions = new Map<string, SessionState>();
	let activeSession: string | undefined;
	let sessionClosed = false;
	let notifiedNoSession = false;

	const stateFor = (id: string): SessionState => {
		let state = sessions.get(id);
		if (!state) {
			state = { reads: new Map(), owned: new Map(), pendingEdit: new Map(), allowed: new Set() };
			sessions.set(id, state);
		}
		return state;
	};

	/** 本会话已经报过的配置读取失败：reload 与后续会话不重复刷屏。 */
	let reportedConfigProblem = "";

	/** 配置读坏时必须说话：静默回落 defaults 意味着守卫可能已经关了，而用户只看见行为变了。 */
	const reportConfigProblem = (ctx: ExtensionContext | undefined, problem: Error | undefined): void => {
		if (!problem || problem.message === reportedConfigProblem) return;
		reportedConfigProblem = problem.message;
		try {
			ctx?.ui?.notify?.(
				`write-guard: config file is broken (${configPathInUse()}) — ${problem.message}. Using defaults: enabled=${DEFAULT_CONFIG.enabled}.`,
				"warning",
			);
		} catch {
			/* 告知属于尽力而为：notify 失败不能把已经被配置状态影响的判定再搅乱 */
		}
	};

	pi.on("session_start", (_event, ctx) => {
		const current = sessionIdentity(ctx);
		if (activeSession && (current.kind !== "session" || current.id !== activeSession)) sessions.delete(activeSession);
		activeSession = current.kind === "session" ? current.id : undefined;
		sessionClosed = false;
		notifiedNoSession = false;
		let problem: Error | undefined;
		config = loadConfig(undefined, (error) => {
			problem = error;
		});
		// 运行期内重挂只刷新文件值，不得把 /write-guard off 改回去（换代由工厂重跑负责）。
		if (enabledOverride !== undefined) config = { ...config, enabled: enabledOverride };
		reportConfigProblem(ctx, problem);
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!config.enabled) return;
		const isWrite = event.toolName === "write";
		const isEdit = event.toolName === "edit";
		// edit 不拦，但要走一趟：它的“编辑前身份”决定下一次 write 认不认账。
		if (!isWrite && !isEdit) return;
		const input = event.input as { path?: unknown };
		let absolute: string;
		try {
			absolute = toolPath(input.path, ctx.cwd);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { block: true, reason: `Cannot resolve ${JSON.stringify(input.path)}: ${message}` };
		}
		// lstat：悬空符号链接不能被当成“不存在的新文件”放行；指向真实文件的链接按目标核对。
		// 全部走异步（fs/promises）：这是每次 write/edit 都要过的热路径，同步读整文件会卡住 TUI。
		let info: Stats | undefined;
		try {
			const entry = await lstat(absolute);
			info = entry.isSymbolicLink() ? await stat(absolute).catch(() => undefined) : entry;
		} catch (error) {
			const err = error as NodeJS.ErrnoException;
			if (err.code === "ENOENT") return; // 目标真的不存在：允许新建
			return { block: true, reason: `Cannot stat ${absolute}: ${err.code ?? err.message}` };
		}
		// 链接指向的目标不存在：读不到任何内容，也不当新文件。
		if (!info) return { block: true, reason: BLOCK_REASON };
		if (!info.isFile()) return; // 目录/设备：交给核心报错
		if (info.size === 0) return; // 空文件没有内容可丢

		const session = sessionIdentity(ctx);
		if (session.kind === "no-session" && !activeSession && !sessionClosed) {
			if (!notifiedNoSession) {
				notifiedNoSession = true;
				try {
					ctx.ui?.notify?.("write-guard: no session id in this session (--no-session), overwrite guard is off", "warning");
				} catch {
					/* Notification is best effort. */
				}
			}
			return;
		}
		if (session.kind !== "session" || sessionClosed || (activeSession && session.id !== activeSession)) {
			if (isWrite) return { block: true, reason: SESSION_BLOCK_REASON };
			return;
		}
		const key = pathKey(absolute);
		const state = stateFor(session.id);
		const identity: Identity = { size: info.size, mtimeMs: info.mtimeMs };
		// 编辑前身份与门禁无关：edit 不拦，但这次编辑仍要能认出来。
		if (isEdit) rememberEdit(state, event.toolCallId, key, absolute, identity);
		// edit 到这里就结束：记完编辑前身份便放行。
		if (!isWrite) return;

		const display = displayPath(key, ctx.cwd);
		if (state.allowed.has(key)) return;
		// 本会话自己写过：只有“写完之后没人动过”才继续免读。
		let ownedChanged = false;
		const ownedBefore = state.owned.get(key);
		if (ownedBefore) {
			if (ownedBefore.size === identity.size && ownedBefore.mtimeMs === identity.mtimeMs) return;
			ownedChanged = true;
		}

		// 放行时返回 undefined（返回 { block: false } 也算放行，但语义上更含糊）。
		const gate = (input: GateInput) => {
			const verdict = decision(input);
			// 被拦下的 edit 不会执行，登记的编辑前身份不该留到以后。
			if (verdict.block && isEdit) state.pendingEdit.delete(event.toolCallId);
			return verdict.block ? verdict : undefined;
		};

		const records = state.reads.get(key) ?? [];
		// 洗账必须先于快路：走快路的正是“写过 → 外人改过 → 整篇重读”这条最常见的路径，
		// 先早退就把清账跳过去了，账本是里会留一条永远不退的旧身份。
		if (ownedChanged && hasFullRead(records, identity)) {
			state.owned.delete(key);
			ownedChanged = false;
		}
		// 快速通道：本会话已从头读到 EOF，而且文件没变过。
		if (hasFullRead(records, identity)) return;
		if (records.length === 0 || staleOnly(records, identity)) return gate({ display, size: info.size, neverRead: records.length === 0, stale: records.length > 0 });

		// 剩下的只能是“读了几段，但没盖到末尾”：从记录本身就能看出来，不需要把文件读一遍。
		const gaps = coverageGaps(records, Number.POSITIVE_INFINITY, identity);
		if (ownedChanged && gaps.length === 0) {
			state.owned.delete(key);
			ownedChanged = false;
		}
		return gate({ display, size: info.size, gaps, ownedChanged });
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "read" && event.toolName !== "write" && event.toolName !== "edit") return;
		const session = sessionIdentity(ctx);
		if (session.kind !== "session" || sessionClosed || (activeSession && session.id !== activeSession)) return;
		recordResult(stateFor(session.id), event, ctx.cwd);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const session = sessionIdentity(ctx);
		if (session.kind === "session") {
			sessions.delete(session.id);
			if (activeSession === session.id) sessionClosed = true;
		}
	});

	pi.registerCommand("write-guard", {
		description: "Show or toggle the overwrite guard, or allow one path in this session",
		handler: async (args, ctx) => {
			const [action = "status", ...rest] = String(args ?? "").trim().split(/\s+/).filter(Boolean);
			const session = sessionIdentity(ctx);
			const state = session.kind === "session" ? stateFor(session.id) : undefined;

			if (action === "on" || action === "off") {
				enabledOverride = action === "on";
				config = { ...config, enabled: enabledOverride };
				ctx.ui?.notify?.(
					`write-guard: ${config.enabled ? "enabled" : "disabled"} for this session (config file says ${loadConfig().enabled ? "enabled" : "disabled"}; /new or /reload re-reads it)`,
					"info",
				);
				return;
			}
			if (action === "reload") {
				// reload 的语义就是“回到文件里的值”：显式清掉会话内开关，否则它会默默盖住刚读到的配置。
				enabledOverride = undefined;
				let problem: Error | undefined;
				config = loadConfig(undefined, (error) => {
					problem = error;
				});
				reportConfigProblem(ctx, problem);
				ctx.ui?.notify?.(`write-guard: config reloaded, enabled=${config.enabled}`, "info");
				return;
			}
			if (action === "allow") {
				if (!rest.length) {
					ctx.ui?.notify?.("usage: /write-guard allow <path>", "warning");
					return;
				}
				if (!state) {
					ctx.ui?.notify?.("write-guard: no session id, cannot allow", "warning");
					return;
				}
				try {
					const key = pathKey(toolPath(rest.join(" "), ctx.cwd));
					trackAllowed(state.allowed, key);
					ctx.ui?.notify?.(`write-guard: allowed ${displayPath(key, ctx.cwd)} for this session`, "info");
				} catch {
					ctx.ui?.notify?.("write-guard: cannot resolve path", "warning");
				}
				return;
			}
			if (action === "forget") {
				if (state) state.allowed.clear(), state.owned.clear(), state.reads.clear(), state.pendingEdit.clear();
				ctx.ui?.notify?.("write-guard: cleared this session's reads and allows", "info");
				return;
			}
			if (action !== "status") {
				ctx.ui?.notify?.("usage: /write-guard [status|on|off|allow <path>|forget|reload]", "warning");
				return;
			}
			const lines = [
				`write-guard: enabled=${config.enabled}${enabledOverride === undefined ? "" : " (session override)"}`,
				`This session: ${state?.reads.size ?? 0} file(s) read, ${state?.owned.size ?? 0} written here, ${state?.allowed.size ?? 0} allowed`,
				`Config: ${configPathInUse().replace(/\\/g, "/")}`,
			];
			ctx.ui?.notify?.(lines.join("\n"), "info");
		},
	});
}
