import type { AcpProfileConfig } from "./config.ts";
import type { AcpProbeResult } from "./probe.ts";

export interface ProfileDraft extends AcpProfileConfig {
	readonly argsText: string;
	readonly envText: string;
}

export interface ProbeState {
	readonly profileId: string;
	readonly result?: AcpProbeResult;
	readonly error?: string;
}

export interface ParsedEnv {
	readonly env: Record<string, string>;
	readonly invalid: readonly string[];
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function parseArgs(text: string): string[] {
	return text
		.split(/\s+/u)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

export function parseEnvText(text: string): ParsedEnv {
	const env: Record<string, string> = {};
	const invalid: string[] = [];
	for (const line of text.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		const index = trimmed.indexOf("=");
		const key = index <= 0 ? "" : trimmed.slice(0, index).trim();
		if (key.length === 0) {
			invalid.push(trimmed);
			continue;
		}
		env[key] = trimmed.slice(index + 1).trim();
	}
	return { env, invalid };
}

export function keyValueLines(values: Readonly<Record<string, string>>): string {
	return Object.entries(values)
		.map(([key, value]) => `${key}=${value}`)
		.join("\n");
}

export function profileToDraft(profile: AcpProfileConfig): ProfileDraft {
	return {
		...profile,
		argsText: profile.args.join("\n"),
		envText: keyValueLines(profile.env),
	};
}
