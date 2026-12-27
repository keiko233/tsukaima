/**
 * Narrow mutex port shared between `UpgradeService` and `WorkspaceProposalService` so two
 * writers never mutate the live repository checkout at the same time.
 */
export interface RepositoryLockPort {
	runExclusive<T>(body: () => Promise<T>): Promise<T>;
}

/**
 * In-process FIFO async mutex for one repository checkout. Callers must not nest
 * `runExclusive` calls and must not hold it across a model run.
 */
export class RepositoryLock implements RepositoryLockPort {
	#tail: Promise<void> = Promise.resolve();

	async runExclusive<T>(body: () => Promise<T>): Promise<T> {
		const previous = this.#tail;
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.#tail = previous.then(() => current);
		await previous;
		try {
			return await body();
		} finally {
			release();
		}
	}
}
