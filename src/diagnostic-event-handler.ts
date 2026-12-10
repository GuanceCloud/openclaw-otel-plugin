import type { DiagnosticEventPayload } from "openclaw/plugin-sdk/diagnostic-runtime";
import type { ActiveRootSpan, ActiveRunSpan, MetricInstruments, SessionSnapshot, TranscriptAssistantTurn } from "./service-types.js";
import { createContentProjection, type ContentProjection } from "./telemetry-privacy.js";
import {
  addEvent,
  buildGenAiClientTokenMetricAttrs,
  buildGenAiClientModelMetricAttrs,
  durationMsToSeconds,
  endSpanSafely,
  endTimeFromStart,
  eventTime,
  isHeartbeatSessionSnapshot,
  loadSnapshotForEvent,
  MIN_VISIBLE_CHILD_MS,
  normalizeFinalStatus,
  normalizeOutcome,
  redactSensitiveText,
  recordGenAiAgentOperationMetrics,
  resolveRequestClassification,
  resolveTranscriptReplayFreshness,
  resolveUsageTokenTotals,
  setError,
  stringAttrs,
  traceAttrs,
  takeModelFirstChunkAttrs,
} from "./service-utils.js";
import {
  shouldCloseForSessionState,
  shouldCreateRootForSessionState,
  shouldSyncRootForSessionState,
} from "./trace-runtime.js";

const MAX_PROCESSING_BACKFILL_MS = 5 * 60 * 1000;

type SessionEvent = {
  sessionKey?: string;
  sessionId?: string;
  ts?: number;
  runId?: string;
};

type UserSpanEvent = SessionEvent & {
  ts: number;
  channel?: string;
  source?: string;
  queueDepth?: number;
};

type ChildSpanFactory = (
  name: string,
  evt: DiagnosticEventPayload,
  attrs: Record<string, string | number | boolean | undefined>,
  durationMs?: number,
  parentCtx?: any,
) => {
  span: any;
  root: unknown;
  effectiveDurationMs: number;
  startTime: Date;
  endTime?: Date;
};

type DiagnosticEventHandlerDeps = {
  content?: ContentProjection;
  trace: any;
  instruments: MetricInstruments;
  SpanStatusCode: any;
  SeverityNumber: any;
  cleanupExpiredRoots(): void;
  beginRequestTrace(evt: UserSpanEvent & { messageId?: string | number }): void;
  isDuplicateRequestStart?(evt: UserSpanEvent & { messageId?: string | number }, source: "message" | "processing"): boolean;
  isFinalizedRun?(evt: SessionEvent): boolean;
  getRoot(evt: SessionEvent, createIfMissing?: boolean): ActiveRootSpan | undefined;
  getRun(evt: SessionEvent, createIfMissing?: boolean): ActiveRunSpan | undefined;
  ensureUserSpan(evt: UserSpanEvent): ActiveRunSpan | undefined;
  syncRootFromRun(evt: SessionEvent): void;
  endRun(evt: SessionEvent, attrs?: Record<string, string | number | boolean>): void;
  endRoot(evt: SessionEvent, attrs?: Record<string, string | number | boolean>): void;
  clearRun(evt: SessionEvent): void;
  discardActiveRequest?(evt: SessionEvent): void;
  updateAggregateTokens(evt: {
    sessionKey?: string;
    sessionId?: string;
    runId?: string;
    turnIndex?: number;
    provider?: string;
    model?: string;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      promptTokens?: number;
      total?: number;
      totalTokens?: number;
    };
    costUsd?: number;
  }): void;
  loadSessionSnapshot(sessionKey: string | undefined): SessionSnapshot | undefined;
  resolveSessionKey?: (evt: SessionEvent) => string | undefined;
  enrichWithTranscript(
    sessionKey: string | undefined,
    attrs: Record<string, string | number | boolean | undefined>,
  ): Record<string, string | number | boolean | undefined>;
  createChildSpan: ChildSpanFactory;
  emitDiagnosticLog(
    evt: DiagnosticEventPayload,
    attrs: Record<string, string | number | boolean | undefined>,
    options?: {
      body?: string;
      severityNumber?: any;
      severityText?: string;
      context?: any;
      eventName?: string;
      exception?: unknown;
    },
  ): void;
  emitRuntimeOrchestrationSpan(
    evt: SessionEvent,
    startTs: number | undefined,
    endTs: number | undefined,
    phase: string,
    attrs?: Record<string, string | number | boolean | undefined>,
    parentCtx?: any,
  ): any;
  ensureRuntimeLifecycleSpans(
    evt: {
      sessionKey?: string;
      sessionId?: string;
      ts?: number;
      channel?: string;
      source?: string;
      outcome?: string;
    },
    options?: {
      createIfMissing?: boolean;
      startTsHint?: number;
      processingStartTs?: number;
      nextActionTs?: number;
      snapshot?: SessionSnapshot | undefined;
      outputPreview?: string;
      outputLength?: number;
      outcome?: string;
    },
  ): ActiveRunSpan | undefined;
  emitModelTurnDebugLog(payload: Record<string, unknown>): void;
  deferNativeModelSpanEnd?(options: {
    span: any;
    rootSpan?: any;
    sessionKey?: string;
    sessionId?: string;
    runId?: string;
    turnIndex?: number;
    minUserTs?: number;
    provider?: string;
    model?: string;
    usage?: TranscriptAssistantTurn["usage"];
    endTime: Date;
    finalize(): void;
  }): void;
  getActiveSkillCtx(run: ActiveRunSpan | undefined): any;
  syncTranscriptSkillSummary(evt: { sessionKey?: string; sessionId?: string; ts?: number }): void;
  emitTranscriptModelSpans(evt: SessionEvent): boolean;
  emitSyntheticModelSpan(evt: SessionEvent): void;
  emitTranscriptToolSpans(evt: SessionEvent): void;
  emitFallbackThinkingSpan(evt: SessionEvent): void;
  annotateToolLoop(evt: Extract<DiagnosticEventPayload, { type: "tool.loop" }>): boolean;
  hasReplayWatermark?(sessionKey: string | undefined, snapshot: SessionSnapshot | undefined): boolean;
  markReplayWatermark?(sessionKey: string | undefined, snapshot: SessionSnapshot | undefined): void;
  rememberTrajectoryReplayRunId?(sessionKey: string | undefined, runId: string | undefined): void;
};

