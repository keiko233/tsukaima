import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const updater = join(import.meta.dir, "../../ops/image/updater/updater.sh");
const REPO = "registry.example.test/acme/tsukaima";
const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { force: true, recursive: true });
});

// A stand-in for the docker CLI: records every call and models just enough container state
// (which tag `up` started, which tag is unhealthy) for the updater's decisions to be observable.
const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$FAKE_STATE/calls.log"
case "$1" in
pull)
	[ -z "\${FAKE_PULL_FAIL:-}" ] || { echo "manifest unknown" >&2; exit 1; }
	;;
inspect)
	image="$(cat "$FAKE_STATE/image" 2>/dev/null || true)"
	case "$3" in
	*Config.Image*) echo "$image" ;;
	*) case "$image" in *":\${FAKE_UNHEALTHY_TAG:-none}") echo unhealthy ;; *) echo healthy ;; esac ;;
	esac
	;;
image)
	case "$2" in ls) cat "$FAKE_STATE/images" 2>/dev/null || true ;; esac
	;;
compose)
	for arg in "$@"; do
		case "$arg" in
		ps) echo cid-1; exit 0 ;;
		up)
			tag="$(sed -n 's|^TSUKAIMA_IMAGE_TAG=||p' "$FAKE_ROOT/.env")"
			echo "$FAKE_REPO:$tag" > "$FAKE_STATE/image"
			exit 0 ;;
		esac
	done
	;;
