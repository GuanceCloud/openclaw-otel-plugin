import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire, registerHooks } from "node:module";
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import otlp from "@opentelemetry/otlp-transformer/build/src/generated/root.js";

const mode = process.env.OPENCLAW_PRIVACY_TEST_MODE;
const pluginId = "openclaw-otel-plugin";
const digits = "123456789012";
const user = `FIXTURE_USER_INPUT number ${digits} ${digits}3456`;
const assistant = `FIXTURE_ASSISTANT_OUTPUT ${digits}`;
const thinking = "FIXTURE_REASONING_OUTPUT";
const command = `FIXTURE_COMMAND ${digits}`;
const nestedArg = `FIXTURE_NESTED_ARG ${digits}`;
const nestedResult = `FIXTURE_NESTED_RESULT ${digits}`;
const resultChild = "FIXTURE_RESULT_CHILD";
const attachment = `FIXTURE_ATTACHMENT ${digits}`;
const diagnostics = `FIXTURE_DIAGNOSTIC_ERROR ${digits}`;
const system = `FIXTURE_SYSTEM_INSTRUCTIONS ${digits}`;
const partial = "FIXTURE_PARTIAL";
const phone = "202-555-0134";
const email = "synthetic@example.test";
const ipv4 = "203.0.113.12";
const jwt = "eyJfixture.eyJfixture.fixtureSignature";
const oldCredential = "Bearer SYNTHETICBASELINE";
const metadata = "fixture-session";

const allContent = [
  user, assistant, thinking, command, nestedArg, nestedResult, resultChild, attachment, diagnostics, partial, system,
  phone, email, ipv4, jwt, oldCredential,
];
const example = JSON.parse(fs.readFileSync(new URL("../docs/telemetry-privacy.md", import.meta.url), "utf8")
  .split("```json")[1].split("```")[0]).plugins.entries[pluginId].config;
const categories = {
  userInput: false, toolArguments: false, attachments: false, toolResults: false, systemInstructions: false,
};
const privacy = {
  defaults: {
    categories: { assistantOutput: false, attachments: false },
    rules: [
      { id: "fixture-command", category: "toolArguments", fieldPath: "gen_ai.tool.call.arguments.command", action: "replace", replacement: "shared" },
      { id: "fixture-args", fieldPath: "gen_ai.tool.call.arguments.customer.secret", action: "drop" },
      { id: "fixture-result", category: "toolResults", fieldPath: "gen_ai.tool.call.result.content.0.text", pattern: nestedResult,
        action: "replace", replacement: "FILTERED_RESULT" },
      { id: "fixture-result-child", fieldPath: "gen_ai.tool.call.result.content.0.text.hidden", action: "drop" },
      { id: "fixture-diagnostic", category: "toolResults", pattern: diagnostics, action: "replace", replacement: "FILTERED_DIAGNOSTIC" },
      { id: "fixture-partial", pattern: partial, action: "drop" },
      { id: "phone-number", enabled: true },
      { id: "email-address", enabled: true },
      { id: "ipv4-address", enabled: true },
      { id: "credential-jwt", enabled: true },
      { id: "credential-bearer", enabled: true },
    ],
  },
  agents: { openclaw: {
    categories: { assistantOutput: true },
    rules: [{ id: "fixture-command", replacement: "FILTERED_COMMAND" }, { id: "email-address", enabled: false }],
  } },
};

