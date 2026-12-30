# Changelog

Current work is recorded by calendar day. Historical entries before the current day are backfilled by week.

## 2026-12-30

Release: `v0.8.4` (stable).

- Scope privacy rules by source category across live events, replay, tool JSON and diagnostics. Validate policies offline with the bundled `dist/check-privacy.cjs` and report invalid settings without printing their values.
- Omit collector URLs from startup and export logs.

## 2026-12-10

Release: `v0.8.3` (stable).

- Add OpenClaw telemetry privacy configuration for live events, transcript and trajectory replay, traces, and diagnostic logs. Filter structured content before generating previews and later model inputs, while retaining telemetry metadata and metrics when a policy is invalid.
- Apply scoped text rules to JSON-formatted tool fields alongside rules for their structured children, before exporting tool previews and later model inputs.
- Classify reserved hidden `internal-session-effects` identities as internal requests, with a specific `skill_workshop_review` category for autonomous Skill Workshop reviews, even when their transcript is unavailable. Keep their real model-call durations and token usage without presenting them as user conversations.
- Omit empty assistant spans for these hidden internal sessions when no output was captured. Do not infer content from the originating foreground session; ordinary user requests and legacy identity handling remain unchanged.
- Clarify that total usage/cost includes both foreground and internal model calls. Request classification and missing content do not remove real usage; root summaries must not be counted again alongside their model spans.
- Update stable installation guidance to `v0.8.3`.

## 2026-11-23

Release: `v0.8.2` (stable).

- Promote the native LLM token recovery validated in `v0.8.2-rc.1`: recover missing/all-zero diagnostic usage from the matched transcript turn, preserve known usage and deduplication, and omit unknown token attributes. Telemetry implementation is unchanged from the candidate.
- Update stable installation guidance to `v0.8.2`. Real-host validation covers OpenClaw `2026.6.1` with a local streaming provider and OTLP/protobuf receiver; customer remote providers and Windows execution remain unverified.

## 2026-11-23 (release candidate)

Release: `v0.8.2-rc.1` (pre-release; stable latest remains `v0.8.1`).

- Backfill missing or all-zero native LLM token usage from the already matched transcript turn, including token metrics, without duplicating calls or assigning aggregate usage to individual spans. Omit unknown native span token attributes when diagnostics contain no usage, and tolerate absent usage during request aggregation.
- Validate the packaged plugin on a real OpenClaw `2026.6.1` gateway with a local OpenAI-compatible provider and OTLP/protobuf receiver: two requests, three native LLM calls, one tool call, and input/output token totals of 350/70. Native completion diagnostics omit usage on this host; the matching transcript supplies the recovered per-call values. This does not validate a customer's remote model provider or Windows execution.

## 2026-10-26

Release: `v0.8.1` (stable).