export function createDiagnosticEventHandler(deps: DiagnosticEventHandlerDeps) {
  // Bound deduplication state for a long-lived gateway. OpenClaw can reuse a
  // call ID on retries, so completed attempts also include their observed window.
  const recordedFirstChunks = new Map<string, number>();
  const recordedNativeCalls = new Map<string, number>();
  const pendingTerminals = new WeakMap<ActiveRunSpan, DiagnosticEventPayload>();
  // Stream-progress events have a run ID but no call ID. Attribute them only to
  // a uniquely active call, never to a subsequent call or an overlapping one.
  const streamCalls = new Map<string, {
    scope: string;
    startedAt: number;
    receivedAt: number;
    progressTs?: number;
    ambiguous: boolean;
  }>();
  const modelCallStateTtlMs = 60 * 60 * 1000;
  let streamTrackingPausedUntil = 0;
  const streamScope = (evt: SessionEvent) => JSON.stringify([
    evt.sessionKey || evt.sessionId || "", evt.runId,
  ]);
  const streamCallKey = (evt: SessionEvent & { callId?: string }) =>
    JSON.stringify([streamScope(evt), evt.callId]);
  // model.usage is a run-level aggregate emitted after the individual provider
  // calls. Remember native calls briefly so it cannot create a duplicate root LLM.
  const recentNativeModelCalls = new Map<string, Array<{
    provider: string;
    model: string;
    endTs: number;
  }>>();
  const {
    trace,
    instruments,
    SpanStatusCode,
    SeverityNumber,
    cleanupExpiredRoots,
    beginRequestTrace,
    isDuplicateRequestStart = () => false,
    isFinalizedRun = () => false,
    getRoot,
    getRun,
    ensureUserSpan,
    syncRootFromRun,
    endRun,
    endRoot,
    clearRun,
    discardActiveRequest,
    updateAggregateTokens,
    loadSessionSnapshot,
    resolveSessionKey,
    enrichWithTranscript,
    createChildSpan,
    content = createContentProjection(),
    emitDiagnosticLog,
    emitRuntimeOrchestrationSpan,
    ensureRuntimeLifecycleSpans,
    emitModelTurnDebugLog = () => {},
    deferNativeModelSpanEnd,
    getActiveSkillCtx,
    syncTranscriptSkillSummary,
    emitTranscriptModelSpans,
    emitSyntheticModelSpan,
    emitTranscriptToolSpans,
    emitFallbackThinkingSpan,
    annotateToolLoop,
    hasReplayWatermark = () => false,
    markReplayWatermark = () => {},
    rememberTrajectoryReplayRunId = () => {},
  } = deps;

  const logDiagnosticEvent = (
    evt: DiagnosticEventPayload,
    attrs: Record<string, string | number | boolean | undefined>,
    options?: {
      body?: string;
      severityNumber?: any;
      severityText?: string;
      context?: any;
      eventName?: string;
      exception?: unknown;
    },
  ) => {
    emitDiagnosticLog(evt, attrs, {
      body: options?.body ?? evt.type,
      severityNumber: options?.severityNumber,
      severityText: options?.severityText,
      context: options?.context,
      eventName: options?.eventName ?? evt.type,
      exception: options?.exception,
    });
  };

  const resolveTranscriptRequestStartTs = (
    snapshot: SessionSnapshot | undefined,
    fallbackTs: number | undefined,
    minStartTs?: number,
  ) => {
    const minAcceptedTs = typeof fallbackTs === "number"
      ? fallbackTs - MAX_PROCESSING_BACKFILL_MS
      : undefined;
    const candidates = [
      snapshot?.lastUserTs,
      ...(snapshot?.lastRunToolCalls ?? []).map((toolCall) => toolCall.startedAt),
      ...(snapshot?.lastRunAssistantTurns ?? []).flatMap((turn) => [turn.startedAt, turn.endedAt]),
      fallbackTs,
    ].filter((value): value is number => {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return false;
      }
      if (typeof minAcceptedTs === "number" && value < minAcceptedTs) {
        return false;
      }
      return true;
    });
    if (candidates.length === 0) {
      if (typeof minStartTs === "number" && typeof fallbackTs === "number") {
        return Math.max(fallbackTs, minStartTs);
      }
      return fallbackTs;
    }
    const resolvedTs = Math.min(...candidates);
    if (typeof minStartTs === "number") {
      return Math.max(resolvedTs, minStartTs);
    }
    return resolvedTs;
  };

  const snapshotIsFreshForQueuedRequest = (
    snapshot: SessionSnapshot | undefined,
    run: ActiveRunSpan | undefined,
    fallbackTs?: number,
  ): boolean | undefined => {
    return resolveTranscriptReplayFreshness({
      snapshot,
      activeRun: run,
      fallbackTs,
      backfillWindowMs: MAX_PROCESSING_BACKFILL_MS,
    });
  };

  const resolveSnapshotFinalOutcome = (snapshot: SessionSnapshot | undefined): string | undefined => {
    const normalized = normalizeOutcome(snapshot?.runFinalStatus);
    if (!normalized) {
      return snapshot?.runCompleted === true ? "completed" : undefined;
    }
    return normalized;
  };

  const resolveSnapshotForEvent = (evt: SessionEvent): SessionSnapshot | undefined =>
    loadSnapshotForEvent(evt, loadSessionSnapshot, resolveSessionKey);

  const resolveReplaySessionKey = (
    evt: SessionEvent,
    snapshot: SessionSnapshot | undefined,
  ): string | undefined => {
    const resolved = snapshot?.sessionKey
      ?? resolveSessionKey?.(evt)
      ?? evt.sessionKey;
    return typeof resolved === "string" && resolved.trim() ? resolved.trim() : undefined;
  };

  const emitAssistantSpan = (
    evt: SessionEvent,
    run: ActiveRunSpan | undefined,
    snapshot: SessionSnapshot | undefined,
    options?: {
      outputPreview?: string;
      outputLength?: number;
      provider?: string;
      model?: string;
      ts?: number;
    },
  ) => {
    if (!run || run.assistantSpanEmitted) {
      return;
    }
    const outputPreview = options?.outputPreview ?? content.snapshotAssistant(snapshot);
    const outputLength = options?.outputLength ?? snapshot?.lastAssistantText?.length;
    const request = resolveRequestClassification({
      sessionKey: resolveSessionKey?.(evt) ?? evt.sessionKey,
      sessionId: evt.sessionId ?? snapshot?.sessionId,
      runId: evt.runId,
    });
    if ((request.requestCategory === "session_effects" || request.requestCategory === "skill_workshop_review")
      && !outputPreview && !(typeof outputLength === "number" && outputLength > 0)) return;
    const endTs = typeof options?.ts === "number"
      ? options.ts
      : typeof evt.ts === "number"
        ? evt.ts
        : Date.now();
    const startTs = Math.max(
      typeof run.modelEndTs === "number" ? run.modelEndTs : run.mainStartTs,
      run.mainStartTs + 1,
    );
    const durationMs = Math.max(endTs - startTs, 1);
    const { span, endTime } = createChildSpan(
      "assistant",
      {
        ...evt,
        ts: endTs,
      } as DiagnosticEventPayload,
      {
        session_id: evt.sessionId ?? snapshot?.sessionId,
        channel: snapshot?.lastChannel,
        ...(request.isInternalRequest ? {
          request_type: request.requestType,
          request_category: request.requestCategory,
          is_internal_request: true,
        } : {}),
        "span.kind": "output",
        "openclaw.output.preview": outputPreview,
        "openclaw.output.length": outputLength,
        "openclaw.output.kind": "text",
        "openclaw.provider": options?.provider ?? snapshot?.lastProvider,
        "openclaw.model": options?.model ?? snapshot?.lastModel,
      },
      durationMs,
      run.ctx,
    );
    span.setStatus({ code: SpanStatusCode.OK });
    span.end(endTime);
    run.assistantSpanEmitted = true;
    const root = getRoot(evt, false);
    if (root) {
      root.assistantSpanEmitted = true;
    }
  };

  const withSnapshotRunId = <T extends SessionEvent>(
    evt: T,
    snapshot: SessionSnapshot | undefined,
    snapshotFreshness?: boolean,
  ): T => {
    const existingRunId = typeof evt.runId === "string" ? evt.runId.trim() : "";
    if (existingRunId || snapshotFreshness === false) {
      return evt;
    }
    const snapshotRunId = typeof snapshot?.runId === "string" ? snapshot.runId.trim() : "";
    if (!snapshotRunId) {
      return evt;
    }
    return {
      ...evt,
      runId: snapshotRunId,
    };
  };

  const hasRunProgressedPastQueue = (run: ActiveRunSpan | undefined): boolean => {
    if (!run) {
      return false;
    }
    return Boolean(
      run.modelSpanEmitted
      || typeof run.modelEndTs === "number"
      || (typeof run.orchestrationCursorTs === "number" && run.orchestrationCursorTs > run.mainStartTs)
      || run.dispatchQueueEmitted
      || run.sessionProcessingEmitted
      || (typeof run.pendingFinalOutcome === "string" && run.pendingFinalOutcome.length > 0)
      || run.finalAttrsApplied
      || (run.usedToolNames?.size ?? 0) > 0
      || (run.aggregate?.modelCalls ?? 0) > 0
    );
  };

  const hasRunTelemetryPayload = (run: ActiveRunSpan | undefined): boolean => {
    if (!run) {
      return false;
    }
    return Boolean(
      run.modelSpanEmitted
      || run.modelSpan
      || run.modelCtx
      || typeof run.modelEndTs === "number"
      || (run.usedToolNames?.size ?? 0) > 0
      || (run.toolSpans?.size ?? 0) > 0
      || (run.transcriptAssistantTurnsEmitted ?? 0) > 0
      || (run.transcriptToolCallIds?.size ?? 0) > 0
      || (run.observedToolCallIds?.size ?? 0) > 0
      || (run.aggregate?.modelCalls ?? 0) > 0
    );
  };

  const runHasId = (run: ActiveRunSpan | undefined, runId: string | undefined): boolean =>
    Boolean(run && runId && (run.runId === runId || run.runIds?.has(runId)));

  const resolveModelTurnIndex = (callId: string | undefined, fallback: number): number => {
    const match = typeof callId === "string" ? callId.match(/:model:(\d+)$/) : undefined;
    const parsed = match ? Number(match[1]) : NaN;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed - 1 : fallback;
  };

  const rememberNativeModelCall = (
    sessionKey: string | undefined,
    provider: string | undefined,
    model: string | undefined,
    endTs: number | undefined,
  ) => {
    if (!sessionKey || !provider || !model || !Number.isFinite(endTs)) {
      return;
    }
    const cutoff = endTs! - 60_000;
    const calls = (recentNativeModelCalls.get(sessionKey) ?? [])
      .filter((call) => call.endTs >= cutoff);
    calls.push({ provider, model, endTs: endTs! });
    recentNativeModelCalls.set(sessionKey, calls.slice(-128));
  };

  const hasRecentNativeModelCall = (
    sessionKey: string | undefined,
    provider: string | undefined,
    model: string | undefined,
    endTs: number | undefined,
  ) => {
    if (!sessionKey || !provider || !model || !Number.isFinite(endTs)) {
      return false;
    }
    const calls = recentNativeModelCalls.get(sessionKey);
    if (!calls?.length) {
      return false;
    }
    const cutoff = endTs! - 60_000;
    const retained = calls.filter((call) => call.endTs >= cutoff);
    if (retained.length !== calls.length) {
      recentNativeModelCalls.set(sessionKey, retained);
    }
    return retained.some((call) => call.provider === provider
      && call.model === model
      && call.endTs <= endTs!
      && endTs! - call.endTs <= 5_000);
  };

  return function handleDiagnosticEvent(evt: DiagnosticEventPayload) {
    cleanupExpiredRoots();

    switch (evt.type) {
      case "model.call.started": {
        if (!evt.runId || !evt.callId || !Number.isFinite(evt.ts)) break;
        if (isFinalizedRun(evt)) break;
        const run = getRun(evt, false);
        if (runHasId(run, evt.runId)) {
          run!.awaitingRunTerminal = false;
          (run!.pendingNativeModelCalls ??= new Set()).add(evt.callId);
        }
        const now = Date.now();
        for (const [key, call] of streamCalls) {
          if (now - call.receivedAt >= modelCallStateTtlMs) streamCalls.delete(key);
        }
        if (now < streamTrackingPausedUntil) break;
        const key = streamCallKey(evt);
        if (streamCalls.has(key)) break;
        if (streamCalls.size >= 1000) {
          // Lost active calls would make later progress attribution ambiguous.
          // Pause rather than attributing it to an incomplete set of calls.
          streamCalls.clear();
          streamTrackingPausedUntil = now + modelCallStateTtlMs;
          break;
        }
        const scope = streamScope(evt);
        let ambiguous = false;
        for (const call of streamCalls.values()) {
          if (call.scope === scope) {
            call.ambiguous = true;
            ambiguous = true;
          }
        }
        streamCalls.set(key, { scope, startedAt: evt.ts, receivedAt: now, ambiguous });
        break;
      }
      case "run.progress": {
        if (evt.reason !== "model_call:stream_progress" || !evt.runId || !Number.isFinite(evt.ts)) break;
        const scope = streamScope(evt);
        const active = Array.from(streamCalls.values()).filter((call) => call.scope === scope);
        if (active.length === 1 && !active[0].ambiguous && evt.ts >= active[0].startedAt
          && Date.now() - active[0].receivedAt < modelCallStateTtlMs) {
          active[0].progressTs ??= evt.ts;
        }
        break;
      }
      case "model.call.completed":
      case "model.call.error": {
        if (isFinalizedRun(evt)) break;
        const nativeKey = JSON.stringify([streamCallKey(evt), evt.ts, evt.durationMs]);
        const recordedAt = Date.now();
        for (const [key, time] of recordedNativeCalls) {
          if (recordedAt - time < modelCallStateTtlMs) break;
          recordedNativeCalls.delete(key);
        }
        // A replayed terminal event must not consume a new retry's stream state.
        if (recordedNativeCalls.has(nativeKey)) break;
        const streamCall = streamCalls.get(streamCallKey(evt));
        streamCalls.delete(streamCallKey(evt));
        const status = evt.type === "model.call.error" ? "error" : "ok";
        const latencyMs = evt.timeToFirstByteMs;
        const validLatency = typeof latencyMs === "number" && Number.isFinite(latencyMs)
          && latencyMs >= 0 && Number.isFinite(evt.durationMs) && evt.durationMs >= latencyMs;
        const run = getRun(evt, false);
        if (runHasId(run, evt.runId)) {
          run!.pendingNativeModelCalls?.delete(evt.callId);
          const terminal = pendingTerminals.get(run!);
          if (terminal && !run!.pendingNativeModelCalls?.size) {
            pendingTerminals.delete(run!);
            queueMicrotask(() => handleDiagnosticEvent(terminal));
          }
        }
        const resolvedSessionKey = resolveSessionKey?.(evt) ?? evt.sessionKey;
        const usageTotals = resolveUsageTokenTotals(evt.usage);
        const hasUsage = evt.usage && Object.values(evt.usage).some((value) =>
          typeof value === "number" && Number.isFinite(value) && value >= 0);
        let emittedNativeModelSpan = false;
        if (runHasId(run, evt.runId) && evt.callId && Number.isFinite(evt.ts)
          && Number.isFinite(evt.durationMs) && evt.durationMs >= 0) {
          const timings = run.modelCallTimings ??= new Map();
          if (!timings.has(nativeKey)) {
            if (timings.size >= 1000) run.modelCallTimingsOverflow = true;
            else timings.set(nativeKey, {
              provider: evt.provider, model: evt.model,
              startTs: evt.ts - evt.durationMs, endTs: evt.ts,
              firstChunkSeconds: validLatency ? latencyMs! / 1000 : undefined,
            });
            emitModelTurnDebugLog({
              source: "native_model_call",
              session_key: evt.sessionKey,
              session_id: evt.sessionId,
              run_id: evt.runId,
              model_call_id: evt.callId,
              provider: evt.provider,
              model: evt.model,
              duration_ms: evt.durationMs,
              time_to_first_chunk_seconds: validLatency ? latencyMs! / 1000 : undefined,
            });

            if (typeof createChildSpan === "function" && run.ctx) {
              const nativeModelAttrs = enrichWithTranscript(resolvedSessionKey, {
                __suppress_session_output_preview: true,
                __suppress_session_output_summary: true,
                "openclaw.provider": evt.provider,
                "openclaw.model": evt.model,
                "openclaw.sessionKey": resolvedSessionKey,
                "openclaw.sessionId": evt.sessionId,
                "openclaw.model.call_id": evt.callId,
                "openclaw.model.api": evt.api,
                "openclaw.model.transport": evt.transport,
                "openclaw.context.limit": evt.contextTokenBudget,
                "span.kind": "model",
                "openclaw.tokens.input": hasUsage ? usageTotals.inputTokens : undefined,
                "openclaw.tokens.output": hasUsage ? usageTotals.outputTokens : undefined,
                "openclaw.tokens.total": hasUsage ? usageTotals.totalTokens : undefined,
                "openclaw.tokens.cache_read": hasUsage ? usageTotals.cacheReadTokens : undefined,
                "openclaw.tokens.cache_write": hasUsage ? usageTotals.cacheWriteTokens : undefined,
                "llm.provider": evt.provider,
                "llm.model": evt.model,
                "llm.input_tokens": hasUsage ? usageTotals.inputTokens : undefined,
                "llm.output_tokens": hasUsage ? usageTotals.outputTokens : undefined,
                ...(validLatency
                  ? { "gen_ai.response.time_to_first_chunk": latencyMs! / 1000 }
                  : {}),
              });
              const turnIndex = resolveModelTurnIndex(evt.callId, timings.size - 1);
              const { span, effectiveDurationMs, startTime, endTime } = createChildSpan(
                "llm",
                evt,
                nativeModelAttrs,
                evt.durationMs,
                run.ctx,
              );
              if (status === "error") {
                span.setStatus({ code: SpanStatusCode.ERROR });
              } else {
                span.setStatus({ code: SpanStatusCode.OK });
              }
              const resolvedEndTime = endTime ?? endTimeFromStart(startTime.getTime(), effectiveDurationMs);
              const finalizeNativeModelSpan = () => span.end(resolvedEndTime);
              if (deferNativeModelSpanEnd) {
                deferNativeModelSpanEnd({
                  span,
                  rootSpan: run.span,
                  sessionKey: resolvedSessionKey,
                  sessionId: evt.sessionId,
                  runId: evt.runId,
                  turnIndex,
                  minUserTs: run.messageQueuedTs,
                  provider: evt.provider,
                  model: evt.model,
                  usage: evt.usage,
                  endTime: resolvedEndTime,
                  finalize: finalizeNativeModelSpan,
                });
              } else {
                finalizeNativeModelSpan();
              }
              run.modelSpanEmitted = true;
              const root = getRoot(evt, false);
              if (root) {
                root.modelSpanEmitted = true;
              }
              run.modelEndTs = evt.ts;
              run.orchestrationCursorTs = evt.ts;
              updateAggregateTokens(evt);
              rememberNativeModelCall(resolvedSessionKey, evt.provider, evt.model, evt.ts);
              emittedNativeModelSpan = true;
              recordedNativeCalls.set(nativeKey, recordedAt);
              if (recordedNativeCalls.size > 10000) {
                recordedNativeCalls.delete(recordedNativeCalls.keys().next().value!);
              }
              emitModelTurnDebugLog({
                source: "native_model_span",
                trace_id: typeof span.spanContext === "function" ? span.spanContext().traceId : undefined,
                span_id: typeof span.spanContext === "function" ? span.spanContext().spanId : undefined,
                session_key: resolvedSessionKey,
                session_id: evt.sessionId,
                run_id: evt.runId,
                model_call_id: evt.callId,
                provider: evt.provider,
                model: evt.model,
                start_ts: startTime.getTime(),
                end_ts: resolvedEndTime.getTime(),
                duration_ms: effectiveDurationMs,
                time_to_first_chunk_seconds: validLatency ? latencyMs! / 1000 : undefined,
              });
            }
          }
        }
        // Usage and operation metrics do not depend on first-chunk timing.
        // A native span also suppresses the later model.usage aggregate, so
        // record its metrics before any optional timing validation can exit.
        if (emittedNativeModelSpan) {
          const metricAttrs = buildGenAiClientModelMetricAttrs(evt.provider, evt.model, {
            session_id: evt.sessionId,
            status,
          });
          recordGenAiAgentOperationMetrics(instruments, evt.durationMs, metricAttrs);
          for (const [tokenType, tokenValue] of [
            ["input", usageTotals.inputTokens],
            ["output", usageTotals.outputTokens],
          ] as const) {
            if (tokenValue > 0) {
              instruments.genAiClientTokenUsage?.record(
                tokenValue,
                buildGenAiClientTokenMetricAttrs(evt.provider, evt.model, {
                  session_id: evt.sessionId,
                  token_type: tokenType,
                }),
              );
            }
          }
        }
        if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || latencyMs < 0
          || !Number.isFinite(evt.durationMs) || evt.durationMs < latencyMs
          || !evt.runId || !evt.callId) {
          break;
        }
        const now = Date.now();
        for (const [key, recordedAt] of recordedFirstChunks) {
          if (now - recordedAt < 60 * 60 * 1000) break;
          recordedFirstChunks.delete(key);
        }
        const key = nativeKey;
        if (recordedFirstChunks.has(key)) break;
        const attrs = {
          agent_runtime: "openclaw",
          operation_name: "chat",
          provider_name: evt.provider,
          request_model: evt.model,
          status,
        };
        instruments.genAiClientTimeToFirstChunk?.record(latencyMs / 1000, attrs);
        const outputTokens = usageTotals.outputTokens;
        if (emittedNativeModelSpan && status === "ok" && evt.observationUnit !== "turn"
          && streamCall && !streamCall.ambiguous && streamCall.progressTs !== undefined
          && recordedAt - streamCall.receivedAt < modelCallStateTtlMs
          && streamCall.progressTs >= evt.ts - evt.durationMs && streamCall.progressTs <= evt.ts
          && Number.isSafeInteger(outputTokens) && outputTokens > 1) {
          instruments.genAiClientTimePerOutputToken?.record(
            (evt.durationMs - latencyMs) / (outputTokens - 1) / 1000,
            attrs,
          );
        }
        recordedFirstChunks.set(key, now);
        if (recordedFirstChunks.size > 10000) {
          recordedFirstChunks.delete(recordedFirstChunks.keys().next().value!);
        }
        break;
      }
      case "session.state": {
        let existingRun = evt.state === "processing"
          ? getRun(evt, false)
          : undefined;
        const processingSnapshot = evt.state === "processing"
          ? resolveSnapshotForEvent(evt)
          : undefined;
        if (isHeartbeatSessionSnapshot(processingSnapshot)) {
          break;
        }
        // Gateway RPC starts do not emit message.queued. Use the explicit
        // idle -> processing boundary to keep a later turn out of closed history.
        const startsUnqueuedRequest = evt.state === "processing" && evt.prevState === "idle"
          && evt.reason === "run_started" && !existingRun;
        if (startsUnqueuedRequest) {
          if (isDuplicateRequestStart(evt, "processing")) break;
          beginRequestTrace(evt);
          existingRun = ensureUserSpan(evt);
        }
        const processingSnapshotFreshness = evt.state === "processing"
          ? snapshotIsFreshForQueuedRequest(
            processingSnapshot,
            existingRun,
            evt.ts,
          )
          : undefined;
        const processingTraceTs = evt.state === "processing"
          ? resolveTranscriptRequestStartTs(processingSnapshot, evt.ts,
            existingRun?.messageQueuedTs ?? (startsUnqueuedRequest ? evt.ts : undefined))
          : evt.ts;
        const traceEvtBase = evt.state === "processing" && typeof processingTraceTs === "number"
          ? { ...evt, ts: processingTraceTs }
          : evt;
        const traceEvt = withSnapshotRunId(
          traceEvtBase,
          processingSnapshot,
          processingSnapshotFreshness,
        );
        const sessionStateAttrs = {
          "openclaw.prevState": evt.prevState,
          "openclaw.state": evt.state,
          "openclaw.reason": evt.reason ? redactSensitiveText(evt.reason) : undefined,
          "openclaw.queueDepth": evt.queueDepth,
        };
        const root = getRoot(traceEvt, shouldCreateRootForSessionState(evt.state));
        if (root) {
          addEvent(root.span, "session.state");
        }
        logDiagnosticEvent(evt, sessionStateAttrs, {
          body: `session.state ${evt.state}`,
          severityNumber: SeverityNumber.INFO,
          severityText: "INFO",
        });
        if (shouldSyncRootForSessionState(evt.state)) {
          syncRootFromRun(evt);
        }
        if (evt.state === "processing") {
          const lifecycleStartTs = typeof processingTraceTs === "number" ? processingTraceTs : evt.ts;
          const snapshotBackfilledProcessingStart = Boolean(
            typeof processingTraceTs === "number"
            && typeof evt.ts === "number"
            && processingTraceTs < evt.ts
          );
          const snapshot = processingSnapshotFreshness === false
            ? snapshotBackfilledProcessingStart && processingSnapshot
              ? { ...processingSnapshot, runId: undefined }
              : undefined
            : processingSnapshot;
          ensureUserSpan({
            sessionKey: traceEvt.sessionKey,
            sessionId: traceEvt.sessionId,
            runId: traceEvt.runId,
            ts: lifecycleStartTs ?? Date.now(),
          });
          const run = getRun({
            sessionKey: traceEvt.sessionKey,
            sessionId: traceEvt.sessionId,
            runId: traceEvt.runId,
            ts: lifecycleStartTs,
          }, true);
          if (run) {
            run.awaitingRunTerminal = false;
            if (typeof lifecycleStartTs === "number") {
              run.mainStartTs = Math.min(run.mainStartTs, lifecycleStartTs);
            }
            if (typeof evt.ts === "number") {
              run.orchestrationCursorTs = evt.ts;
            }
            ensureRuntimeLifecycleSpans(
              {
                sessionKey: traceEvt.sessionKey,
                sessionId: traceEvt.sessionId,
                runId: traceEvt.runId,
                ts: lifecycleStartTs,
                channel: snapshot?.lastChannel,
              },
              {
                createIfMissing: true,
                startTsHint: lifecycleStartTs,
                processingStartTs: evt.ts,
                nextActionTs: evt.ts + MIN_VISIBLE_CHILD_MS,
                snapshot,
              },
            );
          }
        }
        if (shouldCloseForSessionState(evt.state)) {
          const activeRun = getRun(evt, false);
          if (activeRun) activeRun.awaitingRunTerminal = true;
          if (activeRun?.pendingNativeModelCalls?.size) {
            if (pendingTerminals.get(activeRun)?.type !== "message.processed") pendingTerminals.set(activeRun, evt);
            break;
          }
          const snapshot = resolveSnapshotForEvent(evt);
          if (snapshot?.runTerminalPending && runHasId(activeRun, snapshot.runId)) break;
          const replaySessionKey = resolveReplaySessionKey(evt, snapshot);
          if (isHeartbeatSessionSnapshot(snapshot)) {
            break;
          }
          const activeRoot = getRoot(evt, false);
          const hasActiveTrace = Boolean(activeRun || activeRoot);
          const hasNativeModelSpan = activeRun?.modelSpanEmitted === true
            || activeRoot?.modelSpanEmitted === true;
          const replayAlreadyFinalized = hasReplayWatermark(replaySessionKey, snapshot);
          if (replayAlreadyFinalized && !hasActiveTrace) {
            break;
          }
          const replaySnapshotFreshness = snapshotIsFreshForQueuedRequest(snapshot, activeRun, evt.ts);
          const replaySnapshotIsFresh = replaySnapshotFreshness === true;
          if (hasActiveTrace && !hasRunTelemetryPayload(activeRun) && !replaySnapshotIsFresh) {
            // An empty attempt (for example a harness fallback) must not export
            // the previous answer as a new user trace or finalize its run ID.
            discardActiveRequest?.(evt);
            break;
          }
          const replayEvt = withSnapshotRunId(evt, snapshot, replaySnapshotFreshness);
          if (!hasActiveTrace && replaySnapshotFreshness !== true) {
            break;
          }
          let emittedTranscriptModelSpans = false;
          if (replaySnapshotIsFresh && !hasNativeModelSpan) {
            emittedTranscriptModelSpans = emitTranscriptModelSpans(replayEvt);
            emitTranscriptToolSpans(replayEvt);
            if (!emittedTranscriptModelSpans) {
              emitSyntheticModelSpan(replayEvt);
            }
            rememberTrajectoryReplayRunId(replaySessionKey, snapshot?.runId);
          }
          const replayFinalAttrs = (!hasActiveTrace && replaySnapshotIsFresh)
            ? {
              replay_source: "transcript",
              trace_completeness: "partial",
            }
            : undefined;
          ensureRuntimeLifecycleSpans(
            {
              sessionKey: replayEvt.sessionKey,
              sessionId: replayEvt.sessionId,
              runId: replayEvt.runId,
              ts: replayEvt.ts,
              channel: replaySnapshotIsFresh ? snapshot?.lastChannel : undefined,
              outcome: evt.state,
            },
            {
              createIfMissing: true,
              snapshot: replaySnapshotIsFresh ? snapshot : undefined,
              outputPreview: replaySnapshotIsFresh ? content.snapshotAssistant(snapshot) : undefined,
              outputLength: replaySnapshotIsFresh ? snapshot?.lastAssistantText?.length : undefined,
              outcome: evt.state,
            },
          );
          const shouldEmitAssistantSpan = activeRoot?.assistantSpanEmitted !== true
            && replaySnapshotFreshness !== false
            && (hasActiveTrace || snapshot?.runCompleted === true);
          if (shouldEmitAssistantSpan) {
            emitAssistantSpan(replayEvt, getRun(replayEvt, false), snapshot, {
              outputPreview: content.snapshotAssistant(snapshot),
              outputLength: snapshot?.lastAssistantText?.length,
              ts: evt.ts,
            });
          }
          if (replaySnapshotIsFresh && snapshot?.runCompleted === true) {
            markReplayWatermark(replaySessionKey, snapshot);
          }
          const finalOutcome = getRun(replayEvt, false)?.pendingFinalOutcome
            ?? (replaySnapshotIsFresh ? resolveSnapshotFinalOutcome(snapshot) : undefined);
          endRun(replayEvt, stringAttrs({
            "openclaw.state": evt.state,
            "openclaw.status": finalOutcome,
            "openclaw.reason": evt.reason ? redactSensitiveText(evt.reason) : undefined,
            ...(replayFinalAttrs ?? {}),
          }));
          endRoot(replayEvt, stringAttrs({
            "openclaw.state": evt.state,
            "openclaw.status": finalOutcome,
            "openclaw.reason": evt.reason ? redactSensitiveText(evt.reason) : undefined,
            ...(replayFinalAttrs ?? {}),
          }));
          clearRun(replayEvt);
        }
        break;
      }
      case "run.attempt": {
        const attemptAttrs = {
          run_id: evt.runId,
          "openclaw.attempt": evt.attempt,
        };
        const root = getRoot(evt, true);
        if (root) {
          addEvent(root.span, "run.attempt", attemptAttrs);
        }
        logDiagnosticEvent(evt, attemptAttrs, {
          body: `run.attempt ${evt.attempt}`,
          severityNumber: SeverityNumber.INFO,
          severityText: "INFO",
        });
        break;
      }
      case "message.queued": {
        if (isDuplicateRequestStart(evt, "message")) break;
        const snapshot = resolveSnapshotForEvent(evt);
        const requestClassification = resolveRequestClassification({
          sessionKey: resolveSessionKey?.(evt) ?? evt.sessionKey,
          sessionId: evt.sessionId ?? snapshot?.sessionId,
          runId: evt.runId,
          lastUserText: snapshot?.lastUserText,
          lastAssistantText: snapshot?.lastAssistantText,
          inputPreview: snapshot?.lastRunAssistantTurns?.at(-1)?.inputPreview,
          outputPreview: snapshot?.lastRunAssistantTurns?.at(-1)?.outputPreview,
        });
        if (requestClassification.requestCategory === "heartbeat") {
          break;
        }
        const isRuntimeContinueRequest = requestClassification.requestCategory === "runtime_continue";
        const activeRun = getRun(evt, false);
        const hasStartedExecution = hasRunProgressedPastQueue(activeRun);
        if (
          !isRuntimeContinueRequest
          && (
          activeRun
          && hasStartedExecution
          && typeof evt.ts === "number"
          && evt.ts > activeRun.mainStartTs
          )
        ) {
          const finalOutcome = activeRun.pendingFinalOutcome;
          endRun(
            {
              sessionKey: evt.sessionKey,
              sessionId: evt.sessionId,
              ts: evt.ts - 1,
            },
            stringAttrs({ "openclaw.status": finalOutcome ?? "superseded_by_next_message" }),
          );
          endRoot(
            {
              sessionKey: evt.sessionKey,
              sessionId: evt.sessionId,
              ts: evt.ts - 1,
            },
            stringAttrs({ "openclaw.status": finalOutcome ?? "superseded_by_next_message" }),
          );
          clearRun(evt);
        }
        if (!isRuntimeContinueRequest && (!activeRun || hasStartedExecution)) {
          beginRequestTrace(evt);
        }
        const queuedAttrs = {
          "openclaw.channel": evt.channel,
          "openclaw.source": evt.source,
          "openclaw.queueDepth": evt.queueDepth,
        };
        const root = getRoot(evt, !isRuntimeContinueRequest);
        if (root) {
          addEvent(root.span, "message.queued");
        }
        logDiagnosticEvent(evt, queuedAttrs, {
          body: "message.queued",
          severityNumber: SeverityNumber.INFO,
          severityText: "INFO",
        });
        const run = isRuntimeContinueRequest
          ? activeRun
          : ensureUserSpan(evt);
        if (run && typeof evt.ts === "number") {
          run.messageQueuedTs = typeof run.messageQueuedTs === "number"
            ? Math.min(run.messageQueuedTs, evt.ts)
            : evt.ts;
        }
        break;
      }
      case "model.usage": {
        const resolvedSessionKey = resolveSessionKey?.(evt) ?? evt.sessionKey;
        const snapshot = resolveSnapshotForEvent(evt);
        const resolvedSessionId = evt.sessionId ?? snapshot?.sessionId;
        // A completed transcript can be replayed before OpenClaw delivers its
        // queued model.usage event. Do not let that late event create a second
        // root trace; the transcript already contains the corresponding LLM span.
        const transcriptReplayFinalized = hasReplayWatermark(resolvedSessionKey, snapshot);
        const hasActiveTrace = Boolean(getRun(evt, false) || getRoot(evt, false));
        const suppressLateRuntimeTrace = transcriptReplayFinalized && !hasActiveTrace;
        const nativeModelCallsCovered = hasRecentNativeModelCall(
          resolvedSessionKey,
          evt.provider,
          evt.model,
          evt.ts,
        );
        const modelStartTs = typeof evt.ts === "number" && typeof evt.durationMs === "number"
          ? evt.ts - Math.max(evt.durationMs, 1)
          : evt.ts;
        const usageTotals = resolveUsageTokenTotals(evt.usage);
        const modelUsageAttrs = {
          "openclaw.channel": evt.channel,
          "openclaw.provider": evt.provider,
          "openclaw.model": evt.model,
          "openclaw.sessionKey": resolvedSessionKey,
          "openclaw.sessionId": resolvedSessionId,
          "span.kind": "model",
          "openclaw.tokens.input": usageTotals.inputTokens,
          "openclaw.tokens.output": usageTotals.outputTokens,
          "openclaw.tokens.total": usageTotals.totalTokens,
          "openclaw.tokens.cache_read": usageTotals.cacheReadTokens,
          "openclaw.tokens.cache_write": usageTotals.cacheWriteTokens,
          "openclaw.context.limit": evt.context?.limit,
          "openclaw.context.used": evt.context?.used,
          "openclaw.cost.usd": evt.costUsd,
          "llm.provider": evt.provider,
          "llm.model": evt.model,
          "llm.input_tokens": usageTotals.inputTokens,
          "llm.output_tokens": usageTotals.outputTokens,
        };
        if (suppressLateRuntimeTrace || nativeModelCallsCovered) {
          logDiagnosticEvent(evt, modelUsageAttrs, {
            body: `model.usage ${evt.provider ?? "unknown"}/${evt.model ?? "unknown"} (${nativeModelCallsCovered ? "native calls exported" : "transcript replayed"})`,
            severityNumber: SeverityNumber.INFO,
            severityText: "INFO",
          });
          break;
        }
        updateAggregateTokens({
          ...evt,
          usage: {
            ...evt.usage,
            total: usageTotals.totalTokens,
          },
        });
        const genAiModelMetricAttrs = buildGenAiClientModelMetricAttrs(
          evt.provider,
          evt.model,
          { session_id: resolvedSessionId },
        );
        const enrichedModelUsageAttrs = enrichWithTranscript(resolvedSessionKey, modelUsageAttrs);
        const tokenMetrics = [
          ["input", usageTotals.inputTokens],
          ["output", usageTotals.outputTokens],
        ] as const;
        for (const [tokenType, tokenValue] of tokenMetrics) {
          if (tokenValue > 0) {
            const genAiTokenMetricAttrs = buildGenAiClientTokenMetricAttrs(evt.provider, evt.model, {
              session_id: resolvedSessionId,
              token_type: tokenType,
            });
            instruments.genAiClientTokenUsage?.record(
              tokenValue,
              genAiTokenMetricAttrs,
            );
          }
        }
        if (typeof evt.durationMs === "number") {
          recordGenAiAgentOperationMetrics(
            instruments,
            evt.durationMs,
            genAiModelMetricAttrs,
          );
        }
        // model.usage is a process-level aggregate event in some OpenClaw
        // versions. Without a request opened by message.queued it has neither
        // a trustworthy duration nor a user/transcript turn, so it must not
        // bootstrap a standalone empty trace.
        if (!hasActiveTrace) {
          logDiagnosticEvent(evt, modelUsageAttrs, {
            body: `model.usage ${evt.provider ?? "unknown"}/${evt.model ?? "unknown"} (unassociated; metrics only)`,
            severityNumber: SeverityNumber.INFO,
            severityText: "INFO",
          });
          break;
        }
        const run = ensureRuntimeLifecycleSpans(
          evt,
          {
            createIfMissing: false,
            startTsHint: modelStartTs,
            processingStartTs: modelStartTs,
            nextActionTs: typeof modelStartTs === "number" ? modelStartTs + MIN_VISIBLE_CHILD_MS : undefined,
          },
        );
        if (run && typeof run.orchestrationCursorTs === "number" && typeof modelStartTs === "number"
          && modelStartTs > run.orchestrationCursorTs) {
          emitRuntimeOrchestrationSpan(
            evt,
            run.orchestrationCursorTs,
            modelStartTs,
            "agent_plan",
            {
              "openclaw.provider": evt.provider,
              "openclaw.model": evt.model,
            },
            getActiveSkillCtx(run) ?? run.ctx,
          );
        }
        if (run?.modelSpan) {
          run.modelSpan.setAttributes(traceAttrs({
            ...enrichedModelUsageAttrs,
            ...takeModelFirstChunkAttrs(run, evt.provider, evt.model, run.modelStartTs, evt.ts),
            session_update_time: evt.ts,
          }));
          run.modelSpan.setStatus({ code: SpanStatusCode.OK });
          endSpanSafely(run.modelSpan, eventTime(evt.ts));
          emitModelTurnDebugLog({
            source: "runtime",
            trace_id: typeof run.modelSpan.spanContext === "function" ? run.modelSpan.spanContext().traceId : undefined,
            span_id: typeof run.modelSpan.spanContext === "function" ? run.modelSpan.spanContext().spanId : undefined,
            session_key: resolvedSessionKey,
            session_id: evt.sessionId,
            provider: evt.provider,
            model: evt.model,
            start_ts: run.modelStartTs,
            end_ts: evt.ts,
            duration_ms: typeof run.modelStartTs === "number" && typeof evt.ts === "number"
              ? Math.max(evt.ts - run.modelStartTs, 1)
              : evt.durationMs,
            input_preview: enrichedModelUsageAttrs["openclaw.input.preview"],
            output_preview: enrichedModelUsageAttrs["openclaw.output.preview"],
            output_kind: enrichedModelUsageAttrs["openclaw.output.kind"],
          });
          run.modelSpan = undefined;
          run.modelEndTs = evt.ts;
          run.orchestrationCursorTs = evt.ts;
        } else {
          const { span, effectiveDurationMs, startTime, endTime } = createChildSpan(
            "llm",
            evt,
            {
              ...enrichedModelUsageAttrs,
              ...takeModelFirstChunkAttrs(run, evt.provider, evt.model, modelStartTs, evt.ts),
            },
            evt.durationMs,
            getActiveSkillCtx(run) ?? run?.ctx,
          );
          span.setStatus({ code: SpanStatusCode.OK });
          span.end(endTime ?? endTimeFromStart(startTime.getTime(), effectiveDurationMs));
          if (run) {
            run.modelCtx = trace.setSpan(getActiveSkillCtx(run) ?? run.ctx, span);
            run.modelStartTs = startTime.getTime();
            run.modelEndTs = (endTime ?? endTimeFromStart(startTime.getTime(), effectiveDurationMs)).getTime();
            run.modelSpanEmitted = true;
            run.orchestrationCursorTs = run.modelEndTs;
          }
          emitModelTurnDebugLog({
            source: "runtime",
            trace_id: typeof span.spanContext === "function" ? span.spanContext().traceId : undefined,
            span_id: typeof span.spanContext === "function" ? span.spanContext().spanId : undefined,
            session_key: resolvedSessionKey,
            session_id: evt.sessionId,
            provider: evt.provider,
            model: evt.model,
            start_ts: startTime.getTime(),
            end_ts: (endTime ?? endTimeFromStart(startTime.getTime(), effectiveDurationMs)).getTime(),
            duration_ms: effectiveDurationMs,
            input_preview: enrichedModelUsageAttrs["openclaw.input.preview"],
            output_preview: enrichedModelUsageAttrs["openclaw.output.preview"],
            output_kind: enrichedModelUsageAttrs["openclaw.output.kind"],
          });
        }
        logDiagnosticEvent(evt, modelUsageAttrs, {
          body: `model.usage ${evt.provider ?? "unknown"}/${evt.model ?? "unknown"}`,
          severityNumber: SeverityNumber.INFO,
          severityText: "INFO",
          context: run?.modelCtx ?? getActiveSkillCtx(run) ?? run?.ctx,
        });
        break;
      }
      case "message.processed": {
        const activeRun = getRun(evt, false);
        if (activeRun) activeRun.awaitingRunTerminal = true;
        if (activeRun?.pendingNativeModelCalls?.size) {
          pendingTerminals.set(activeRun, evt);
          break;
        }
        const snapshot = resolveSnapshotForEvent(evt);
        if (snapshot?.runTerminalPending && runHasId(activeRun, snapshot.runId)) break;
        const replaySessionKey = resolveReplaySessionKey(evt, snapshot);
        if (isHeartbeatSessionSnapshot(snapshot)) {
          break;
        }
        const activeRoot = getRoot(evt, false);
        const hasActiveTrace = Boolean(activeRun || activeRoot);
        const hasNativeModelSpan = activeRun?.modelSpanEmitted === true
          || activeRoot?.modelSpanEmitted === true;
        const replayAlreadyFinalized = hasReplayWatermark(replaySessionKey, snapshot);
        const replaySnapshotFreshness = snapshotIsFreshForQueuedRequest(snapshot, activeRun, evt.ts);
        const replaySnapshotIsFresh = replaySnapshotFreshness === true;
        const replayEvt = withSnapshotRunId(evt, snapshot, replaySnapshotFreshness);
        const replaySnapshotCompleted = snapshot?.runCompleted === true;
        const shouldEmitAssistantSpan = activeRoot?.assistantSpanEmitted !== true
          && replaySnapshotFreshness !== false
          && (hasActiveTrace || replaySnapshotCompleted);
        const replaySnapshotOutputPreview = replaySnapshotIsFresh
          ? content.snapshotAssistant(snapshot)
          : undefined;
        const processedAttrs = {
          "openclaw.channel": evt.channel,
          "openclaw.messageId": evt.messageId ? String(evt.messageId) : undefined,
          "openclaw.chatId": evt.chatId ? String(evt.chatId) : undefined,
          "openclaw.status": evt.outcome,
          "openclaw.reason": evt.reason ? redactSensitiveText(evt.reason) : undefined,
          "span.kind": "output",
          "openclaw.output.preview": replaySnapshotOutputPreview,
          "openclaw.output.length": replaySnapshotIsFresh ? snapshot?.lastAssistantText?.length : undefined,
          "openclaw.provider": replaySnapshotIsFresh ? snapshot?.lastProvider : undefined,
          "openclaw.model": replaySnapshotIsFresh ? snapshot?.lastModel : undefined,
        };
        const shouldAttemptReplay = (
          (!replayAlreadyFinalized || hasActiveTrace)
          && !hasNativeModelSpan
          && replaySnapshotIsFresh
          && (hasActiveTrace || replaySnapshotCompleted)
        );
        let emittedReplayPayload = false;
        let emittedTranscriptModelSpans = false;
        if (shouldAttemptReplay) {
          syncTranscriptSkillSummary(replayEvt);
          emittedTranscriptModelSpans = emitTranscriptModelSpans(replayEvt);
          if (emittedTranscriptModelSpans) {
            emitTranscriptToolSpans(replayEvt);
            emittedReplayPayload = true;
          } else {
            emitSyntheticModelSpan(replayEvt);
            emittedReplayPayload = true;
          }
          if (emittedReplayPayload) {
            rememberTrajectoryReplayRunId(replaySessionKey, snapshot?.runId);
          }
        }
        if (replayAlreadyFinalized && !hasActiveTrace) {
          break;
        }
        if (replaySnapshotFreshness === false && !hasActiveTrace) {
          break;
        }
        const run = ensureRuntimeLifecycleSpans(replayEvt, {
          createIfMissing: true,
          snapshot: replaySnapshotIsFresh ? snapshot : undefined,
          outputPreview: replaySnapshotOutputPreview,
          outputLength: replaySnapshotIsFresh ? snapshot?.lastAssistantText?.length : undefined,
          outcome: evt.outcome,
        });
        if (shouldEmitAssistantSpan) {
          emitAssistantSpan(replayEvt, run, snapshot, {
            outputPreview: replaySnapshotOutputPreview ?? content.snapshotAssistant(snapshot),
            outputLength: snapshot?.lastAssistantText?.length,
            ts: evt.ts,
          });
        }
        logDiagnosticEvent(evt, processedAttrs, {
          body: `message.processed ${evt.outcome}`,
          severityNumber: evt.outcome === "error" ? SeverityNumber.ERROR : SeverityNumber.INFO,
          severityText: evt.outcome === "error" ? "ERROR" : "INFO",
          context: run?.modelCtx ?? getActiveSkillCtx(run) ?? run?.ctx,
          exception: evt.outcome === "error" ? evt.error ?? evt.reason : undefined,
        });
        syncRootFromRun(replayEvt);
        if (run) {
          run.pendingFinalOutcome = evt.outcome;
          run.lastTouchedAt = Date.now();
        }
        if (
          evt.outcome === "completed"
          && !emittedReplayPayload
          && !hasRunTelemetryPayload(run)
        ) {
          discardActiveRequest?.(replayEvt);
          break;
        }
        if (replaySnapshotIsFresh && snapshot?.runCompleted === true) {
          markReplayWatermark(replaySessionKey, snapshot);
        }
        break;
      }
      case "webhook.received": {
        const webhookReceivedAttrs = {
          "openclaw.channel": evt.channel,
          "openclaw.webhook": evt.updateType,
          "openclaw.chatId": evt.chatId ? String(evt.chatId) : undefined,
        };
        const { span } = createChildSpan("openclaw.webhook.received", evt, webhookReceivedAttrs);
        span.setStatus({ code: SpanStatusCode.OK });
        span.end(eventTime(evt.ts));
        logDiagnosticEvent(evt, webhookReceivedAttrs, {
          body: `webhook.received ${evt.updateType ?? "unknown"}`,
          severityNumber: SeverityNumber.INFO,
          severityText: "INFO",
        });
        break;
      }
      case "webhook.processed": {
        const webhookProcessedAttrs = {
          "openclaw.channel": evt.channel,
          "openclaw.webhook": evt.updateType,
          "openclaw.chatId": evt.chatId ? String(evt.chatId) : undefined,
        };
        const { span } = createChildSpan(
          "openclaw.webhook.processed",
          evt,
          webhookProcessedAttrs,
          evt.durationMs,
        );
        span.setStatus({ code: SpanStatusCode.OK });
        span.end(eventTime(evt.ts));
        logDiagnosticEvent(evt, webhookProcessedAttrs, {
          body: `webhook.processed ${evt.updateType ?? "unknown"}`,
          severityNumber: SeverityNumber.INFO,
          severityText: "INFO",
        });
        break;
      }
      case "webhook.error": {
        const webhookErrorAttrs = {
          "openclaw.channel": evt.channel,
          "openclaw.webhook": evt.updateType,
          "openclaw.chatId": evt.chatId ? String(evt.chatId) : undefined,
          "openclaw.error": redactSensitiveText(evt.error),
        };
        const { span } = createChildSpan("openclaw.webhook.error", evt, webhookErrorAttrs);
        setError(span, SpanStatusCode.ERROR, evt.error);
        span.end(eventTime(evt.ts));
        logDiagnosticEvent(evt, webhookErrorAttrs, {
          body: `webhook.error ${evt.updateType ?? "unknown"}`,
          severityNumber: SeverityNumber.ERROR,
          severityText: "ERROR",
          exception: evt.error,
        });
        break;
      }
      case "session.stuck": {
        const sessionStuckAttrs = {
          "openclaw.state": evt.state,
          "openclaw.ageMs": evt.ageMs,
          "openclaw.queueDepth": evt.queueDepth,
          "openclaw.alert": true,
          "openclaw.alert.kind": "session_stuck",
        };
        const { span } = createChildSpan("openclaw.session.stuck", evt, sessionStuckAttrs);
        addEvent(span, "openclaw.session.stuck", sessionStuckAttrs);
        span.setStatus({ code: SpanStatusCode.OK });
        span.end(eventTime(evt.ts));
        logDiagnosticEvent(evt, sessionStuckAttrs, {
          body: `session.stuck ${evt.state}`,
          severityNumber: SeverityNumber.WARN,
          severityText: "WARN",
        });
        break;
      }
      case "queue.lane.enqueue":
      case "queue.lane.dequeue":
      case "diagnostic.heartbeat":
      case "tool.loop": {
        if (evt.type === "tool.loop" && annotateToolLoop(evt)) {
          break;
        }
        const queueOrLoopAttrs = {
          ...("lane" in evt ? { "openclaw.lane": evt.lane } : {}),
          ...("queueSize" in evt ? { "openclaw.queueSize": evt.queueSize } : {}),
          ...("waitMs" in evt ? { "openclaw.waitMs": evt.waitMs } : {}),
          ...("toolName" in evt ? { "openclaw.toolName": evt.toolName } : {}),
          ...("detector" in evt ? { "openclaw.detector": evt.detector } : {}),
          ...("action" in evt ? { "openclaw.action": evt.action } : {}),
          ...("count" in evt ? { "openclaw.count": evt.count } : {}),
        };
        logDiagnosticEvent(evt, queueOrLoopAttrs, {
          body: evt.type,
          severityNumber: evt.type === "tool.loop" ? SeverityNumber.ERROR : SeverityNumber.INFO,
          severityText: evt.type === "tool.loop" ? "ERROR" : "INFO",
          exception: evt.type === "tool.loop" ? evt.message : undefined,
        });
        if (evt.type !== "tool.loop") {
          break;
        }
        const { span } = createChildSpan(evt.type, evt, queueOrLoopAttrs);
        setError(span, SpanStatusCode.ERROR, evt.message);
        span.end(eventTime(evt.ts));
        break;
      }
    }
  };
}
