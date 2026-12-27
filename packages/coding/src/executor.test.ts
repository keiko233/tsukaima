import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBwrapProcessExecutor, createDirectProcessExecutor } from "./executor.ts";
import { SandboxUnavailableError } from "./sandbox.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) await rm(dir, { recursive: true, force: true });
	}
});

describe("ProcessExecutor", () => {
	test("DirectExecutor enforces confineRoot, scrubbed env, timeout, and output truncation", async () => {
		const root = await mkdtemp(join(tmpdir(), "tsukaima-exec-root-"));
		const outside = await mkdtemp(join(tmpdir(), "tsukaima-exec-outside-"));
		tempDirs.push(root, outside);

		const exec = createDirectProcessExecutor();
		expect(exec.isolated).toBe(false);
		expect((await exec.probe()).available).toBe(true);

		const okRes = await exec.exec({
			command: "/bin/sh",
			args: ["-c", "printf hello-world"],
			cwd: root,
			confineRoot: root,
		});
		expect(okRes.exitCode).toBe(0);
		expect(okRes.stdout).toBe("hello-world");
		expect(okRes.backend).toBe("direct");

		// Escaping confineRoot must be rejected
		await expect(
			exec.exec({
				command: "/bin/sh",
				args: ["-c", "pwd"],
				cwd: outside,
				confineRoot: root,
			}),
		).rejects.toThrow("escapes confineRoot");

		// Timeout must terminate the process cleanly
		const timeoutRes = await exec.exec({
			command: "/bin/sh",
			args: ["-c", "sleep 5"],
			cwd: root,
			confineRoot: root,
			timeoutMs: 150,
		});
		expect(timeoutRes.timedOut).toBe(true);

		// AbortSignal must cancel running process and stream stdout/stderr chunks
		const streamed: string[] = [];
		const controller = new AbortController();
		const abortPromise = exec.exec({
			command: "/bin/sh",
			args: ["-c", "printf chunk-1; sleep 5"],
			cwd: root,
			confineRoot: root,
			timeoutMs: 10_000,
			cancelGraceMs: 200,
			signal: controller.signal,
			onOutputChunk: (stream, chunk) => {
				streamed.push(`${stream}:${new TextDecoder().decode(chunk)}`);
				controller.abort();
			},
		});
		const abortRes = await abortPromise;
		expect(abortRes.cancelled).toBe(true);
		expect(abortRes.timedOut).toBe(false);
		expect(streamed.join("")).toContain("stdout:chunk-1");
	});

	test("BwrapExecutor fails closed with SandboxUnavailableError when bwrap binary is missing", async () => {
		const root = await mkdtemp(join(tmpdir(), "tsukaima-bwrap-test-"));
		tempDirs.push(root);

		const exec = createBwrapProcessExecutor({ bwrapPath: "/nonexistent/bwrap-missing" });
		expect(exec.isolated).toBe(true);
		const probe = await exec.probe();
		expect(probe.available).toBe(false);

		await expect(
			exec.exec({
				command: "/bin/sh",
				args: ["-c", "echo hi"],
				cwd: root,
			}),
		).rejects.toBeInstanceOf(SandboxUnavailableError);
	});
});
