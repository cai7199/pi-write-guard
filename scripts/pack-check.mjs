#!/usr/bin/env node
/**
 * 发布前体检：这个包能不能原样发出去。
 *
 * 查四件事，任何一条不过就 exit 1：
 *
 *   1. 元数据齐：name / version / description / license / files / `pi.extensions`，入口文件真存在。
 *   2. 包内自洽：`src/` 下的相对 import 全都在包里；`src/write-guard.json` 是合法 JSON 且只含认识的键。
 *   3. 不带脏东西：没有绝对路径（`E:\`、`C:\Users`、`/home/`）、没有密钥形态的字符串。
 *   4. `npm pack` 真的把它们装进去：用 `--dry-run --json` 拿清单逐个核对，
 *      并确认 `scripts/`、`test/` 这些仓库侧的东西没混进包里。
 *
 * 为什么要第 4 条：`files` 写错时前三条全绿，tgz 里却少了某个 `.ts`——
 * 装的人会得到「扩展装上了，但 import 一处就崩」。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = dirname(ROOT);

const problems = [];
const fail = (text) => problems.push(text);
const rel = (path) => relative(PKG_ROOT, path).replace(/\\/g, "/");

// ── 1. 元数据 ────────────────────────────────────────────────────────────────
const pkg = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8"));
for (const key of ["name", "version", "description", "license"]) {
	if (typeof pkg[key] !== "string" || pkg[key].trim() === "") fail(`package.json 缺 ${key}`);
}
if (!Array.isArray(pkg.files) || pkg.files.length === 0) fail("package.json 的 files 是空的");
const entries = pkg.pi?.extensions;
if (!Array.isArray(entries) || entries.length === 0) fail("package.json 没有 pi.extensions");
for (const entry of entries ?? []) {
	if (!existsSync(join(PKG_ROOT, entry))) fail(`pi.extensions 指向的文件不存在：${entry}`);
}

// ── 2. 包内自洽 ──────────────────────────────────────────────────────────────
function walk(dir, out = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walk(full, out);
		else out.push(full);
	}
	return out;
}

const SRC = join(PKG_ROOT, "src");
const sources = [...walk(SRC), ...walk(join(PKG_ROOT, "lib"))].filter((path) => path.endsWith(".ts"));
const LOCAL_IMPORT = /from\s+"(\.\.?\/[^"]+)"/g;
for (const file of sources) {
	for (const match of readFileSync(file, "utf8").matchAll(LOCAL_IMPORT)) {
		if (!existsSync(join(dirname(file), match[1]))) {
			fail(`${rel(file)} 相对 import 指向包外或不存在：${match[1]}`);
		}
	}
}

const config = join(SRC, "write-guard.json");
if (!existsSync(config)) {
	fail("缺 src/write-guard.json（随包配置）");
} else {
	try {
		const parsed = JSON.parse(readFileSync(config, "utf8"));
		const known = new Set(["schema", "enabled"]);
		for (const key of Object.keys(parsed)) {
			if (!known.has(key)) fail(`src/write-guard.json 有未知键 ${key}（配置只有 schema / enabled）`);
		}
	} catch (error) {
		fail(`src/write-guard.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
	}
}

// ── 3. 不带脏东西 ────────────────────────────────────────────────────────────
const TEXT = /\.(md|mjs|js|ts|json|txt|sh)$/i;
const DIRT = [
	[/[A-Za-z]:\\Users\\/, "绝对路径（C:\\Users）"],
	[/(?<![A-Za-z0-9_])[A-Za-z]:\\(?!Users\\|Program)/, "盘符绝对路径"],
	[/\/home\/[a-z]/i, "绝对路径（/home）"],
	[/gh[pousr]_[A-Za-z0-9]{16,}/, "GitHub 令牌"],
	[/sk-[A-Za-z0-9]{20,}/, "API key"],
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "私钥"],
];

// 只扫真会发出去的文件（`scripts/`、`test/` 是仓库侧的，不进包，也就不该管它里面写什么）。
for (const file of walk(PKG_ROOT).filter((path) => TEXT.test(path) && !/\\scripts\\|\\test\\/.test(path))) {
	const text = readFileSync(file, "utf8");
	for (const [pattern, label] of DIRT) {
		if (pattern.test(text)) fail(`${rel(file)} 含${label}`);
	}
}

// ── 4. npm pack 的清单 ───────────────────────────────────────────────────────
let packed = [];
try {
	const npm = process.platform === "win32" ? "npm.cmd" : "npm";
	const raw = execFileSync(npm, ["pack", "--dry-run", "--json"], {
		cwd: PKG_ROOT,
		encoding: "utf8",
		shell: process.platform === "win32",
	});
	packed = JSON.parse(raw)[0]?.files?.map((entry) => entry.path) ?? [];
} catch (error) {
	fail(`npm pack --dry-run 失败：${error instanceof Error ? error.message : String(error)}`);
}

for (const file of [...sources, config]) {
	const path = rel(file);
	if (!packed.includes(path)) fail(`npm pack 里没有 ${path}（检查 package.json 的 files）`);
}
for (const path of packed) {
	if (path.startsWith("scripts/") || path.startsWith("test/") || path.startsWith("node_modules/")) {
		fail(`npm pack 里混进了不该发布的 ${path}`);
	}
}

// ── 汇总 ────────────────────────────────────────────────────────────────────
if (problems.length > 0) {
	console.error("PACK CHECK FAILED");
	for (const text of problems) console.error("  - " + text);
	process.exit(1);
}

console.log(`package: ${pkg.name}@${pkg.version}`);
console.log(`entry: ${entries.join(", ")}`);
console.log(`sources: ${sources.length} 个 .ts`);
console.log(`packed: ${packed.length} 个文件`);
console.log("PACK CHECK OK");
