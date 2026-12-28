/**
 * Per-key async mutex serializing plugin lifecycle operations (enable, disable, reload,
 * recover, upgrade, downgrade, uninstall) so concurrent requests for the same plugin
 * never interleave.
 */
export class PluginLifecycleLock {
	readonly #locks = new Map<string, Promise<void>>();

	async run<T>(pluginId: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.#locks.get(pluginId) ?? Promise.resolve();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chained = previous.then(() => gate);
		this.#locks.set(pluginId, chained);
		await previous;
		try {
			return await operation();
		} finally {
			release();
			if (this.#locks.get(pluginId) === chained) {
				this.#locks.delete(pluginId);
			}
		}
	}
}
