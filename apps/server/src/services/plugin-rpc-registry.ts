import type { PluginRpcRegistry as PluginRpcRegistryApi, PluginRpcHandler } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";

/**
 * Owns namespaced plugin RPC handler registration, ownership tracking, and invocation.
 */
export class PluginRpcRegistry {
	readonly #handlers = new Map<string, PluginRpcHandler>();
	readonly #owners = new Map<string, string>();
	readonly #logger: Logger;

	constructor(logger: Logger) {
		this.#logger = logger;
	}

	methods(): readonly string[] {
		return [...this.#handlers.keys()];
	}

	methodsForOwner(ownerId: string): readonly string[] {
		return [...this.#owners.entries()]
			.filter(([, owner]) => owner === ownerId)
			.map(([method]) => method);
	}

	register(pluginId: string, method: string, handler: PluginRpcHandler): () => void {
		const name = `${pluginId}.${method}`;
		if (this.#handlers.has(name)) {
			throw new Error(`Plugin RPC method ${name} is already registered`);
		}
		this.#handlers.set(name, handler);
		this.#owners.set(name, pluginId);
		return () => {
			this.#handlers.delete(name);
			this.#owners.delete(name);
		};
	}

	forPlugin(pluginId: string): PluginRpcRegistryApi {
		return {
			list: () => [...this.#handlers.keys()].map((method) => ({ method })),
			register: (method: string, handler: PluginRpcHandler): (() => void) =>
				this.register(pluginId, method, handler),
		};
	}

	async invoke(method: string, input: unknown, pluginId?: string): Promise<unknown> {
		if (pluginId !== undefined && !method.startsWith(`${pluginId}.`)) {
			throw new Error(`Plugin RPC method ${method} does not belong to ${pluginId}`);
		}
		const handler = this.#handlers.get(method);
		if (handler === undefined) throw new Error(`Unknown plugin RPC method: ${method}`);
		const owner = this.#owners.get(method) ?? pluginId;
		const startedAt = performance.now();
		this.#logger.trace("plugin RPC invoked", { method, pluginId: owner });
		try {
			const result = await handler(input);
			this.#logger.debug("plugin RPC completed", {
				durationMs: Math.round(performance.now() - startedAt),
				method,
				pluginId: owner,
			});
			return result;
		} catch (error) {
			this.#logger.warn("plugin RPC failed", {
				durationMs: Math.round(performance.now() - startedAt),
				error,
				method,
				pluginId: owner,
			});
			throw error;
		}
	}

	removeByOwner(ownerId: string): void {
		for (const [method, owner] of this.#owners) {
			if (owner !== ownerId) continue;
			this.#handlers.delete(method);
			this.#owners.delete(method);
		}
	}

	clear(): void {
		this.#handlers.clear();
		this.#owners.clear();
	}
}
