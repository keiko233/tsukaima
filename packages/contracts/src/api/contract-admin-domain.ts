import { oc } from "@orpc/contract";
import { z } from "zod";
import {
	aiProviderDeleteInputSchema,
	aiProviderDeleteOutputSchema,
	aiProviderDiscoverInputSchema,
	aiProviderDiscoverOutputSchema,
	aiProviderProfilePublicSchema,
	aiProviderUpsertInputSchema,
} from "../ai-providers.ts";
import {
	dataHygieneDeterministicInputSchema,
	dataHygieneDeterministicPassResultSchema,
	dataHygieneHealthSchema,
	dataHygieneSettingsPatchSchema,
	dataHygieneSpawnInputSchema,
	dataHygieneSpawnOutputSchema,
	dataHygieneStateSchema,
} from "../hygiene.ts";
import {
	diagnosticsDataSchema,
	logSnapshotSchema,
	modelPolicySchema,
	modelRoutingViewSchema,
} from "./diagnostics-and-settings.ts";
import {
	conversationRowSchema,
	groupDetailSchema,
	groupSummarySchema,
	modelPolicyRowSchema,
} from "./entities.ts";
import { adminGoalsContract } from "./goals.ts";
import { createLocalChatOutputSchema } from "./internal.ts";
import {
	chatSnapshotApplyResultSchema,
	chatSnapshotCreateInputSchema,
	chatSnapshotIdInputSchema,
	chatSnapshotListInputSchema,
	chatSnapshotPreviewSchema,
	chatSnapshotRowSchema,
	memoryCompactInputSchema,
	memoryCompactResultSchema,
	memoryCreateInputSchema,
	memoryGetInputSchema,
	memoryListInputSchema,
	memoryPinInputSchema,
	memoryRowSchema,
	memorySearchInputSchema,
	memorySearchResultSchema,
	memoryUpdateInputSchema,
} from "./memories-and-snapshots.ts";
import { chatSummarySchema } from "./messages.ts";
import {
	pluginConfigUpdateInputSchema,
	pluginDowngradeInputSchema,
	pluginEnabledUpdateInputSchema,
	pluginInstallInputSchema,
	pluginLifecycleInputSchema,
	pluginRowSchema,
	pluginRpcInputSchema,
	pluginUninstallInputSchema,
	pluginUpgradeInputSchema,
} from "./plugins.ts";
import {
	conversationPolicyViewSchema,
	personaBindInputSchema,
	personaBindingSchema,
	personaPromptUpdateSchema,
	personaSummarySchema,
	personaUnbindInputSchema,
	personaUnbindOutputSchema,
	personaUpsertInputSchema,
	policyGetInputSchema,
	policyHistoryInputSchema,
	policyOverrideAllInputSchema,
	policyOverrideAllOutputSchema,
	policyResetInputSchema,
	policyResetOutputSchema,
	policyRevisionSchema,
	policyUpdateInputSchema,
	promptUpdateSchema,
	promptViewSchema,
} from "./policy-and-personas.ts";
import {
	chatsCreateLocalInputSchema,
	chatsListInputSchema,
	diagnosticsLogsInputSchema,
	groupsGetInputSchema,
	modelPoliciesDeleteInputSchema,
	modelPoliciesSetInputSchema,
} from "./rpc-inputs.ts";
import {
	githubIssueSchema,
	githubLoginPollSchema,
	githubLoginStartSchema,
	githubPullRequestSchema,
	githubRunSchema,
	githubRunsInputSchema,
	githubStatusSchema,
} from "./runtime-and-repo.ts";

