import {
	matchesDeviceUiSelector,
	normalizedBoundsCenter,
	type DeviceActionStep,
	type DeviceActRequest,
	type DeviceActResult,
	type DeviceUiNode,
	type DeviceUiSelector,
} from "@tsukaima/contracts";
import type { DeviceDriver } from "./drivers/types.ts";

function findMatchingNode(
	nodes: readonly DeviceUiNode[] | undefined,
	targetRef: string | undefined,
	selector: DeviceUiSelector | undefined,
): DeviceUiNode | undefined {
	if (nodes === undefined || nodes.length === 0) return undefined;
	if (targetRef !== undefined) {
		const byRef = nodes.find((node) => node.ref === targetRef);
		if (byRef !== undefined) return byRef;
	}
	if (selector !== undefined) {
		const matches = nodes.filter((node) => matchesDeviceUiSelector(node, selector));
		const idx = selector.index ?? 0;
		return matches[idx];
	}
	return undefined;
}

async function resolveStepNodes(
	driver: DeviceDriver,
	targetId: string,
	step: DeviceActionStep,
	cachedNodes: readonly DeviceUiNode[] | undefined,
): Promise<{
	readonly nodes: readonly DeviceUiNode[] | undefined;
	readonly resolvedNode?: DeviceUiNode;
	readonly step: DeviceActionStep;
}> {
	if (step.kind === "pointer" || step.kind === "touch") {
		if (step.action === "path") {
			return { nodes: cachedNodes, step };
		}
		if (step.targetRef === undefined || (step.x !== undefined && step.y !== undefined)) {
			return { nodes: cachedNodes, step };
		}
		const nodes =
			cachedNodes ??
			(
				await driver.observe({
					includeFrame: false,
					includeUiTree: true,
					maxUiNodes: 150,
					somGrid: false,
					targetId,
				})
			).uiNodes;
		const matched = nodes?.find((node) => node.ref === step.targetRef);
		if (matched === undefined) {
			throw new Error(`target_ref_not_found:${step.targetRef}`);
		}
		const center = normalizedBoundsCenter(matched.bounds);
		return {
			nodes,
			resolvedNode: matched,
			step: {
				...step,
				x: step.x ?? center.x,
				y: step.y ?? center.y,
			},
		};
	}

	if (step.kind === "a11y") {
		let nodes = cachedNodes;
		let matched = findMatchingNode(nodes, step.targetRef, step.selector);
		if (matched === undefined) {
			nodes = (
				await driver.observe({
					includeFrame: false,
					includeUiTree: true,
					maxUiNodes: 180,
					somGrid: false,
					targetId,
				})
			).uiNodes;
			matched = findMatchingNode(nodes, step.targetRef, step.selector);
		}
		if (matched === undefined) {
			const desc =
				step.targetRef ??
				step.selector?.resourceId ??
				step.selector?.textContains ??
				step.selector?.labelContains ??
				step.selector?.role ??
				"a11y_target";
			throw new Error(`a11y_target_not_found:${desc}`);
		}
		return {
			nodes,
			resolvedNode: matched,
			step: {
				...step,
				targetRef: matched.ref,
			},
		};
	}

	return { nodes: cachedNodes, step };
}

async function fallbackExecuteA11yStep(
	driver: DeviceDriver,
	targetId: string,
	step: Extract<DeviceActionStep, { kind: "a11y" }>,
	node: DeviceUiNode,
): Promise<void> {
	const center = normalizedBoundsCenter(node.bounds);
	switch (step.action) {
		case "click":
		case "select":
		case "expand":
		case "collapse":
			await driver.executePrimitive(targetId, {
				action: "click",
				kind: "pointer",
				x: center.x,
				y: center.y,
			});
			return;
		case "long_click":
			await driver.executePrimitive(targetId, {
				action: "long_press",
				durationMs: step.durationMs ?? 650,
				kind: "touch",
				x: center.x,
				y: center.y,
			});
			return;
		case "focus":
			await driver.executePrimitive(targetId, {
				action: "click",
				kind: "pointer",
				x: center.x,
				y: center.y,
			});
			return;
		case "clear_text":
			await driver.executePrimitive(targetId, {
				action: "click",
				kind: "pointer",
				x: center.x,
				y: center.y,
			});
			await driver.executePrimitive(targetId, {
				action: "hotkey",
				keys: ["ctrl", "a"],
				kind: "keyboard",
			});
			await driver.executePrimitive(targetId, {
				action: "press",
				key: "BackSpace",
				kind: "keyboard",
			});
			return;
		case "set_text":
			await driver.executePrimitive(targetId, {
				action: "click",
				kind: "pointer",
				x: center.x,
				y: center.y,
			});
			if (step.text !== undefined && step.text.length > 0) {
				await driver.executePrimitive(targetId, {
					action: "type_text",
					kind: "keyboard",
					text: step.text,
				});
			}
			return;
		case "scroll_forward":
		case "scroll_backward": {
			const spanY = Math.max(180, Math.round(node.bounds.height * 0.6));
			const half = Math.round(spanY / 2);
			const fromY =
				step.action === "scroll_forward"
					? Math.min(950, center.y + half)
					: Math.max(50, center.y - half);
			const toY =
				step.action === "scroll_forward"
					? Math.max(50, center.y - half)
					: Math.min(950, center.y + half);
			await driver.executePrimitive(targetId, {
				action: "swipe",
				durationMs: step.durationMs ?? 260,
				kind: "touch",
				toX: center.x,
				toY,
				x: center.x,
				y: fromY,
			});
			return;
		}
	}
}

