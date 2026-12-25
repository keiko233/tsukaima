/**
 * [LITERATURE-FIRST] Agent Workflow Memory (AWM) Parameterized Templates (ADR 0017).
 *
 * Grounded in Agent Workflow Memory (arXiv:2409.07429): induces reusable
 * parameterized UI workflow templates from successful multi-step trajectories,
 * abstracting concrete literals (emails, URLs, numbers, quoted strings) into
 * typed slots, and retrieves top-matching templates for future goals.
 */

export interface WorkflowTrajectoryStep {
	readonly action: string;
	readonly channel: "gui_act" | "exec_cli";
	readonly targetLabel: string;
}

export interface WorkflowTemplate {
	readonly appKey: string;
	readonly createdAtMs: number;
	readonly id: string;
	readonly name: string;
	readonly slots: readonly string[];
	readonly steps: readonly WorkflowTrajectoryStep[];
	readonly successCount: number;
	readonly tags: readonly string[];
}

const SLOT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "{{email}}"],
	[/https?:\/\/[^\s"'<>]+/g, "{{url}}"],
	[/\b\d{4}-\d{2}-\d{2}\b/g, "{{date}}"],
	[/"[^"]{2,64}"/g, '"{{value}}"'],
];

export function parameterizeStepLabel(label: string): {
	readonly parameterized: string;
	readonly slots: readonly string[];
} {
	let out = label;
	const found = new Set<string>();
	for (const [pattern, slot] of SLOT_RULES) {
		if (pattern.test(out)) {
			found.add(slot);
			out = out.replace(pattern, slot);
		}
		pattern.lastIndex = 0;
	}
	return { parameterized: out, slots: [...found] };
}

function tokenize(text: string): ReadonlySet<string> {
	return new Set(
		text
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.filter((token) => token.length >= 3),
	);
}

export class AwmWorkflowTemplateStore {
	private readonly templates = new Map<string, WorkflowTemplate>();

	induceFromTrajectory(input: {
		readonly appKey: string;
		readonly id: string;
		readonly name: string;
		readonly nowMs?: number | undefined;
		readonly steps: readonly WorkflowTrajectoryStep[];
		readonly tags?: readonly string[] | undefined;
	}): WorkflowTemplate {
		const slots = new Set<string>();
		const steps = input.steps.map((step) => {
			const res = parameterizeStepLabel(step.targetLabel);
			for (const slot of res.slots) slots.add(slot);
			return {
				action: step.action,
				channel: step.channel,
				targetLabel: res.parameterized,
			};
		});

		const existing = this.templates.get(input.id);
		const template: WorkflowTemplate = {
			appKey: input.appKey.toLowerCase(),
			createdAtMs: existing?.createdAtMs ?? input.nowMs ?? Date.now(),
			id: input.id,
			name: input.name,
			slots: [...slots],
			steps,
			successCount: (existing?.successCount ?? 0) + 1,
			tags: input.tags ?? [],
		};
		this.templates.set(template.id, template);
		return template;
	}

	retrieve(input: {
		readonly appKey?: string | undefined;
		readonly limit?: number | undefined;
		readonly objective: string;
	}): readonly WorkflowTemplate[] {
		const queryTokens = tokenize(input.objective);
		const normalizedApp = input.appKey?.toLowerCase();
		const scored: Array<{ readonly score: number; readonly template: WorkflowTemplate }> = [];

		for (const template of this.templates.values()) {
			const candidateTokens = tokenize(
				`${template.name} ${template.tags.join(" ")} ${template.steps.map((s) => s.targetLabel).join(" ")}`,
			);
			let overlap = 0;
			for (const token of queryTokens) {
				if (candidateTokens.has(token)) overlap += 1;
			}
			const appBonus = normalizedApp !== undefined && template.appKey === normalizedApp ? 2 : 0;
			const score = overlap + appBonus + Math.min(1, template.successCount * 0.2);
			if (overlap > 0 || appBonus > 0) {
				scored.push({ score, template });
			}
		}

		scored.sort((a, b) => b.score - a.score);
		return scored.slice(0, input.limit ?? 3).map((item) => item.template);
	}

	formatForPrompt(templates: readonly WorkflowTemplate[]): string {
		if (templates.length === 0) return "";
		return templates
			.map(
				(t) =>
					`[AWM_WORKFLOW id=${t.id} app=${t.appKey} successes=${t.successCount}] ${t.name}: ` +
					t.steps
						.map((s, idx) => `${idx + 1}.${s.channel}:${s.action}(${s.targetLabel})`)
						.join(" -> "),
			)
			.join("\n");
	}
}