export const adminDomainContract = {
	goals: adminGoalsContract,
	chatSnapshot: {
		apply: oc
			.input(chatSnapshotIdInputSchema)
			.output(chatSnapshotApplyResultSchema)
			.meta({ audit: true }),
		create: oc
			.input(chatSnapshotCreateInputSchema)
			.output(chatSnapshotRowSchema)
			.meta({ audit: true }),
		get: oc.input(chatSnapshotIdInputSchema).output(chatSnapshotRowSchema.nullable()),
		list: oc.input(chatSnapshotListInputSchema).output(z.array(chatSnapshotRowSchema)),
		preview: oc.input(chatSnapshotIdInputSchema).output(chatSnapshotPreviewSchema),
	},
	chats: {
		createLocal: oc
			.input(chatsCreateLocalInputSchema)
			.output(createLocalChatOutputSchema)
			.meta({ audit: true }),
		list: oc.input(chatsListInputSchema).output(z.array(chatSummarySchema)),
	},
	conversations: {
		list: oc.output(z.array(conversationRowSchema)),
	},
	diagnostics: {
		clearLogs: oc.output(z.object({ cleared: z.number().int() })).meta({ audit: true }),
		logs: oc.input(diagnosticsLogsInputSchema).output(logSnapshotSchema),
		status: oc.output(diagnosticsDataSchema),
	},
	github: {
		issues: oc.output(z.array(githubIssueSchema)),
		loginPoll: oc.output(githubLoginPollSchema),
		loginStart: oc.output(githubLoginStartSchema),
		logout: oc.output(githubStatusSchema).meta({ audit: true }),
		pulls: oc.output(z.array(githubPullRequestSchema)),
		runs: oc.input(githubRunsInputSchema).output(z.array(githubRunSchema)),
		status: oc.output(githubStatusSchema),
	},
	hygiene: {
		check: oc.output(dataHygieneHealthSchema).meta({ audit: true }),
		runDeterministic: oc
			.input(dataHygieneDeterministicInputSchema)
			.output(dataHygieneDeterministicPassResultSchema)
			.meta({ audit: true }),
		spawn: oc
			.input(dataHygieneSpawnInputSchema)
			.output(dataHygieneSpawnOutputSchema)
			.meta({ audit: true }),
		status: oc.output(dataHygieneStateSchema),
		updateSettings: oc
			.input(dataHygieneSettingsPatchSchema)
			.output(dataHygieneStateSchema)
			.meta({ audit: true }),
	},
	groups: {
		get: oc.input(groupsGetInputSchema).output(groupDetailSchema.nullable()),
		list: oc.output(z.array(groupSummarySchema)),
	},
	memory: {
		approve: oc.input(memoryGetInputSchema).output(memoryRowSchema).meta({ audit: true }),
		compact: oc
			.input(memoryCompactInputSchema)
			.output(memoryCompactResultSchema)
			.meta({ audit: true }),
		create: oc.input(memoryCreateInputSchema).output(memoryRowSchema).meta({ audit: true }),
		expire: oc.output(z.object({ expired: z.number().int() })).meta({ audit: true }),
		get: oc.input(memoryGetInputSchema).output(memoryRowSchema.nullable()),
		list: oc.input(memoryListInputSchema).output(z.array(memoryRowSchema)),
		pin: oc.input(memoryPinInputSchema).output(memoryRowSchema).meta({ audit: true }),
		reject: oc.input(memoryGetInputSchema).output(memoryRowSchema).meta({ audit: true }),
		revoke: oc.input(memoryGetInputSchema).output(memoryRowSchema).meta({ audit: true }),
		search: oc.input(memorySearchInputSchema).output(z.array(memorySearchResultSchema)),
		update: oc.input(memoryUpdateInputSchema).output(memoryRowSchema).meta({ audit: true }),
	},
	aiProviders: {
		delete: oc
			.input(aiProviderDeleteInputSchema)
			.output(aiProviderDeleteOutputSchema)
			.meta({ audit: true }),
		discoverModels: oc.input(aiProviderDiscoverInputSchema).output(aiProviderDiscoverOutputSchema),
		list: oc.output(z.array(aiProviderProfilePublicSchema)),
		upsert: oc
			.input(aiProviderUpsertInputSchema)
			.output(aiProviderProfilePublicSchema)
			.meta({ audit: true }),
	},
	modelPolicies: {
		delete: oc
			.input(modelPoliciesDeleteInputSchema)
			.output(z.array(modelPolicySchema))
			.meta({ audit: true }),
		list: oc.output(z.array(modelPolicyRowSchema)),
		set: oc
			.input(modelPoliciesSetInputSchema)
			.output(z.array(modelPolicySchema))
			.meta({ audit: true }),
	},
	modelRouting: {
		get: oc.output(modelRoutingViewSchema),
	},
	personas: {
		bindPersona: oc
			.input(personaBindInputSchema)
			.output(personaBindingSchema)
			.meta({ audit: true }),
		bindings: oc.output(z.array(personaBindingSchema)),
		list: oc.output(z.array(personaSummarySchema)),
		unbind: oc
			.input(personaUnbindInputSchema)
			.output(personaUnbindOutputSchema)
			.meta({ audit: true }),
		updatePrompt: oc
			.input(personaPromptUpdateSchema)
			.output(personaSummarySchema)
			.meta({ audit: true }),
		upsert: oc.input(personaUpsertInputSchema).output(personaSummarySchema).meta({ audit: true }),
	},
	prompts: {
		list: oc.output(z.array(promptViewSchema)),
		update: oc.input(promptUpdateSchema).output(promptViewSchema).meta({ audit: true }),
		agentAccess: oc.output(z.boolean()),
		setAgentAccess: oc.input(z.boolean()).output(z.boolean()).meta({ audit: true }),
	},
	policies: {
		get: oc.input(policyGetInputSchema).output(conversationPolicyViewSchema),
		history: oc.input(policyHistoryInputSchema).output(z.array(policyRevisionSchema)),
		overrideAll: oc
			.input(policyOverrideAllInputSchema)
			.output(policyOverrideAllOutputSchema)
			.meta({ audit: true }),
		reset: oc
			.input(policyResetInputSchema)
			.output(policyResetOutputSchema)
			.meta({ audit: true }),
		update: oc
			.input(policyUpdateInputSchema)
			.output(conversationPolicyViewSchema)
			.meta({ audit: true }),
	},
	plugins: {
		downgrade: oc.input(pluginDowngradeInputSchema).output(pluginRowSchema).meta({ audit: true }),
		install: oc.input(pluginInstallInputSchema).output(pluginRowSchema).meta({ audit: true }),
		list: oc.output(z.array(pluginRowSchema)),
		reload: oc.input(pluginLifecycleInputSchema).output(pluginRowSchema).meta({ audit: true }),
		rpc: oc.input(pluginRpcInputSchema).output(z.unknown()).meta({ audit: true }),
		setEnabled: oc
			.input(pluginEnabledUpdateInputSchema)
			.output(pluginRowSchema)
			.meta({ audit: true }),
		uninstall: oc
			.input(pluginUninstallInputSchema)
			.output(z.object({ pluginId: z.string(), removed: z.boolean() }))
			.meta({ audit: true }),
		upgrade: oc.input(pluginUpgradeInputSchema).output(pluginRowSchema).meta({ audit: true }),
		updateConfig: oc
			.input(pluginConfigUpdateInputSchema)
			.output(
				z.object({
					config: z.record(z.string(), z.unknown()),
					secretsSet: z.array(z.string()),
				}),
			)
			.meta({ audit: true }),
	},
};
