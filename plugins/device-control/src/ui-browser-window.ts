/**
 * The repo-level tsconfig has no `DOM` lib, so `.ts` modules reach the few browser globals they
 * need through this structural view instead of the ambient `window`.
 */
export interface BrowserWindowLike {
	readonly innerHeight: number;
	readonly innerWidth: number;
	readonly isSecureContext?: boolean;
	readonly location: { readonly host: string; readonly origin: string; readonly protocol: string };
	readonly screen: { readonly availHeight: number; readonly availWidth: number };
	open(url: string, target: string, features: string): { focus(): void } | null;
}

export function getBrowserWindow(): BrowserWindowLike | null {
	const candidate = (globalThis as unknown as { readonly window?: BrowserWindowLike }).window;
	return candidate === undefined ? null : candidate;
}
