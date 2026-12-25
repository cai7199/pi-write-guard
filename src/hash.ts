/**
 * 文件内容哈希：write-guard 的唯一内容身份。
 *
 * 流式读取原始字节算 SHA-256，前后 stat 核对，防止算出“边读边变”的混合哈希。
 * 这里不拿 size/mtime 当内容身份，它们只用于确认哈希样本稳定。
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";

export async function hashFile(absolute: string): Promise<string> {
	const before = await stat(absolute);
	if (!before.isFile()) throw new Error("target is not a regular file");
	const sha256 = await new Promise<string>((resolve, reject) => {
		const hash = createHash("sha256");
		const stream = createReadStream(absolute, { highWaterMark: 1024 * 1024 });
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("end", () => resolve(hash.digest("hex")));
		stream.on("error", reject);
	});
	const after = await stat(absolute);
	if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
		throw new Error("file changed while hashing");
	}
	return sha256;
}
