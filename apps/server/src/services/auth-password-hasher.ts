import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { verifyPassword } from "better-auth/crypto";

export const TEST_FAST_KDF_PREFIX = "tsk-test-scrypt$";

const SALT_BYTES = 16;
const KEY_BYTES = 64;
const TEST_SCRYPT_OPTIONS = { N: 16, maxmem: 1024 * 1024, p: 1, r: 1 } as const;

export interface BetterAuthPasswordHasher {
	readonly hash: (password: string) => Promise<string>;
	readonly verify: (data: { readonly hash: string; readonly password: string }) => Promise<boolean>;
}

function deriveTestKey(password: string, saltHex: string): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scryptCallback(
			password.normalize("NFKC"),
			saltHex,
			KEY_BYTES,
			TEST_SCRYPT_OPTIONS,
			(error, derivedKey) => {
				if (error) {
					reject(error);
					return;
				}
				resolve(derivedKey);
			},
		);
	});
}

const testFastPasswordHasher: BetterAuthPasswordHasher = {
	hash: async (password: string): Promise<string> => {
		const saltHex = randomBytes(SALT_BYTES).toString("hex");
		const key = await deriveTestKey(password, saltHex);
		return `${TEST_FAST_KDF_PREFIX}${saltHex}:${key.toString("hex")}`;
	},
	verify: async ({ hash, password }): Promise<boolean> => {
		if (!hash.startsWith(TEST_FAST_KDF_PREFIX)) {
			return verifyPassword({ hash, password });
		}
		const payload = hash.slice(TEST_FAST_KDF_PREFIX.length);
		const separator = payload.indexOf(":");
		if (separator <= 0) return false;
		const saltHex = payload.slice(0, separator);
		const expectedHex = payload.slice(separator + 1);
		if (expectedHex.length !== KEY_BYTES * 2) return false;
		const expected = Buffer.from(expectedHex, "hex");
		if (expected.byteLength !== KEY_BYTES) return false;
		const actual = await deriveTestKey(password, saltHex);
		return timingSafeEqual(actual, expected);
	},
};

/**
 * Returns a reduced-cost salted scrypt hasher strictly under `NODE_ENV=test` (unless explicitly
 * disabled via `TSUKAIMA_TEST_FAST_KDF=0`). Production and development environments always return
 * `undefined` so Better Auth uses its native high-work-factor scrypt configuration untouched.
 */
export function resolveAuthPasswordHasher(
	env: Readonly<Record<string, string | undefined>> = process.env,
): BetterAuthPasswordHasher | undefined {
	const nodeEnv = env.NODE_ENV ?? process.env.NODE_ENV;
	if (nodeEnv !== "test") return undefined;
	if ((env.TSUKAIMA_TEST_FAST_KDF ?? process.env.TSUKAIMA_TEST_FAST_KDF) === "0") {
		return undefined;
	}
	return testFastPasswordHasher;
}