export async function executeMicroMacro(input: {
	readonly driver: DeviceDriver;
	readonly initialUiNodes?: readonly DeviceUiNode[];
	readonly onHumanIntervened?: (reason: string) => void;
	readonly request: DeviceActRequest;
}): Promise<DeviceActResult> {
	const { driver, onHumanIntervened, request } = input;
	let completedSteps = 0;
	let cachedNodes = input.initialUiNodes;

	for (const rawStep of request.steps) {
		if (request.yieldOnHumanInput && driver.detectHumanActivity !== undefined) {
			const humanReason = await driver.detectHumanActivity(request.targetId);
			if (humanReason !== undefined) {
				await driver.releaseAllInputs?.(request.targetId);
				onHumanIntervened?.(humanReason);
				return {
					abortedReason: `human_intervened:${humanReason}`,
					completedSteps,
					ok: false,
					targetId: request.targetId,
					totalSteps: request.steps.length,
				};
			}
		}

		if (rawStep.kind === "wait_ui") {
			const deadline = Date.now() + rawStep.timeoutMs;
			let matched = false;
			const selector: DeviceUiSelector = {
				...(rawStep.checked === undefined ? {} : { checked: rawStep.checked }),
				...(rawStep.enabled === undefined ? {} : { enabled: rawStep.enabled }),
				...(rawStep.focused === undefined ? {} : { focused: rawStep.focused }),
				...(rawStep.resourceId === undefined ? {} : { resourceId: rawStep.resourceId }),
				...(rawStep.role === undefined ? {} : { role: rawStep.role }),
				...(rawStep.textContains === undefined ? {} : { textContains: rawStep.textContains }),
			};
			while (Date.now() <= deadline) {
				const snap = await driver.observe({
					includeFrame: false,
					includeUiTree: true,
					maxUiNodes: 150,
					somGrid: false,
					targetId: request.targetId,
				});
				cachedNodes = snap.uiNodes;
				const hasMatch = (snap.uiNodes ?? []).some((node) =>
					matchesDeviceUiSelector(node, selector),
				);
				const conditionMet = rawStep.negate === true ? !hasMatch : hasMatch;
				if (conditionMet) {
					matched = true;
					break;
				}
				await Bun.sleep(100);
			}
			if (!matched) {
				return {
					abortedReason: `wait_ui_timeout:${rawStep.negate === true ? "!" : ""}${rawStep.textContains ?? rawStep.resourceId ?? rawStep.role ?? "selector"}`,
					completedSteps,
					ok: false,
					targetId: request.targetId,
					totalSteps: request.steps.length,
				};
			}
			completedSteps += 1;
			continue;
		}

		if (rawStep.kind === "assert_text") {
			const snap = await driver.observe({
				includeFrame: false,
				includeUiTree: true,
				maxUiNodes: 150,
				somGrid: false,
				targetId: request.targetId,
			});
			cachedNodes = snap.uiNodes;
			const selector: DeviceUiSelector = {
				...(rawStep.checked === undefined ? {} : { checked: rawStep.checked }),
				...(rawStep.resourceId === undefined ? {} : { resourceId: rawStep.resourceId }),
				...(rawStep.role === undefined ? {} : { role: rawStep.role }),
				textContains: rawStep.textContains,
			};
			const hasMatch = (snap.uiNodes ?? []).some((node) => matchesDeviceUiSelector(node, selector));
			const ok = rawStep.negate === true ? !hasMatch : hasMatch;
			if (!ok) {
				return {
					abortedReason: `assert_text_failed:${rawStep.negate === true ? "!" : ""}${rawStep.textContains}`,
					completedSteps,
					ok: false,
					targetId: request.targetId,
					totalSteps: request.steps.length,
				};
			}
			completedSteps += 1;
			continue;
		}

		try {
			const resolved = await resolveStepNodes(driver, request.targetId, rawStep, cachedNodes);
			cachedNodes = undefined;
			if (resolved.step.kind === "a11y" && resolved.resolvedNode !== undefined) {
				if (driver.executeAccessibilityAction !== undefined) {
					await driver.executeAccessibilityAction(
						request.targetId,
						resolved.step,
						resolved.resolvedNode,
					);
				} else {
					await fallbackExecuteA11yStep(
						driver,
						request.targetId,
						resolved.step,
						resolved.resolvedNode,
					);
				}
			} else {
				await driver.executePrimitive(request.targetId, resolved.step);
			}
			completedSteps += 1;
			if (request.settleMs > 0) await Bun.sleep(request.settleMs);
		} catch (error) {
			return {
				abortedReason: error instanceof Error ? error.message : String(error),
				completedSteps,
				ok: false,
				targetId: request.targetId,
				totalSteps: request.steps.length,
			};
		}
	}

	const observation = request.observeAfter
		? await driver.observe({
				includeFrame: true,
				includeUiTree: true,
				maxUiNodes: 80,
				somGrid: true,
				targetId: request.targetId,
			})
		: undefined;

	return {
		completedSteps,
		...(observation === undefined ? {} : { observation }),
		ok: true,
		targetId: request.targetId,
		totalSteps: request.steps.length,
	};
}
