import type { AuthChain, ToolPolicyGate } from "@tsukaima/core";
import { ExecutionTargetError } from "./execution-target-router.ts";

export const UNIFIED_ADMIN_TOOL_NAMES = ["config", "runtime_control"] as const;

export interface UnifiedConfigPort {
	get(key: string): Promise<unknown>;
	set(key: string, value: unknown): Promise<void>;
	listKeys(): Promise<readonly string[]>;
}

export interface UnifiedRuntimeControlPort {
	status(): Promise<{ readonly state: string; readonly uptimeMs: number }>;
	requestRestart(
		reason: string,
	): Promise<{ readonly scheduled: boolean; readonly restartId: string }>;
}

export interface UnifiedAdminServiceDeps {
	readonly gate: ToolPolicyGate;
	readonly configPort: UnifiedConfigPort;
	readonly runtimePort: UnifiedRuntimeControlPort;
}

/**
 * Unified semantic management tools (`config`, `runtime_control`) replacing `admin_*` naming.
 * Strictly gated by `AuthChain` (`admin.config` / `admin.runtime` + untainted admin principal).
 */
export class UnifiedAdminService {
	private readonly deps: UnifiedAdminServiceDeps;

	constructor(deps: UnifiedAdminServiceDeps) {
		this.deps = deps;
	}

	async config(
		chain: AuthChain,
		input:
			| { readonly action: "list" }
			| { readonly action: "get"; readonly key: string }
			| { readonly action: "set"; readonly key: string; readonly value: unknown },
	): Promise<unknown> {
		const decision = await this.deps.gate.evaluate({
			chain,
			toolName: "config",
			action: input.action,
			args: { action: input.action },
			requiredCapabilities: ["admin.config"],
			requiresAdmin: true,
		});
		if (!decision.allowed) {
			throw new ExecutionTargetError(
				decision.code,
				decision.reason ?? `config denied (${decision.code})`,
			);
		}
		if (input.action === "list") {
			return { keys: await this.deps.configPort.listKeys() };
		}
		if (input.action === "get") {
			return { key: input.key, value: await this.deps.configPort.get(input.key) };
		}
		await this.deps.configPort.set(input.key, input.value);
		return { key: input.key, updated: true };
	}

	async runtimeControl(
		chain: AuthChain,
		input: { readonly action: "status" } | { readonly action: "restart"; readonly reason: string },
	): Promise<unknown> {
		const decision = await this.deps.gate.evaluate({
			chain,
			toolName: "runtime_control",
			action: input.action,
			args: { action: input.action },
			requiredCapabilities: ["admin.runtime"],
			requiresAdmin: true,
		});
		if (!decision.allowed) {
			throw new ExecutionTargetError(
				decision.code,
				decision.reason ?? `runtime_control denied (${decision.code})`,
			);
		}
		if (input.action === "status") {
			return await this.deps.runtimePort.status();
		}
		return await this.deps.runtimePort.requestRestart(input.reason);
	}
}
