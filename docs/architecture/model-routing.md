# Model routing

## Providers

- Primary gateway: Magpie at `http://magpie:3425/v1`.
- Direct providers may be registered through `pi-ai` for provider-native features or fallback.
- Credentials live only in runtime secrets or provider-managed auth files.
- Provider plugins publish only enabled models through `context.models.listModels()`. Descriptors
  include capability tags, input modalities (`text`, `image`, `audio`, ...), context/output limits,
  and optional reasoning levels/defaults.

## Capability policies

Plugins and agents declare capabilities:

```ts
type ModelCapability =
  | "chat.persona"
  | "chat.fast"
  | "summarize"
  | "memory.extract"
  | "coding"
  | "vision"
  | "tool-heavy"
  | "structured-output"
  | "plugin:<name>";
```

Each policy maps a capability to one or more models:

```ts
type ModelPolicy = {
  capability: ModelCapability;
  primary: ModelRef;
  fallbacks: ModelRef[];
  thinking?: "off" | "low" | "medium" | "high";
  maxOutputTokens?: number;
  budgetPerDayUsd?: number;
  allowedTools?: string[];
};
```

Examples:

| Capability       | Typical model class                         |
| ---------------- | ------------------------------------------- |
| `chat.persona`   | Strong conversational model                 |
| `chat.fast`      | Fast model for group chat or short requests |
| `memory.extract` | Cheap model run asynchronously              |
| `summarize`      | Cheap/medium model                          |
| `coding`         | Strong code model                           |
| `vision`         | Vision-capable model                        |
| plugin-specific  | Explicit model route declared by the plugin |

## Selection

1. Resolve explicit plugin/request override.
2. Resolve conversation persona/model binding.
3. Resolve capability policy.
4. Resolve global default.
5. Apply fallback, budget, and tool restrictions.

Selection is recorded per generation. Plugin A can request `plugin:a`; feature B can request `plugin:b`; neither needs to know the provider implementation.

## Conversation model and effort

Conversation policies may store an explicit `model` and `thinking` override. Runtime settings
store separate defaults:

- `chatModel` / `chatThinking` for WebUI chats and ordinary IM conversations.
- `workspaceModel` / `workspaceThinking` for workspace (coding) sessions.

Resolution order for one turn is:

1. The conversation policy's `model` / `thinking`, when set.
2. The matching chat or workspace runtime default.
3. The active provider port's default model and the provider's default reasoning effort.

The server syncs the resolved model and pi thinking level into the durable agent document
before each turn. A provider or runtime-default change re-syncs every conversation, while a
per-conversation override survives that change until it is cleared. Clearing an override
(`model: null`, `thinking: null`) deliberately returns the conversation to its surface default.

`workspace_spawn` accepts optional `model`, `modelProvider`, and `effort` arguments. Selection
is scoped to the active provider port (the provider defaults to it), and an unknown model is
rejected rather than silently starting a workspace on a different model. A workspace created
directly through the admin API accepts the same fields.

### Sidechat classifier

The sidechat classifier is not a routing policy; plugins advertise which of their models may run
it. A descriptor that carries `chat.sidechat` (`MODEL_CAPABILITIES.sidechat` in `@tsukaima/sdk`) is
eligible, so the provider decides that a model is fast or cheap enough instead of the host
assuming every chat model fits. `openai-compatible` exposes this as a per-model toggle, on by
default.

Resolution order:

1. `conversation.sidechat.model`, when set.
2. The runtime `sidechatModelId` setting, when set.
3. The active conversation model, even when the plugin does not tag it.
4. The first `chat.sidechat` model in catalog order, when no active model exists.

Model ids are only unique per provider, so a tie prefers the active provider. Completions run
through the plugin registry (`PluginHost.completeModel`), which means a classifier model may live
on a provider other than the one serving conversations; usage is recorded under `chat.sidechat`.
An unknown or unavailable configured model falls back to the active model, and a failed or
timed-out classification always means `wait`.

The Sidechat and conversation gate selectors also accept native decision models.
`gemini-decision-1` uses Gemini Decisions with `GEMINI_API_KEY`.
`jev-latest` and pinned Jev model IDs use TypeSafe System One with `TYPESAFE_API_KEY`.
These models return a choice and confidence. The conversation model generates the reply.

Set the defaults in WebUI Settings or choose per-session overrides in Conversation Policy.
The gate model defaults to the selected Sidechat model. To let the gate consider joining an
idle group, enable the gate, undirected group replies, and the idle-group option in its policy.
Only a positive classifier result starts a soft turn in an idle group.

### Role routing

Every background role resolves through `ModelRoleResolver`
(`apps/server/src/services/model-role-routing.ts`) instead of the host picking the first catalog
entry. The roles are `decision.choice`, `decision.fast`, `chat.sidechat`, `memory.extract`, `embedding`,
`image.generate`, `image.edit`, `video.generate`, `video.image2video`, `audio.transcribe`, and
`media.understand`.

Resolution order for one role:

1. A conversation-level override, when the conversation policy sets one.
2. The `modelPolicies` entry for the role: its primary, then its fallbacks.
3. The legacy bare-id runtime setting (`gateModelId`, `sidechatModelId`, `memoryModelId`).
4. The first model in the role's capability catalog.
5. The active conversation model.

A configured id that the role's catalog does not offer never resolves to a different model: the
resolver falls through to the next step and reports which step produced the answer. Native decision
backends resolve to their own provider id. `embedding` in particular no longer loops every
registered provider blindly: a configured policy pins the provider order and the model, and
`memory.embed` records the model that actually served it.

`decision.fast` is the vision model for the device-goal Fast-Path sub-loop. It needs no environment
key: calls go through `PluginHost.completeModel` (usage recorded under `decision.fast`) against a
provider/model resolved like any other role. Enabled vision-capable chat models are automatically
eligible for this role and appear directly in WebUI Settings → Models; when none is available the
active conversation model is the last-resort fallback, and Settings warns when that fallback is not
vision-capable. Native decision backends are text-only and are never selected for this role; with no
usable model the Fast-Path reports `fast_decision_model_unconfigured` and the planner handles the
sub-goal itself.

`admin.modelRouting.get` exposes the whole picture — the full catalog, each role's eligible models,
its configured primary and fallbacks, the model currently resolved for it, how that model was
chosen, and ledger usage. WebUI Settings → Models & routing renders that view, so role selection
is never a black box. `admin.modelPolicies.delete` clears a role's policy.

## Usage and limits

- Store token/cost usage per conversation, capability, plugin, and model.
- Rate-limit channel outputs and model calls separately.
- Expose usage in admin WebUI.
- Failed provider requests are durable failures, not lost turns.
