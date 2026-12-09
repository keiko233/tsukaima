# Native IM runtime

## Why this exists

The Pi-shaped runtime treated a group message primarily as a request to answer. Ordinary
conversation could be stored in the domain database yet omitted from the model request, because
ambient messages were supplied through a separate, bounded observation window. The TanStack AI
migration also left turn metadata in process-local "latest run" state and allowed asynchronous
OneBot enrichment to reorder adjacent messages.

The runtime now treats IM as a durable conversation, not as a sequence of isolated prompts.
TanStack Harness owns the native conversation log and turn lifecycle; the domain database remains
the source of truth for identities, session rollover, policy, audit, and WebUI history.

## Current and target pipeline

The previous shape had three context paths that could disagree:

```text
OneBot event
  -> synchronous normalization ───────────────┐
  -> asynchronous quote/media enrichment ─────┼-> Router
                                             |
Ambient message -> domain history only        |
Direct message  -> activity window -> model    |
Turn metadata   -> process-local latest run    |
Observation     -> bounded ephemeral window ---+
```

The implemented target shape has one native conversation log:

```text
OneBot frames in transport order
  -> ordered normalization and reference/media enrichment
  -> ordered normalized-envelope emission
  -> ConversationRouter: per-chat ordered identity, policy, domain persistence
  -> TanStackConversationHost
       -> tsukaima.im.turn: durable turn controls
       -> tsukaima.im.envelope: one stable record per ambient IM message
       -> addRecordsToModelContext + logState
       -> native send, follow-up, or steer for turns that should answer
  -> TanStack middleware: native history + ephemeral turn context
  -> provider request
  -> per-operation stream state -> durable submission/reply settlement
```

## Layer responsibilities

| Layer | Responsibility | Must not do |
| --- | --- | --- |
| OneBot channel | Preserve frame order when exposing enriched envelopes | Trigger models or query domain storage |
| Router | Classify, enrich references/media, persist domain rows, call the host for every accepted IM message | Assemble a second model transcript |
| Activity aggregation | Decide when a burst becomes a turn and whether it steers | Own the only copy of an IM message |
| Native IM projection | Fold ambient records into ordered model context, deduplicate by envelope ID | Resubmit a turn or duplicate native `send` inputs |
| TanStack session | Queue, steer, recover, and own turn execution | Infer sender identity or IM authorization |
| Chat middleware | Merge the authoritative native context and add ephemeral context | Rewrite durable IM records |
| Reply services | Track expectations, delivery, and at-most-once final output | Reconstruct model history |

## Durable records and identity

`tsukaima.im.envelope` contains a fully resolved ambient `ModelMessage`, including sender labels and
ordered media parts. Its ID is `im:<conversationId>:<envelopeId>`. Observation is idempotent:
`appendRecords` is the write operation. Its duplicate receipt is `rejected: "duplicate"`, while the
reduced `logState` also avoids a redundant media resolution before retrying an existing ID.

Adjacent ambient records are projected as one user message without coalescing their durable
identities. Multimodal content is
concatenated part-by-part, so each sender's text remains beside its own image.

`tsukaima.im.turn` stores `inputId`, activity, input references, triggers, and the running request.
Prompt hooks and administrator context are rendered ephemerally and are not copied into raw IM
text. Joined steers use this durable state rather than whichever turn happened to run most
recently in the process.

## Turn rules

- Ambient messages observe native history without starting a model turn.
- Reply-bearing turns use native `session.send` with their actual content. Idle turns use `prompt`,
  busy turns use `steer` or `followUp`; no empty input or content-free continuation is needed.
- Mid-run steers use native `session.send(..., { mode: "steer" })`. `onJoin` restores the combined
  turn context for the primary and joined inputs.
- Stream bookkeeping is keyed by `operationId`. The conversation-level live run is only a view
  for existing server/UI consumers, never the identity used to settle another operation.
- Explicit cancellation retains TanStack's native semantics: a steer that has not joined is aborted,
  not silently replayed as a later reply. Recovery after a recoverable shutdown remains durable.

## Context boundaries

The native model projection and TanStack transcript are authoritative for IM content. A bounded
`observation` section remains as an ID-filtered fallback for pre-native history and notices, but is
not required to recover an ambient message and never repeats a native envelope ID.

TanStack's reset middleware retains its reset boundary. Compaction changes the projected model
context, not raw domain history. Native IM IDs must remain stable across reload, retries,
compaction, and recovery. Middleware may reconcile `config.messages` with `providerMessages` to
compensate for the current harness `sync-fold` behavior without modifying `node_modules`.

Chat and workspace sessions continue to share the host port and queue/steer semantics, but IM
envelope observation applies only to chat turns. Workspace prompts remain normal session inputs.
No coding execution tool becomes available to an ordinary IM conversation.

## Recovery and ordering invariants

1. A successfully persisted non-ignored ambient message is appended to the host before router
   ingestion succeeds.
2. Every ambient IM message needed by the next turn is present in the provider request exactly once,
   irrespective of whether the bot answered when it arrived.
3. OneBot enrichment never exposes a later frame before an earlier frame from the same transport.
4. Steer metadata is durable. Process-local operation associations only narrow a live join, and are
   not the durable source of the hooks or sender inputs.
5. An old operation's completion cannot clear or settle a newer operation's stream state.
6. Reset and compaction never reintroduce pre-reset or compacted records into model context.

## Tests

`packages/core/src/harness/native-im.test.ts` covers restart restoration and joined prompt hooks.
`submission-settlement.test.ts` and `index.test.ts` cover ambient history,
burst aggregation, sender labels, multimodal order, interruption, and recovery. The server router
test inspects the actual fake-provider request after ambient group messages. The OneBot protocol
test holds `get_msg` open while a later plain frame arrives and verifies commit order.