- Promote the fixes validated in rc.1 through rc.4: deduplicate live/replayed requests and late lifecycle events, preserve compressed SQLite user boundaries and per-call token accounting, and keep provider fallback within one logical request (#15).
- Retain native model/tool events across failed primary attempts, isolate persisted/current-call output, and preserve measured native model durations.
- Support GitHub installation without `OSS_ENDPOINT`, standalone bundled dependencies, release-sidecar installers, and candidate version pinning through the connector.
- Make the stable release available through GitHub `latest` and update installation guidance. Telemetry implementation is unchanged from rc.4; legacy-format compatibility is retained. Real-host validation covers OpenClaw 2026.10.6, not every older supported version.
- Known limitations remain: request-root terminal outcome handling discussed in #9 can retain technical OK for failed requests, and CLI completion using only `session.state` does not emit workflow-duration metrics. Windows execution remains unverified.

## 2026-10-23 (release candidate 4)

Release: `v0.8.1-rc.4` (pre-release).

### Provider Fallback Within A Logical Run

- Read SQLite run trajectory state so an external harness attempt's `session.ended` error does not finalize a logical run before a fallback provider continues with the same run ID. Require both host request termination and a matching final run artifact (or external harness success), including when that terminal record arrives after idle. An error artifact alone cannot end a still-processing request during provider switching.
- Keep all fallback model and tool events attached to the live request, instead of marking the run completed after its first failed attempt and dropping subsequent telemetry.
- Prefer persisted current-run output over cached streaming text. Native model preview enrichment now requires the matching provider/model and a transcript result within that call's end boundary; a failed attempt cannot acquire a fallback or previous answer.
- Preserve measured native model-call durations instead of extending short calls to the generic child-span display minimum, which could place a fast failed call before its root request.
- Add cross-provider fallback tests with compressed SQLite input, an attempt-error idle gap, an error-artifact processing gap, four fallback calls, four tool calls and late terminal artifacts. These tests cover the lifecycle/correlation defect tracked in #15.

## 2026-10-23 (release candidate 3)

Release: `v0.8.1-rc.3` (pre-release).

### SQLite Request Boundaries And Token Accounting

- Decode Zstd-compressed SQLite transcript events as well as plain JSON, and use the active transcript branch when present. Do not skip unreadable boundaries or reuse a stale cached SQLite snapshot.
- Reset previous assistant output, usage and completion when a new user message begins, and bind cached live output to its request. Discard empty terminal attempts with no current model, tool or output evidence instead of exporting a previous answer as a new root.
- Recognize modern per-call `usage.contextUsage.promptTokens` and retain each call's cache usage without cumulative subtraction; preserve compatibility for legacy cumulative transcripts.
- Add mixed compressed/plain, active-branch, invalid-frame, pending-turn and modern-cache fixtures, plus full-service native/replay/empty-attempt coverage with historical messages. The SQLite boundary bug caused unrelated old calls to be attached to a new request and clamped into misleading 1 ms spans.

## 2026-10-23 (release candidate 2)

Release: `v0.8.1-rc.2` (pre-release).

### GitHub Installer Compatibility

- Default the Linux/macOS installer to GitHub Releases when `OSS_ENDPOINT` is absent, matching the connector's GitHub installation flow. Retain explicit OSS, archive URL, and local archive support.
- Generate `install-release.sh` during packaging and embed the release version in both shell and PowerShell installers. A candidate installer invoked with `latest` installs its own RC archive, allowing the connector to select the candidate through `--static-base`.
- Document stable versus candidate selection and verify download routing, GTrace configuration, unrelated configuration preservation, and checksum failure protection.

## 2026-10-23 (release candidate)

Release: `v0.8.1-rc.1` (pre-release).

### Trace Replay Deduplication

- Ignore repeated message IDs and late processing notifications from closed requests, including while their root awaits asynchronous preview enrichment.
- Let observed native calls finish before transcript/trajectory fallback or request finalization, preserving native model spans and their metrics when persistence or idle notifications arrive first.
- Persist the latest 128 finalized run IDs per session to prevent snapshot revisions and delayed sidecars from replaying an already represented run after restart. Distinct runs with identical prompts remain independent requests.
- Omit bundled source-build dependencies from the prebuilt package manifest so newer OpenClaw hosts can load the standalone bundle without requiring separate OTel packages. Source dependency declarations are unchanged.

## 2026-10-23

Release: `v0.8.0` (stable).

### Metric Outcomes And Token Latency

- Normalize metric result `status` to `ok/error` across native model calls, tools, skills, and workflows. Preserve original trace terminal fields; token usage metrics keep their existing tags. Historical `completed/cancelled` metric values remain historical data.
- Distinguish native retry attempts by their observed call windows even when OpenClaw reuses a call ID, while still suppressing duplicate terminal events.
- Start independent request scopes for unqueued Gateway RPC turns and prevent transcript replay from duplicating native calls while their root awaits finalization.
- Stop defaulting unknown model outcomes to success. Preserve usage from outcome-free aggregates, but omit operation count/duration without a known outcome. Read per-turn transcript stop reasons for replay/synthetic model results and retain known model errors during finalization.
- Add the project-extension Histogram `gen_ai.client.operation.time_per_output_token` in seconds, derived once per successful native model call with valid usage and uniquely correlated observed stream progress. Skip missing, ambiguous, non-streaming, turn-level, and invalid observations without substituting zero.
- Document first-chunk mean aggregation using histogram sum/count, client-estimate limitations, and the distinction between per-call estimate distributions and individual token intervals. Verify histogram units, sums, counts, and buckets through a local OTLP/protobuf receiver.
- Known limitation: request-level terminal outcome handling from #9 remains incomplete; failed request roots can retain technical OK. This release does not resolve that request-level gap.

## 2026-10-19

### Model Call Metrics

- Preserve token usage and operation metrics when native model calls have missing or invalid first-chunk timing. Timing validation now only controls the first-chunk metric, retaining existing per-call and aggregate deduplication.
- Keep native model-call operation metrics consistent with span outcomes: failed calls use `status=error`, and completed calls use `status=completed`. Token metrics retain their existing tags.

## 2026-09-21

Release: `v0.7.4` (stable).

### GenAI Token Accounting

- Prefer OpenClaw's complete `promptTokens` for GenAI input usage, falling back to `input + cacheRead + cacheWrite` when unavailable. Provider `total` fields no longer determine whether cache is included.

## 2026-09-20

### GenAI Token Accounting

- Include OpenClaw `cacheRead` and `cacheWrite` in `gen_ai.client.token.usage` input and the corresponding GenAI input usage attributes.
- Keep output tokens unchanged and preserve separate cache read/write breakdowns.

## 2026-09-15

Release: `v0.7.3` (stable).

### OpenClaw Native LLM Trace Completion

- Export native LLM input/output transcript messages after persistence, including first-turn tool calls and subsequent turns' user, tool-call, and tool-result context.
- Export standard `gen_ai.response.time_to_first_chunk` when OpenClaw reports the native first response, without modifying LLM span duration.
- Preserve real observed runtime tool and skill durations instead of a fixed visibility window.
- Ignore unassociated `model.usage` aggregates when creating traces, preventing empty `0 ns` records without input or output while retaining available metrics and diagnostic logs.
- Add the universal Resource attribute `telemetry_version` to every trace, metric, and log. It identifies the telemetry artifact version and is populated from the release build.

## 2026-09-15

Release: `v0.7.3-rc.15` (pre-release; stable latest remains `v0.7.2`).

### Empty Aggregate Trace Filtering

- Do not create a standalone trace from an unassociated OpenClaw `model.usage` aggregate event. Such events have no owning `message.queued` request or transcript turn; they continue to contribute available aggregate metrics and diagnostic logs, but no longer appear as `0 ns` traces without input or output.
- Add the resource attribute `telemetry_version` to every exported trace, metric, and log. Its value is injected from the release artifact version and cannot be overridden by user configuration, allowing all Agent telemetry integrations to identify the collecting implementation version consistently.

## 2026-09-14

Release: `v0.7.3-rc.14` (pre-release; stable latest remains `v0.7.2`).

### Per-Model Tool Context Completion

- Correlate OpenClaw native model calls containing `:model:N` with the matching assistant transcript turn. The first tool-planning `llm` now exports its `gen_ai.output.messages` tool call, including call ID, name, and arguments; later `llm` input retains the preceding user message, tool call, and tool result.
- Runtime `tool:*` and `skill:*` spans now use their actual observed start and end timestamps instead of an artificial 120 ms duration. A 1 ms minimum is retained only for invalid or equal timestamps.
- Extend transcript-persistence retry for native LLM preview completion to about 10.7 seconds. This delays export only; it does not alter the LLM span's timestamp or duration.

## 2026-09-14

Release: `v0.7.3-rc.13` (pre-release; stable latest remains `v0.7.2`).

### SQLite Transcript Preview And Native Span Deduplication

- Read OpenClaw v2026.9.4 session transcripts from `agents/<agent>/agent/openclaw-agent.sqlite`, including ordered user and assistant transcript events. Native `llm` spans now receive `gen_ai.input.messages` and `gen_ai.output.messages` after the transcript is persisted.
- Keep one native `llm` and one terminal `assistant` span when terminal lifecycle events omit a matching `runId`. Per-request emission state is retained on the owning `invoke_agent` root span, preventing transcript replay from duplicating the native model and assistant spans.
- Verified locally against OpenClaw v2026.9.4: `invoke_agent -> llm + assistant`, native first-response latency, and standard input/output message attributes are exported together.

## 2026-09-14

Release: `v0.7.3-rc.12` (pre-release; stable latest remains `v0.7.2`).

### Transcript Preview Completion

- Delay final export of a native `llm` span for up to 1.34 seconds while its matching session transcript is persisted. When the same `runId` and a fresh user turn are available, backfill `gen_ai.input.messages` and `gen_ai.output.messages` from the transcript.
- Preserve the model's original span end timestamp and duration. Timeout, transcript read failure, shutdown, or a mismatched run falls back to export without preview rather than delaying or corrupting the trace.

## 2026-09-14

Release: `v0.7.3-rc.11` (pre-release; stable latest remains `v0.7.2`).

### Trace Completion

- Keep the terminal `assistant` span independent from transcript-model replay. A native or replayed `llm` span no longer suppresses the final assistant output span; the egress span is also retained when OpenClaw writes the transcript after the terminal diagnostic event, with output preview omitted until it is available.

## 2026-09-14

Release: `v0.7.3-rc.10` (pre-release; stable latest remains `v0.7.2`).

### Installer Runtime Resolution

- The installer now links the plugin SDK from the configured `openclaw-gateway.service` runtime before falling back to the current shell's global npm root. This prevents an older NVM-selected CLI from overriding a newer running gateway.
- Gateway restart now targets the configured systemd user service when present, avoiding configuration validation failures from a stale shell `openclaw` binary.

### First Response Timing Ordering

- Process trace lifecycle diagnostics after OpenClaw v2026.6.11's queued native `model.call.*` terminal event, so a valid `timeToFirstByteMs` is available before the corresponding LLM span is ended.

### Trace Deduplication

- Prevented a completed OpenClaw v2026.6.11 run from being exported twice when transcript replay precedes the terminal trajectory record.
- Once a transcript trace represents a run, subsequent trajectory replay advances its source cursor without creating another `invoke_agent` trace.
- Ignore a late `model.usage` event after a completed transcript replay: the replay already emitted the same LLM span and derived token/duration metrics, so processing it again would double-count telemetry as well as create a second standalone `llm` root.
- For OpenClaw versions that emit native `model.call.completed` / `model.call.error` diagnostics, create one direct `llm` child span per provider call and retain its `gen_ai.response.time_to_first_chunk`; the terminal aggregate `model.usage` event no longer creates a detached duplicate LLM trace.

### OpenClaw v2026.6.11 First Response Limitation

- The Codex/OpenAI diagnostic path in OpenClaw v2026.6.11 emits `durationMs` but omits `timeToFirstByteMs`; consequently the plugin correctly omits `gen_ai.response.time_to_first_chunk` and `gen_ai.client.operation.time_to_first_chunk` for those calls rather than misreporting total duration as first-response latency.

## 2026-09-11

Release: `v0.7.3-rc.7` (pre-release; stable latest remains `v0.7.2`).

### OpenClaw 2026.9.3 Compatibility

- Replaced the removed `openclaw/plugin-sdk` root SDK import with the supported focused `plugin-sdk/core` and `plugin-sdk/diagnostic-runtime` entry points.
- Added a release-bundle regression test that rejects a root `plugin-sdk` runtime import.
- Retain the first observed `sessionId -> sessionKey` mapping so id-only model diagnostics remain attached to the active `invoke_agent` trace.
- Fixed the plugin stop path so active requests are concluded before the OTEL SDK flushes buffered spans.

### Input Preview Privacy

- Removed consecutive `Conversation info (untrusted metadata)` and `Sender (untrusted metadata)` blocks before capturing the input preview.
- Metadata-only input now yields no preview instead of restoring the original metadata through a fallback.

### First Response Timing

- Added `gen_ai.client.operation.time_to_first_chunk` (seconds) from native model-call terminal diagnostics, with canonical low-cardinality tags and bounded per-call deduplication.
- Added standard `gen_ai.response.time_to_first_chunk` attributes (seconds) to uniquely matched runtime/transcript LLM spans, replacing the unpublished custom first-chunk event without changing span structure or duration.
- Match native model-call timing against every run ID associated with an active trace, including runtime-generated secondary IDs.
- Subscribe to OpenClaw's trusted diagnostic metadata stream, because its public plugin event stream intentionally excludes native `model.call.*` timing events.
- Encode the standard span attribute for the current trace backend as `gen_ai_response_time_to_first_chunk`; its source semantic-convention name remains `gen_ai.response.time_to_first_chunk`.
- Documented first-response observation semantics (not strict effective-token TTFT), failure samples, and omission of missing/invalid/replayed timing data.

### RC6 Validation Follow-up

- Kept `model.usage` request correlation on its terminal diagnostic timestamp while independently backdating the LLM span to the model start. This prevents a model start slightly earlier than `message.queued` from creating a second `invoke_agent` trace and leaving the LLM/Token half buffered until gateway shutdown.
- Preserved the standard first-chunk metric and LLM attribute on the unified live trace; no custom first-chunk event or duplicate timing field is emitted.
- Resolved id-only `model.usage` diagnostics to their canonical session key before transcript enrichment, restoring sanitized input previews and `gen_ai.input.messages` on the LLM/root trace when OpenClaw omits `sessionKey` from the diagnostic event.

## 2026-07-15

### Result Status Rename

- Replaced the exported canonical result field/tag with `status` across trace attributes and GenAI metric tags.
- Kept backward-compatible reads for the legacy result alias so replayed or stale upstream events still normalize into canonical `status`.
- Updated trace, metric, and protocol docs to reflect the `final_status` plus `status` split.

### Documentation Cleanup

- Removed remaining `outcome` wording from the published docs so the user-facing field/tag guidance now consistently refers to `status`.

## 2026-07-08

### Trace Structure Rollback

- Reverted the experimental `step:<index>` trace layer and stopped emitting step spans for live runtime, transcript replay, and trajectory replay.
- Restored `invoke_agent` as the direct parent of `llm`, `tool:*`, `skill:*`, and `assistant` spans.
- Removed `step_index` from emitted trace attributes and aligned the trace and metrics docs back to the flat `invoke_agent` structure.

## 2026-07-07

### Outcome Semantics Alignment

- Split turn-level `final_status` from the cross-metric result dimension to match the current GTrace AI semantic conventions.
- `final_status` now normalizes to `completed` / `cancelled` only, while the result dimension carries `completed` / `cancelled` / `error`.
- Stopped exporting `tool_result_status` as a default operation metric tag; tool and skill metrics now fold results into the unified result tag.
- Updated trajectory replay, session-idle closeout, and workflow metric derivation so failed upstream terminal values still preserve `status=error` while exposing canonical turn `final_status`.
- Updated trace and metric docs to reflect the new `final_status` / `status` semantics.

## 2026-07-01

### Metric System Restructure

- Replaced most plugin-owned `gen_ai.agent.*` and `gen_ai.runtime.*` metric emission with the current `gen_ai.workflow.duration`, `gen_ai.client.operation.duration`, and `gen_ai.client.token.usage` metric set; `gen_ai.agent.operation.count` / `gen_ai.agent.operation.duration` are retained for model/tool/skill operation compatibility.
- Changed workflow and operation duration metrics from milliseconds to seconds.
- Moved model, tool, and skill duration reporting to `gen_ai.client.operation.duration`, using official tags such as `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.tool.name`, and `gen_ai.conversation.id`. Also restored compatible `gen_ai.agent.operation.duration` in milliseconds.
- Moved model token reporting to `gen_ai.client.token.usage` and now emits only `gen_ai.token.type=input` / `output`; total and cache token values remain available on trace attributes but are no longer emitted as token metric series.
- Stopped emitting custom session aggregate metrics, runtime queue/message/webhook/session metrics, skill activation counts, and request count metrics. Operation count is now restored through `gen_ai.agent.operation.count`.
- Split skill duration metrics from generic tool duration metrics with `gen_ai.operation.name=skill` and `gen_ai.skill.name`, while regular tools continue to use `gen_ai.operation.name=execute_tool` and `gen_ai.tool.name`.
- Updated metrics documentation, field mapping notes, trace tag notes, and GTrace protocol docs to reflect the new metric set.

### Trace Span Simplification

- Removed the standalone `openclaw_request` root span and made `invoke_agent` the trace root.
- Stopped emitting standalone `dispatch_queue`, `session_processing`, and `runtime_orchestration` shell spans so traces stay focused on `invoke_agent -> llm -> tool/skill`.
- Stopped emitting standalone `channel_ingress` and `channel_egress` spans; ingress and egress context now stays on request / agent summary fields, logs, and the remaining runtime lifecycle spans.
- Updated trace documentation and tests to keep the retained span set focused on `invoke_agent`, `llm`, skill, and tool spans.
- Aligned skill trace shape with `claude-otel-plugin` by replacing the runtime `skill_call:*` wrapper with `tool:Skill -> skill:<name>`; the original OpenClaw low-level tool name is retained as `tool_original_name`.
- Replaced the incorrect `gen_ai.skill1.*` trace tags with `gen_ai.skill.*`, matching `claude-otel-plugin` skill tag naming.
- Backfilled `skill.description` / `gen_ai.skill.description` from the local `SKILL.md` when runtime skill inference happens before session skill metadata is available.
- Backfilled `gen_ai.output.messages` on replayed final `llm` spans from the session assistant text when the transcript turn lacks an explicit output preview.
- Stopped creating transcript-only `skill:*` summary spans from `invokedSkillNames`; transcript skill names now update request/run summary fields only, while real skill spans are emitted only from concrete runtime or transcript tool calls.
- Dropped completed shell traces that contain only request/session lifecycle spans and no model, tool, or transcript replay payload, preventing reset/stale-session events from appearing as separate short traces.

## 2026-06-26

### Request And Agent Span Hygiene

- Stopped writing `request_model`, `response_model`, and `usage_*` summary attributes onto `openclaw_request` and `invoke_agent`; these fields now stay on `llm` spans and metrics only.
- Kept request / agent summary spans focused on request context, final status, tools, and skills, instead of model-token aggregates.
- Removed `session_key` from session-scoped metrics and stopped emitting global `runtime_environment` resource attributes.
- Removed `session_namespace`, `session_agent`, and `session_channel` trace tags derived from `session_key`, and stopped writing `session_state` on GenAI request/runtime metrics.

### Skill Trace Tags

- Unified skill trace attributes around `skill.*` on `skill:*` / `skill_call:*` / `tool:*`, including `skill.name`, `skill.description`, `skill.path`, `skill.source.type`, and `skill_result_status`.
- Added project extension fields `gen_ai.skill.name`, `gen_ai.skill.description`, `gen_ai.skill.path`, `gen_ai.skill.source.type`, `gen_ai.skill.result_status`, and `gen_ai.skill.version` while keeping existing compatibility fields such as `skill_name`, `skill_call_id`, `skill_source`, and `skill_type`.
- Enriched session skill metadata loading so workspace and resolved skill snapshots can populate description, entry `SKILL.md` path, source type, and version on emitted spans.
- Updated trace field documentation and field mapping notes to explain the current skill-to-GenAI compatibility strategy.

## 2026-06-22

### Span Naming

- Renamed the agent execution run span from `agent_run` to `invoke_agent` so the exported trace name matches the current GenAI agent operation naming.

## 2026-06-17

### GenAI Semantic Convention Alignment

- Added official OpenTelemetry GenAI semantic attributes alongside existing compatibility fields on traces, logs, events, and metric tags, including `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.conversation.id`, `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.usage.*`, and `gen_ai.tool.*`.
- Added low-cardinality `error.type=error` on errored spans while keeping detailed error text in the OTEL span status message.
- Kept existing `gen_ai.agent.*` and `gen_ai.runtime.*` plugin metric names and `ms` duration units while adding official GenAI tag aliases for query migration.
- Added `docs/gen-ai-field-mapping.md` to document the field change relationship from existing OpenClaw-compatible fields to official GenAI semantic fields.

## 2026-06-12

### Replay Trace Marking

- Marked replay-only transcript traces with `replay_source=transcript` and `trace_completeness=partial` when a completed request has to be reconstructed without an active runtime trace.
- Marked trajectory-backed reconstructed traces with `replay_source=trajectory` and `trace_completeness=partial` so downstream queries can distinguish replay/backfill traces from normal live runtime traces.

## 2026-06-09

### OSS Install Flow

- Removed the separate `scripts/update.sh` sidecar and reverted OSS delivery back to a single `install.sh` entrypoint for both fresh installs and upgrades.
- Documented `install.sh` as the only OSS install/upgrade execution layer; release publication now uploads `install.sh` together with the versioned and latest archives, without a separate `update.sh`.
- Simplified upgrade usage so `install.sh` now reuses the existing `endpoint`, `X-Token`, install type, and plugin path from `~/.openclaw/openclaw.json` when those flags are omitted.

## 2026-06-05

### Trace Replay Correctness

- Prevented transcript replay from writing a previous request's assistant snapshot into a newer active trace when the session has already queued the next user message, fixing cross-request output mixing inside the same `session_id`.
- Stopped stale transcript update / sweep replay from reopening or duplicating traces when the replay snapshot clearly belongs to an older request window.
- Added an internal per-session request sequence/history so diagnostics events without a stable upstream request key are matched by queued-request lineage and message timing instead of always falling through to the latest active trace.
- Tightened `message.processed` / terminal `session.state` handling so stale completed snapshots no longer close the wrong active trace or attach old output previews to it.
- Removed transcript replay finalization decisions that still depended on `run_id`, so a lagging trajectory `runId` can no longer suppress a newer request window inside the same session.
- Allowed completed transcript snapshots to reconstruct a missing request trace even when no active runtime trace survived, fixing follow-up requests in the same session that previously produced no exported trace after the first round.
- Added trajectory backlog replay for completed runs so multiple follow-up requests completed between periodic sweeps are reconstructed one by one instead of collapsing to only the latest transcript snapshot.
- Persisted per-session trajectory replay source sequence and expanded periodic sweeps to recently updated sessions, preventing missed follow-up traces when transcript update callbacks or diagnostics terminal events are absent.
- Suppressed duplicate exports for the same completed request when transcript/live finalization wins before trajectory terminal lines are flushed, so the later trajectory backlog only advances replay position instead of emitting a second trace.
- Corrected trajectory terminal-source tracking so only `trace.artifacts` / `session.ended` advance replay position; non-terminal `model.completed` lines no longer clear duplicate suppression early and re-emit the same request trace.
- Buffered ended spans by `trace_id` until the request root span closes, so long or stalled requests no longer get split into multiple OTLP trace exports that can appear as duplicate partial traces in downstream UIs.
- Expanded queued-request rotation detection to treat runtime processing / egress lifecycle progress and terminal outcomes as proof that the previous request has already started, so same-session follow-up messages no longer reuse the prior trace when transcript replay is late or incomplete.
- Propagated late-arriving request `runId` values into buffered runtime lifecycle spans, so `channel_ingress`, `session_processing`, and related spans carry the same `run_id` as the request, agent, and model spans even when the identity is only known after those spans ended.
- Stripped stale transcript snapshot `runId` values from processing backfill metadata and made explicit event `runId` win over older primary IDs, preventing same-session follow-up traces from exporting root / lifecycle spans with the previous request's `run_id`.
- Kept active traces closing on terminal `message.processed` / `session.state` events even when the latest transcript snapshot is stale, so stale replay protection no longer leaves buffered roots unexported.
- Stopped auto-emitting `agent_id` and `agent_name` on trace/span attributes and trace debug summaries; explicit `resourceAttributes` / `globalTags` values are still preserved as user-supplied resource tags.
- Normalized trajectory-backed terminal statuses before emitting `final_status`, so upstream `success` values now appear as canonical `completed` in reconstructed traces and request metrics.

## 2026-05-28

### Trace Field Hygiene

- Fixed `agent_runtime` propagation on trace spans and OTEL resources so request, run, model, tool, and runtime spans consistently emit `agent_runtime=openclaw` alongside `agent_version` and `runtime_environment`.
- Removed redundant `event_tool_*` event attributes from tool lifecycle events to reduce empty-field pollution in downstream trace UIs while keeping the span-level tool attrs intact.
- Prevented transcript fallback and runtime/tool replay edge cases from reopening duplicate traces or duplicating tool spans when the same `toolCallId` was already observed.

## 2026-05-27

### Runtime Trace Semantics

- Enabled `output_summary` on `runtime_orchestration` and `channel_egress` spans while keeping `input_preview` and `output_preview` suppressed on runtime lifecycle spans.
- Renamed the planning-oriented `runtime_orchestration` phase from `pre_model` to `agent_plan` so Agent planning intent is clearer without changing any span names.
- Added `tool_provider` and `tool_namespace` on tool spans and tool operation metrics so MCP-backed tools can be queried without introducing a separate `mcp:*` span type.
- Added `tool_mcp_name` and bundle-name MCP inference on `tool:*` spans so wrappers such as `owl__exec_tool` also expose the backing MCP server and concrete MCP tool name.
- Added `tool_mcp_host` on MCP-backed tool spans and metrics, derived from configured `mcp.servers.<name>.url` and limited to the URL host only.

## 2026-05-21

### Trace Semantics

- Added `request_type`, `request_category`, and `is_internal_request` trace tags so normal user requests can be distinguished from OpenClaw internal control flows such as `Continue the OpenClaw runtime event.` and heartbeat traffic.
- Fixed `final_status` resolution for `agent_run` / `openclaw_request` close paths so trajectory-backed terminal outcomes such as `success` now map to canonical statuses like `completed` instead of falling back to `idle`.

## 2026-05-19

### OSS Release Delivery

- Restored `output/install.sh` and added `output/SKILL.md` to the release output so the OSS install entrypoint and installer stay versioned with the plugin release.
- Updated the GTrace skill to pass its `OSS_ENDPOINT` through to the installer, so the installer downloads packages from the same OSS location as the skill.
- Changed installer usage, log, and error messages to English.
- Removed the hardcoded default download host from `install.sh`; callers must pass `OSS_ENDPOINT`.

## 2026-05-18

### Documentation

- Simplified README and README_ZH install guidance around GTrace skill installation and manual OTLP configuration.
- Removed repository-managed `install.sh` / `update.sh` from the documented install and release workflow; the supported paths are now GTrace skill installation plus source/manual OTLP setup.

## 2026-05-15

### OSS Release Delivery

- Changed `latest` installs to download the unversioned `openclaw-otel-plugin.tar.gz` package while keeping versioned installs on `openclaw-otel-plugin-vX.Y.Z.tar.gz`.
- Added release output copies for the latest tarball and matching `.sha256` files for OSS publication.
- Made GTrace the default installer profile, with `--type otlp` retained as the explicit standard OTLP receiver switch.

### Trace Replay And Run Scope

- Persisted transcript replay finalization watermarks across restarts so completed historical sessions are not replayed into duplicate traces after the plugin or gateway restarts.
- Fixed completed runtime sessions so they now persist replay finalization state too; later transcript updates or sweep replays no longer regenerate a second trace for the same session/run after the original trace has already closed.
- Fixed transcript-derived cache token accounting so cumulative provider cache counters are normalized back into per-call `usage_cache_read_input_tokens` / `usage_cache_write_input_tokens`, and aggregate cache totals now sum those per-call deltas instead of replaying cumulative snapshots.
- Fixed missing `run_id` / `run_ids` propagation on normal tool, skill, transcript tool, transcript model, and synthetic model spans so runtime and replay paths now carry the same run correlation tags.
- Fixed `final_status` on `agent_run` / `openclaw_request` when a run only closes via `session.state=idle`, so completed runs no longer end with an empty terminal status if `message.processed` never arrived.
- Normalized `llm` token usage to per-call `input` / `output` plus separate cache read/write fields.
- Restored per-call `usage_total_tokens` on `llm` spans as `input + output`, and restored per-call `usage_cache_total_tokens` on `llm` spans as `cache read + cache write`.
- Tightened `session.state` close handling so the current `run_id` is marked finalized even when the transcript snapshot has not yet observed `runCompleted=true`, preventing a late transcript replay from reopening the same run as a second trace.
- Excluded internal OpenClaw heartbeat poll / `HEARTBEAT_OK` traffic from runtime request tracing, so heartbeat health checks no longer appear as duplicate user traces.
- Normalized `session_create_at` / `session_updated_at` on summary spans, removed the leaked `session_updatedAt` legacy field, and kept zero-valued summary token attrs on `openclaw_request` / `agent_run` instead of dropping them.
- Guarded `message.processed` replay against stale transcript snapshots from an older request, so a new queued message no longer emits `0 ns` ghost traces by replaying the previous request's transcript or synthetic model span.

## 2026-05-14

### Trace Debugging

- Fixed transcript fallback replay so snapshot-backed spans now carry `run_id` when a run is reconstructed from session transcript state.
- Fixed transcript-replayed `llm` spans so per-turn token usage is written back onto trace attrs, transcript-only runs now accumulate token totals onto `agent_run` / `openclaw_request` summary spans, and runtime-covered model turns are not double-counted during replay.
- Added `usage_cache_total_tokens` trace tag as the sum of `usage_cache_read_input_tokens` and `usage_cache_write_input_tokens`.
- Restored request trace grouping to session/request lineage instead of forcing one trace per `run_id`, while keeping `run_id` on emitted spans for correlation.
- Preserved the first `run_id` on request / run summary spans when a request triggers multiple internal runs, and added `run_ids` as the ordered aggregate of every observed run id on that trace.
- Simplified trace payload debugging back to a single `tracePayloadDebugEnabled` switch so enabling debug always logs the full exported payload.
- Extended trace export payload debug logs to include `run_id` alongside `trace_id`, `span_id`, and `parent_id`.

## 2026-05-12

### Installation Flow

- Fixed installer cleanup so successful installs no longer end with `tmp_dir: 未绑定的变量`.
- Bundled a CommonJS runtime entrypoint at `dist/index.cjs` for release/runtime use.
- The installer now links the host `openclaw` package into the plugin directory under `node_modules/openclaw`, so release installs reuse the local OpenClaw runtime instead of bundling the full host package into the plugin artifact.
- Added installer parameters for GTrace:
  - `--type gtrace`
  - `--endpoint`
  - `--x-token`
  - `--tag key=value`
- When `--type gtrace` is used, the installer now writes the following defaults:
  - `tracePath = v1/write/otel-llm`
  - `metricsPath = v1/write/otel-metrics`
  - `logsEnabled = false`
  - `logsPath = v1/write/otel-logs`
  - `headers.to_headless = true`
- When `--type gtrace` is used, the installer also removes `app_name` and `app_id` from the default `resourceAttributes`.
- `--type gtrace` now requires both `endpoint` and `X-Token`.
- Every `--tag key=value` is merged into `resourceAttributes`.
- Updated README and README_ZH quick-install examples to use safer chained commands.

### OTEL Metric Alignment

- Kept `gen_ai.client.token.usage` and `gen_ai.client.operation.duration` as OTEL-native metric names in documentation only; the plugin no longer writes custom token or operation data into the `gen_ai.client.*` namespace.
- Added `gen_ai.agent.request.token.input`, `gen_ai.agent.request.token.output`, and `gen_ai.agent.request.token.total` for per-request token totals emitted once when a request finishes.
- Added `gen_ai.agent.token.usage` as the plugin-owned model token usage histogram for runtime `model.usage` events and transcript / synthetic fallback replay.
- Removed legacy `openclaw.*` metric dual-write emission, keeping current reporting on the `gen_ai.client.*`, `gen_ai.agent.*`, and `gen_ai.runtime.*` namespaces.
- Added `gen_ai.agent.operation.count` and `gen_ai.agent.operation.duration` for model/tool/skill operation reporting, and removed the temporary dual-write to `gen_ai.client.operation.duration`.

## 2026-05-11

### GenAI Metrics And Tags

- Promoted `gen_ai.client.*`, `gen_ai.agent.*`, and `gen_ai.runtime.*` as the current recommended metric namespaces.
- Split session token aggregation into dedicated counters:
  - `gen_ai.agent.session.token.input`
  - `gen_ai.agent.session.token.output`
  - `gen_ai.agent.session.token.total`
- Normalized trace and metric correlation fields to canonical names such as `session_id`, `session_key`, `channel`, `provider_name`, and `request_model`.
- Removed `gen_ai.*` trace tag alias dual-write and kept canonical query fields only.
- Changed `gen_ai.client.operation.duration.operation_name` semantics to `model` / `tool` / `skill`, so tool and skill durations can be queried separately.
- Added `model_name` attribution to `operation_name=tool` so tool metrics can be correlated with the upstream model choice.

### Session And Tooling Semantics

- Fixed session total token aggregation so transcript `totalTokens` snapshots are not double-counted as cumulative totals.
- Backfilled `session_id`, `session_key`, and `channel` onto tool and skill spans when runtime events do not carry them directly.
- Unified runtime lifecycle span session resolution so lifecycle spans follow the canonical session identity.

### Packaging And Documentation

- Added release packaging, install, and update scripts for the plugin delivery workflow.
- Added `BUILDING.md` and repo-level `AGENTS.md`.
- Updated README and README_ZH to focus on current `gen_ai.*` telemetry naming and plugin installation guidance.

## 2026-05-07

### Session Metrics

- Switched session token aggregation to runtime `model.usage` events so `openclaw.session.tokens.*` no longer depends on transcript `message.usage`.
- Kept `openclaw.session.traces` on session transcript counting while preserving periodic export for active sessions.

### Trace Model

- Switched request scoping from session-level reuse to one trace per inbound user message.
- Fixed repeated `message.queued` handling so a pending run is reused instead of starting a duplicate trace.
- Added replay watermarks so the same transcript is only finalized once across `message.processed` and trailing `session.state idle` events.
- Made the model span mandatory when transcript metadata already includes `provider` and `model`, even if runtime `model.usage` is missing.
- Renamed model span resources to the fixed name `llm` instead of embedding `provider/model` in the span name.
- Switched transcript replay from one synthetic span per run to one `llm` per assistant turn, so multi-tool sessions show `model -> tool -> model` loops correctly.
- Moved per-turn transcript replay to `message.processed` first and kept `session.state idle` as a fallback-only close path.

### Runtime Lifecycle

- Added explicit runtime lifecycle spans for `channel_ingress`, `dispatch_queue`, `session_processing`, `runtime_orchestration`, and `channel_egress`.
- Split queue wait from execution time so request spans can start near the real ingress timestamp while queued work is shown separately.
- Removed standalone queue and heartbeat traces, keeping those diagnostics in metrics and logs instead.

### Skill And Tool Coverage

- Added transcript-backed skill inference for dashboard-style tool activity.
- Added `skill_call` wrapping for tool invocations such as `edit` in addition to `write` and `exec`.
- Preserved `openclaw.skill.*` attributes alongside normalized skill aliases so downstream filters can query skill names directly.

### Tooling And Tests

- Added regression coverage for request reuse, replay watermark deduplication, and transcript-first `message.processed` replay.
- Updated README and README_ZH to reflect the current trace naming and lifecycle span behavior.

## 2026-05-06

### Session Metrics

- Added session-scoped metrics with `session_id` tagging:
  - `openclaw.session.tokens.input`
  - `openclaw.session.tokens.output`
  - `openclaw.session.tokens.total`
  - `openclaw.session.traces`
- Switched session metrics from run-end emission to a scanner that only tracks active sessions on the `30s` cadence.
- Report session counters as scan-time deltas derived from transcript-backed cumulative totals, so repeated scans do not double count.

### Metrics Export

- Changed the default metrics export interval from `15s` to `30s`.
- Updated README and README_ZH examples and config reference to reflect the new default export interval and session metric behavior.

## 2026-04-28

### Trace Model

- Fixed root span naming to `openclaw_request`.
- Fixed run span naming to `agent_run`.
- Removed `assistant_message` span from the runtime model.
- Renamed runtime reasoning span from `assistant_thinking` to `thinking`.
- Changed `thinking` span attributes:
  - `span.kind` is now `thinking`
  - `session_channel` replaces the old `channel` field on the `thinking` span
  - `output_summary` replaces the old reasoning preview field
  - `output_text_length` replaces the old reasoning length field

### Fallback Behavior

- Added transcript-based fallback emission for `thinking` spans when `message.processed` is missing.
- Added transcript-based fallback emission for tool spans when runtime tool events are missing.
- Kept transcript-derived model span fallback for environments that only emit coarse session lifecycle events.

### Tooling And Tests

- Added regression coverage for transcript-driven `thinking` span emission.
- Added regression coverage for replaying transcript tool calls into synthetic tool spans.
- Updated README and README_ZH to reflect the current trace naming and span behavior.
- Backfilled older changelog entries into weekly summaries.

## Week of 2026-04-20

### Docs And Naming

- Added Dataway-oriented configuration examples and follow-up README refinements.
- Renamed session key channel-related fields for clearer normalized trace attributes.
- Continued README cleanup and usage guidance improvements.

### Session And Multi-Agent Support

- Fixed multi-agent session metadata alignment so traces can carry more accurate session context.

## Week of 2026-04-13

### Exporters And Resource Attributes

- Added configurable metrics and logs exporters.
- Unified resource attribute configuration and compatibility aliases.
- Improved exporter-side observability for OTLP delivery behavior.

### Session Tags

- Extracted structured tags from session keys, including session namespace, channel, agent, scope, and target.

## Week of 2026-04-06

### Service Architecture

- Split the OTEL plugin service into clearer modules.
- Stabilized skill tracing behavior and made trace path configuration explicit.

### Trace Semantics

- Added skill call spans in addition to summary skill spans.
- Normalized OTEL field mapping and improved support for global tags.

## Week of 2026-03-23

### OpenClaw Runtime Coverage

- Enriched OpenClaw tool trace telemetry.
- Added support for newer OpenClaw diagnostics metrics.

### Documentation

- Added bilingual README support with English and Chinese copies.

## Week of 2026-03-16

### Project Bootstrap

- Initialized the OpenClaw OTEL plugin repository and baseline implementation.
- Added early installation, build, and gateway restart guidance.
- Iterated on initial README and endpoint examples.