esac
exit 0
`;

function deployment(tag = "1.0.0") {
	const root = mkdtempSync(join(tmpdir(), "tsukaima-updater-"));
	directories.push(root);
	const bin = join(root, "bin");
	const state = join(root, "state");
	const data = join(root, "data");
	mkdirSync(bin);
	mkdirSync(state);
	mkdirSync(join(data, "updater"), { recursive: true });
	writeFileSync(join(data, "domain.sqlite"), "synthetic");
	writeFileSync(join(root, ".env"), `TSUKAIMA_IMAGE_REPO=${REPO}\nTSUKAIMA_IMAGE_TAG=${tag}\n`);
	writeFileSync(join(root, "compose.yaml"), "services: {}\n");
	writeFileSync(join(state, "image"), `${REPO}:${tag}\n`);
	writeFileSync(join(state, "images"), `${REPO}:${tag}\n${REPO}:0.9.0\n`);
	writeFileSync(join(bin, "docker"), FAKE_DOCKER);
	chmodSync(join(bin, "docker"), 0o755);
	const run = (args: readonly string[], env: Record<string, string> = {}) =>
		spawnSync("sh", [updater, ...args], {
			encoding: "utf8",
			env: {
				FAKE_REPO: REPO,
				FAKE_ROOT: root,
				FAKE_STATE: state,
				HEALTH_POLL_SECONDS: "0",
				PATH: `${bin}:${process.env.PATH ?? ""}`,
				READY_TIMEOUT_SECONDS: "5",
				TSUKAIMA_IMAGE_REPO: REPO,
				TSUKAIMA_ROOT: root,
				...env,
			},
		});
	return {
		calls: () =>
			existsSync(join(state, "calls.log")) ? readFileSync(join(state, "calls.log"), "utf8") : "",
		dir: join(data, "updater"),
		envTag: () => /^TSUKAIMA_IMAGE_TAG=(.*)$/mu.exec(readFileSync(join(root, ".env"), "utf8"))?.[1],
		root,
		run,
		status: () => JSON.parse(readFileSync(join(data, "updater", "status.json"), "utf8")),
	};
}

function request(id: string, targetVersion: string): string {
	return `${JSON.stringify({ currentVersion: "1.0.0", id, requestedAt: "2030-01-01T00:00:00.000Z", requestedBy: "admin", targetVersion }, null, "\t")}\n`;
}

describe("image updater", () => {
	test("applies a release: pulls first, stops only for the backup, recreates, and verifies", () => {
		const d = deployment();
		const result = d.run(["apply", "1.1.0"]);
		expect(result.status).toBe(0);
		const calls = d.calls();
		expect(calls).toContain(`pull ${REPO}:1.1.0`);
		// The slow pull happens while the old container still serves.
		expect(calls.indexOf("pull ")).toBeLessThan(calls.indexOf("stop "));
		expect(calls.indexOf("stop ")).toBeLessThan(calls.indexOf(" up "));
		expect(d.envTag()).toBe("1.1.0");
		expect(d.status()).toMatchObject({ state: "completed" });
		expect(calls).toContain(`image rm ${REPO}:0.9.0`);
		expect(readFileSync(join(d.root, ".env.before-update"), "utf8")).toContain(
			"TSUKAIMA_IMAGE_TAG=1.0.0",
		);
	});

	test("rolls back to the previous tag when the new container never becomes healthy", () => {
		const d = deployment();
		const result = d.run(["apply", "1.1.0"], { FAKE_UNHEALTHY_TAG: "1.1.0" });
		expect(result.status).toBe(1);
		expect(d.envTag()).toBe("1.0.0");
		expect(d.status()).toMatchObject({ state: "rolled_back" });
		expect(d.status().message).toContain("restored 1.0.0");
		expect(readFileSync(join(d.root, "state", "image"), "utf8").trim()).toBe(`${REPO}:1.0.0`);
	});

	test("a failed pull leaves the running container untouched", () => {
		const d = deployment();
		const result = d.run(["apply", "1.1.0"], { FAKE_PULL_FAIL: "1" });
		expect(result.status).toBe(1);
		expect(d.status()).toMatchObject({ state: "failed" });
		expect(d.calls()).not.toContain("stop ");
		expect(d.envTag()).toBe("1.0.0");
	});

	test("applying the running version is a no-op", () => {
		const d = deployment("1.1.0");
		expect(d.run(["apply", "1.1.0"]).status).toBe(0);
		expect(d.calls()).not.toContain("pull ");
		expect(d.status()).toMatchObject({ state: "completed" });
	});

	test("apply refuses anything that is not a release version or latest", () => {
		const d = deployment();
		for (const bad of ["", "1.1", "v1.1.0", "1.1.0;touch-pwned", `${REPO}:evil`]) {
			expect(d.run(bad === "" ? ["apply"] : ["apply", bad]).status).not.toBe(0);
		}
		expect(d.calls()).toBe("");
	});

	test("poll consumes the app's request, reports progress, and archives it", () => {
		const d = deployment();
		writeFileSync(
			join(d.dir, "request.json"),
			request("11111111-aaaa-bbbb-cccc-222222222222", "1.2.0"),
		);
		expect(d.run(["poll"]).status).toBe(0);
		expect(d.status()).toMatchObject({
			requestId: "11111111-aaaa-bbbb-cccc-222222222222",
			state: "completed",
		});
		expect(existsSync(join(d.dir, "request.json"))).toBe(false);
		expect(existsSync(join(d.dir, "processing.json"))).toBe(false);
		expect(existsSync(join(d.dir, "done", "11111111-aaaa-bbbb-cccc-222222222222.json"))).toBe(true);
		expect(existsSync(join(d.dir, "heartbeat"))).toBe(true);
		expect(d.envTag()).toBe("1.2.0");
	});

	test("poll never lets a request choose the image (policy denial)", () => {
		const d = deployment();
		for (const hostile of [
			`${REPO}:1.2.0`,
			"evil.example/other/image:latest",
			"1.2.0 && docker run --privileged x",
			"1.2.0\\nTSUKAIMA_IMAGE_REPO=evil",
			"latest",
		]) {
			writeFileSync(
				join(d.dir, "request.json"),
				request("22222222-aaaa-bbbb-cccc-333333333333", hostile),
			);
			expect(d.run(["poll"]).status).toBe(0);
		}
		expect(d.calls()).toBe("");
		expect(d.envTag()).toBe("1.0.0");
		expect(d.status()).toMatchObject({ state: "failed" });
		expect(existsSync(join(d.dir, "request.json"))).toBe(false);
	});

	test("poll does not replay an update a dead updater left half-done (restart recovery)", () => {
		const d = deployment();
		writeFileSync(
			join(d.dir, "processing.json"),
			request("33333333-aaaa-bbbb-cccc-444444444444", "1.2.0"),
		);
		expect(d.run(["poll"]).status).toBe(0);
		expect(d.status()).toMatchObject({
			requestId: "33333333-aaaa-bbbb-cccc-444444444444",
			state: "failed",
		});
		expect(d.status().message).toContain("interrupted");
		expect(d.calls()).toBe("");
		expect(existsSync(join(d.dir, "processing.json"))).toBe(false);
	});

	test("refuses to run without a deployment root and image repository", () => {
		const d = deployment();
		expect(d.run(["poll"], { TSUKAIMA_ROOT: "" }).status).not.toBe(0);
		expect(d.run(["poll"], { TSUKAIMA_IMAGE_REPO: "" }).status).not.toBe(0);
		expect(d.run(["poll"], { TSUKAIMA_ROOT: "relative/path" }).status).not.toBe(0);
	});
});