if (!mode) {
  const invoke = promisify(execFile);
  for (const scenario of ["example", "full", "invalid-category", "legacy", "categories", "user-off", "assistant-off", "replace", "replay", "trajectory", "malformed", "none"]) {
    test(`OpenClaw privacy at the OTLP wire boundary: ${scenario}`, { timeout: 16000 }, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-privacy-test-"));
      try {
        const { stdout } = await invoke(process.execPath, [fileURLToPath(import.meta.url)], {
          env: {
            OPENCLAW_PRIVACY_TEST_MODE: scenario, OPENCLAW_VERSION: "2026.6.1",
            OPENCLAW_STATE_DIR: root, HOME: root, USERPROFILE: root,
            APPDATA: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, TMPDIR: root,
          },
        });
        const { traces, metrics, logs, hostLogs, state } = JSON.parse(stdout);
        const spans = traces.flatMap((batch) => batch.resourceSpans.flatMap((group) =>
          group.scopeSpans.flatMap((scope) => scope.spans)));
        assert.ok(spans.some((span) => span.name === "invoke_agent"), JSON.stringify(hostLogs));
        assert.ok(spans.some((span) => span.name === "llm"));
        if (scenario !== "trajectory") assert.ok(spans.some((span) => span.name === "tool:exec"));
        assert.ok(logs.length > 0);
        assert.match(JSON.stringify(metrics), /gen_ai\.client\.token\.usage/);
        assert.match(JSON.stringify(spans), /fixture-session/);
        assert.match(JSON.stringify(spans), /STATUS_CODE_ERROR/);
        assert.ok(state.includes("fixture-run"), state);
        for (const sentinel of allContent) assert.ok(!state.includes(sentinel), sentinel);

        const wire = JSON.stringify({ traces, logs, metrics, hostLogs });
        assert.ok(!wire.includes("PRIVATE_CONFIG"));
        if (["example", "full", "trajectory"].includes(scenario)) {
          assert.ok(!wire.includes(`number ${digits}`));
          assert.ok(wire.includes(`number [BANK_CARD] ${digits}3456`));
          assert.ok(wire.includes(assistant));
          if (scenario === "trajectory") {
            assert.ok(!wire.includes(system));
            assert.ok(wire.includes("trajectory"));
          } else {
            for (const text of [nestedArg, nestedResult, command, attachment, system, diagnostics]) {
              assert.ok(wire.includes(text), text);
            }
            const history = spans.flatMap((span) => span.attributes)
              .filter(({ key }) => key === "gen_ai.input.messages").map(({ value }) => value.stringValue);
            assert.ok(history.some((text) => text.includes("[BANK_CARD]") && text.includes(nestedResult)));
            assert.ok(JSON.stringify(logs).includes("[BANK_CARD]"));
          }
        } else if (scenario === "legacy") {
          for (const sentinel of allContent) assert.ok(wire.includes(sentinel), `missing legacy ${sentinel}`);
        } else if (scenario === "categories") {
          for (const sentinel of [user, command, nestedArg, nestedResult, resultChild, attachment, diagnostics, partial]) {
            assert.ok(!wire.includes(sentinel), `category leaked ${sentinel}`);
          }
          for (const sentinel of [assistant, thinking]) assert.ok(wire.includes(sentinel), sentinel);
        } else if (scenario === "user-off") {
          assert.ok(!wire.includes(user));
          const laterModel = spans.some((span) => span.name === "llm" && span.attributes.some(({ key, value }) =>
            key === "input_preview" && value.stringValue?.includes(nestedResult)));
          assert.ok(laterModel, "expected the allowed result in the later model preview");
        } else if (scenario === "assistant-off") {
          for (const sentinel of [assistant, thinking, system]) assert.ok(!wire.includes(sentinel), sentinel);
          for (const sentinel of [user, command, nestedResult, attachment]) assert.ok(wire.includes(sentinel), sentinel);
          assert.ok(spans.some((span) => span.name === "assistant"));
        } else if (scenario === "replace" || scenario === "replay") {
          for (const sentinel of [command, nestedArg, nestedResult, resultChild, attachment, diagnostics, partial, phone, ipv4, jwt, oldCredential]) {
            assert.ok(!wire.includes(sentinel), `rule leaked ${sentinel}`);
          }
          for (const sentinel of [user, assistant, email, "FILTERED_COMMAND", "FILTERED_RESULT", "FILTERED_DIAGNOSTIC"]) {
            assert.ok(wire.includes(sentinel), `rule omitted ${sentinel}`);
          }
          const attrs = (span) => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue]));
          const tool = attrs(spans.find((span) => span.name === "tool:exec"));
          for (const key of ["gen_ai.tool.call.result", "tool_result_preview"]) {
            assert.deepEqual(JSON.parse(JSON.parse(tool[key]).content[0].text), { value: "FILTERED_RESULT" }, key);
          }
          const llm = spans.filter((span) => span.name === "llm").map(attrs);
          const laterInput = llm.find((attr) => attr["gen_ai.input.messages"]?.includes("FILTERED_RESULT"));
          assert.ok(laterInput, JSON.stringify(llm));
          const history = JSON.parse(laterInput["gen_ai.input.messages"]);
          assert.ok(laterInput.input_preview.includes("FILTERED_RESULT"));
          if (scenario === "replace") {
            assert.ok(history.some((message) => message.role === "tool" && message.parts[0].content.includes("FILTERED_RESULT")));
            assert.ok(new Set(traces.map((batch) => JSON.stringify(batch))).size < traces.length,
              "expected an OTLP retry with the same processed payload");
          } else {
            assert.equal(history[0].parts[0].content, laterInput.input_preview);
          }
        } else {
          if (scenario === "invalid-category") {
            assert.match(JSON.stringify(hostLogs), /PRIVACY_POLICY_INVALID: privacy.defaults.rules\[0\].category/);
          }
          for (const sentinel of allContent) assert.ok(!wire.includes(sentinel), `closed policy leaked ${sentinel}`);
          assert.ok(!spans.some((span) => span.attributes.some(({ key }) =>
            key === "gen_ai.input.messages" || key === "gen_ai.output.messages" || key === "tool_args_preview")));
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
} else {
  const stateDir = process.env.OPENCLAW_STATE_DIR;
  const shim = path.join(stateDir, "diagnostic-sdk.cjs");
  fs.writeFileSync(shim, "exports.onInternalDiagnosticEvent = (fn) => { globalThis.diagnostic = fn; return () => {}; };");
  registerHooks({ resolve(specifier, context, next) {
    if (specifier === "openclaw/plugin-sdk/diagnostic-runtime") {
      return { shortCircuit: true, url: pathToFileURL(shim).href };
    }
    return next(specifier, context);
  } });

  const proto = otlp.opentelemetry.proto.collector;
  const payloads = { traces: [], metrics: [], logs: [] };
  const decoders = {
    traces: proto.trace.v1.ExportTraceServiceRequest,
    metrics: proto.metrics.v1.ExportMetricsServiceRequest,
    logs: proto.logs.v1.ExportLogsServiceRequest,
  };
  let retried = false;
  const server = http.createServer(async (req, res) => {
    const kind = req.url.split("?")[0].slice("/v1/".length);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const codec = decoders[kind];
    payloads[kind].push(codec.toObject(codec.decode(Buffer.concat(chunks)), { longs: Number, enums: String }));
    if (mode === "replace" && kind === "traces" && !retried) {
      retried = true;
      res.writeHead(503, { "retry-after": "0" });
    } else {
      res.writeHead(200, { "content-type": "application/x-protobuf" });
    }
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const entry = {
    endpoint: `http://127.0.0.1:${server.address().port}`, logsEnabled: true,
    tracePath: "v1/traces?token=PRIVATE_CONFIG", headers: { "X-Token": "PRIVATE_CONFIG" },
    flushIntervalMs: 1000, tracePayloadDebugEnabled: true,
    ...(mode === "categories" ? { privacy: { defaults: { categories } } } : {}),
    ...(mode === "user-off" ? { privacy: { defaults: { categories: { userInput: false } } } } : {}),
    ...(mode === "assistant-off" ? {
      privacy: { defaults: { categories: { assistantOutput: false, systemInstructions: false } } },
    } : {}),
    ...(["example", "full", "trajectory"].includes(mode) ? example : {}),
    ...(mode === "full" ? { captureContent: "full" } : {}),
    ...(mode === "invalid-category" ? { privacy: { defaults: { rules: [
      { id: "PRIVATE_CONFIG", category: "PRIVATE_CONFIG", pattern: "PRIVATE_CONFIG", action: "mask" },
    ] } } } : {}),
    ...(["replace", "replay"].includes(mode) ? { privacy } : {}),
    ...(mode === "malformed" ? { privacy: { defaults: { rules: [{ id: "bad", action: "mask", pattern: "(?=unsupported)" }] } } } : {}),
    ...(mode === "none" ? { captureContent: "none" } : {}),
  };
  const configPath = path.join(stateDir, "openclaw.json");
  fs.writeFileSync(configPath, JSON.stringify({ plugins: { entries: { [pluginId]: { enabled: true, config: entry } } } }));
  const plugin = createRequire(import.meta.url)("../dist/index.cjs").default;
  let service, agentEvent, transcriptUpdated;
  plugin.register({
    pluginConfig: JSON.parse(fs.readFileSync(configPath, "utf8")).plugins.entries[pluginId].config,
    registerService(value) { service = value; },
    runtime: { events: {
      onAgentEvent(fn) { agentEvent = fn; return () => {}; },
      onSessionTranscriptUpdate(fn) { transcriptUpdated = fn; return () => {}; },
    } },
  });
  const directory = path.join(stateDir, "agents/main/sessions");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "fixture.jsonl");
  const trajectory = path.join(directory, "fixture.trajectory.jsonl");
  const sessionId = metadata, sessionKey = "agent:main:fixture", runId = "fixture-run";
  fs.writeFileSync(path.join(directory, "sessions.json"), JSON.stringify({ [sessionKey]: { sessionId, sessionFile: file, updatedAt: Date.now() } }));
  fs.writeFileSync(file, "");
  const ts = Date.now() - 500;
  const append = (filename, record) => fs.appendFileSync(filename, JSON.stringify(record) + "\n");
  const write = (delta, message) => append(file, { type: "message", timestamp: ts + delta, message });
  const send = async (delta, value) => {
    globalThis.diagnostic({ sessionKey, sessionId, runId, ts: ts + delta, ...value });
    await new Promise((resolve) => setImmediate(resolve));
  };
  const agent = (delta, stream, data) => agentEvent({ sessionKey, sessionId, runId, ts: ts + delta, stream, data });
  const hostLogs = [];
  const logger = Object.fromEntries(["info", "warn", "error"].map((level) => [level, (message) => hostLogs.push(message)]));
  await service.start({ stateDir, logger });
  try {
    append(trajectory, { type: "session.started", runId, sourceSeq: 1, ts });
    if (mode === "trajectory") {
      await send(2, { type: "webhook.error", updateType: "fixture", error: diagnostics });
      append(trajectory, {
        type: "model.completed", runId, sourceSeq: 2, ts: ts + 80,
        provider: "fixture-provider", modelId: "fixture-model",
        data: {
          finalPromptText: `${system} ${user}`, assistantTexts: [assistant],
          messagesSnapshot: [
            { role: "user", content: user, timestamp: ts },
            { role: "assistant", content: assistant, timestamp: ts + 80 },
          ],
          usage: { input: 17, output: 5 },
        },
      });
      append(trajectory, { type: "trace.artifacts", runId, sourceSeq: 3, ts: ts + 90, data: { finalStatus: "success" } });
      // A fresh index makes this trajectory visible to the periodic replay sweep.
      fs.writeFileSync(path.join(directory, "sessions.json"), JSON.stringify({
        [sessionKey]: { sessionId, sessionFile: file, updatedAt: Date.now() + 1 },
      }));
      await new Promise((resolve) => setTimeout(resolve, 1200));
    } else {
      write(0, { role: "user", content: `${user} ${phone} ${email} ${ipv4} ${jwt} ${oldCredential}`, idempotencyKey: `${runId}:user` });
      await send(0, { type: "message.queued", messageId: "fixture-message", channel: "fixture" });
      await send(1, { type: "session.state", state: "processing", prevState: "idle", reason: "run_started" });
      await send(2, { type: "webhook.error", updateType: "fixture", error: diagnostics });
      const args = { command, customer: { secret: nestedArg } };
      const result = { content: [
        { type: "text", text: JSON.stringify({ value: nestedResult, hidden: resultChild }) },
        { type: "image", data: attachment },
        { role: "developer", content: system },
      ] };
      const usage = { input: 17, output: 5 };
      const activity = { provider: "fixture-provider", model: "fixture-model", usage };
      const toolCallId = "fixture-tool", name = "exec";
      const call = (id) => ({ type: "model.call.completed", callId: id, durationMs: 20, ...activity });
      write(30, { role: "assistant", ...activity, stopReason: "toolUse", content: [{ type: "toolCall", id: toolCallId, name, arguments: args }] });
      if (mode !== "replay") {
        await send(30, call("first"));
        agent(31, "tool", { phase: "start", toolCallId, name, args });
        agent(32, "tool", { phase: "update", toolCallId, name, partialResult: partial });
        agent(40, "tool", { phase: "result", toolCallId, name, result: JSON.stringify(result), meta: result, isError: true });
      }
      write(40, { role: "toolResult", toolCallId, toolName: name, isError: true, details: result });
      write(80, { role: "assistant", ...activity, stopReason: "stop", content: [{ type: "text", text: assistant }, { type: "thinking", thinking }] });
      if (mode !== "replay") {
        agent(80, "assistant", { text: assistant });
        await send(80, call("second"));
      }
      append(trajectory, { type: "trace.artifacts", runId, sourceSeq: 2, ts: ts + 90, data: { finalStatus: "success" } });
      transcriptUpdated({ sessionFile: file });
      await send(100, { type: "session.state", state: "idle", prevState: "processing", reason: "run_completed" });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } finally {
    await service.stop();
    await new Promise((resolve) => server.close(resolve));
  }
  const statePath = path.join(stateDir, "plugins", pluginId, "replay-finalization-state.json");
  process.stdout.write(JSON.stringify({ ...payloads, hostLogs, state: fs.readFileSync(statePath, "utf8") }));
}
