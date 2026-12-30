import test from "node:test";
import assert from "node:assert/strict";
import { resolveOtelPluginConfig } from "../dist/src/config.js";
import { filterContent, filterToolValue, resolvePrivacyPolicy } from "../dist/src/privacy-policy.js";
import { createContentProjection } from "../dist/src/telemetry-privacy.js";

const policyFor = (rules) => resolvePrivacyPolicy({ defaults: { rules } });
const filter = (policy, text) => filterContent(policy, "userInput", text, "input_preview");

test("whole-field rules and original-text regex precedence are deterministic", () => {
  const rules = [
    { id: "first", pattern: "AB", action: "keep" },
    { id: "overlap", pattern: "BC", action: "mask" },
    { id: "literal", pattern: "CD", action: "replace", replacement: "$1-AB" },
    { id: "last", pattern: "DROP", action: "drop" },
  ];
  assert.equal(filter(policyFor(rules), "ABCD"), "AB$1-AB");
  assert.equal(filter(policyFor(rules), "ABCD DROP"), undefined);
  const whole = { id: "whole", fieldPath: "input_preview", action: "keep" };
  assert.equal(filter(policyFor([...rules, whole]), "AB DROP"), "AB DROP");
  assert.equal(filter(policyFor([
    { id: "keep", pattern: "AB", action: "keep" },
    { id: "drop", pattern: "AB", action: "drop" },
  ]), "AB"), undefined);
});

test("structured tool rules match nested JSON and preserve selected children", () => {
  const policy = policyFor([
    { id: "container", fieldPath: "gen_ai.tool.call.arguments", action: "keep" },
    { id: "drop-first", fieldPath: "gen_ai.tool.call.arguments.items.0", action: "drop" },
    { id: "mask-secret", fieldPath: "gen_ai.tool.call.arguments.items.*.secret", pattern: "fixture", action: "mask" },
    { id: "credential-key" },
  ]);
  const args = JSON.stringify({ items: [{ secret: "fixture" }, { secret: "fixture", password: "synthetic" }] });
  assert.deepEqual(JSON.parse(filterToolValue(policy, "toolArguments", args)), {
    items: [null, { secret: "[REDACTED]", password: "[REDACTED]" }],
  });
});

test("JSON tool text applies scoped patterns and structured child rules together", () => {
  const fieldPath = "gen_ai.tool.call.result.content.0.text";
  const input = { content: [{ text: '{ "value": "FIXTURE_TEXT", "hidden": "FIXTURE_CHILD", "count": 3 }' }] };
  const filterResult = (rules, value = input) => filterToolValue(policyFor(rules), "toolResults", value);
  const rules = [
    { id: "keep-prefix", fieldPath, pattern: "FIXTURE_", action: "keep" },
    { id: "overlap", fieldPath, pattern: "FIXTURE_TEXT", action: "mask" },
    { id: "replace-text", fieldPath, pattern: "TEXT", action: "replace", replacement: "$1-TEXT" },
    { id: "drop-child", fieldPath: `${fieldPath}.hidden`, action: "drop" },
  ];
  const text = filterResult(rules).content[0].text;
  assert.equal(typeof text, "string");
  assert.deepEqual(JSON.parse(text), { value: "FIXTURE_$1-TEXT", count: 3 });
  assert.deepEqual(JSON.parse(filterResult([rules[1], rules[3]]).content[0].text), {
    value: "[REDACTED]", count: 3,
  });

  const drop = { id: "drop-text", fieldPath, pattern: "FIXTURE_TEXT", action: "drop" };
  assert.deepEqual(filterResult([...rules, drop]), { content: [{}] });
  const keep = { id: "keep-field", fieldPath, action: "keep" };
  assert.deepEqual(JSON.parse(filterResult([keep, ...rules, drop]).content[0].text), {
    value: "FIXTURE_TEXT", count: 3,
  });
  assert.deepEqual(filterResult(rules, { content: [{ text: '{ "count": 3 }' }] }), {
    content: [{ text: '{ "count": 3 }' }],
  });
});

test("JSON text replacement stays literal and cannot bypass child selection", () => {
  const fieldPath = "gen_ai.tool.call.arguments";
  const input = '{"visible":"FIXTURE_TEXT","hidden":"FIXTURE_CHILD"}';
  const dropChild = { id: "drop-child", fieldPath: `${fieldPath}.hidden`, action: "drop" };
  const filterArgs = (pattern, replacement) => filterToolValue(policyFor([
    { id: "replace-text", fieldPath, pattern, action: "replace", replacement },
    dropChild,
  ]), "toolArguments", input);
  assert.equal(filterArgs('"FIXTURE_TEXT"', "$2"), '{"visible":$2}');
  assert.equal(filterArgs('"hidden"', '"renamed"'), undefined);
  assert.equal(filterArgs(".+", "$3"), "$3");
});

test("opt-in rules inherit enabled and configured overrides have priority", () => {
  const defaults = { rules: [
    { id: "phone-number", action: "replace", replacement: "shared" },
    { id: "shared", pattern: "item", action: "replace", replacement: "shared" },
  ] };
  assert.equal(filter(resolvePrivacyPolicy({ defaults }), "202-555-0134"), "202-555-0134");
  const agents = { openclaw: { rules: [
    { id: "phone-number", enabled: true, replacement: "phone" },
    { id: "agent", pattern: "item", action: "replace", replacement: "first" },
  ] } };
  assert.equal(filter(resolvePrivacyPolicy({ defaults, agents }), "202-555-0134 item"), "phone first");
});

test("malformed policy or capture mode closes content independently of telemetry metadata", () => {
  for (const privacy of [
    null, [], false, { defaults: null },
    { defaults: { categories: { toolResults: "false" } } },
    { defaults: { rules: [{ id: "a" }] } },
    { defaults: { rules: [{ id: "a", pattern: "(", action: "keep" }] } },
    { defaults: { rules: [{ id: "a", fieldPath: "x", action: "keep" }, { id: "a", enabled: false }] } },
    { agents: { unrelated: { arbitrary: true } } },
  ]) {
    const config = resolveOtelPluginConfig({ privacy, logsEnabled: true });
    assert.equal(config.enabled, true);
    assert.equal(config.logsEnabled, true);
    assert.equal(config.privacy.invalid, true);
    assert.equal(filter(config.privacy, "fixture"), undefined);
  }
  const config = resolveOtelPluginConfig({ captureContent: "typo" });
  assert.equal(config.privacy.invalid, true);
});

test("rules see the original content before the preview limit", () => {
  const prefix = "x".repeat(1190);
  const marker = "FIXTURE-NEAR-CLIP-BOUNDARY";
  const policy = policyFor([{ id: "clip", pattern: marker, action: "replace", replacement: "[MASK]" }]);
  assert.equal(createContentProjection(policy).assistant(prefix + marker), prefix + "[MASK]");
  const text = "x".repeat(1500);
  assert.equal(createContentProjection().assistant(text).length, 1200);
  assert.equal(createContentProjection(undefined, true).assistant(text), text);
});

test("configured credential rules retain header names and mask complete and incomplete blocks", () => {
  const policy = policyFor([
    { id: "credential-private-key-block" }, { id: "credential-private-key-remainder" },
    { id: "credential-header" }, { id: "credential-assignment" },
    { id: "credential-token" },
  ]);
  const text = "Authorization: synthetic\npassword=fixture\nsk-synthetic123456\n"
    + "-----BEGIN PRIVATE KEY-----\nfixture1\n-----END PRIVATE KEY-----\n"
    + "visible\n-----BEGIN PRIVATE KEY-----\nfixture2";
  assert.equal(filter(policy, text),
    "Authorization: [REDACTED]\npassword=[REDACTED]\n[REDACTED]\n[REDACTED PRIVATE KEY]\nvisible\n[REDACTED PRIVATE KEY]");
});

test("category, inherited selectors and literal edits apply before either clip limit", () => {
  const rule = { id: "digits", category: "userInput", pattern: "\\b[0-9]{12}\\b", action: "replace", replacement: "$1" };
  const defaults = { rules: [{ ...rule, enabled: false }] };
  const override = { id: rule.id, fieldPath: "gen_ai.input.messages.*.parts.0.content" };
  const resolve = () => resolvePrivacyPolicy({ defaults, agents: { openclaw: { rules: [override] } } });
  const input = "number 123456789012";
  assert.equal(createContentProjection(resolve()).user(input), input);
  override.enabled = true;
  const policy = resolve();
  assert.equal(filter(policy, input), input);
  assert.equal(filterContent(policy, "assistantOutput", input, "gen_ai.input.messages.1.parts.0.content"), input);
  for (const limit of [1200, 20000]) {
    const prefix = "x".repeat(limit - 10);
    assert.equal(createContentProjection(policy, limit === 20000).user(prefix + input), prefix + "number $1");
  }
  override.category = "assistantOutput";
  assert.equal(filterContent(resolve(), "assistantOutput", input, "gen_ai.input.messages.1.parts.0.content"), "number $1");
  assert.equal(createContentProjection(resolve()).user(input), input);
});

test("typed sources override their parent in objects and JSON text, with both gates enforced", () => {
  const defaults = { rules: [
    { id: "image", category: "attachments", pattern: "123", action: "mask" },
    { id: "system", category: "systemInstructions", action: "drop" },
    { id: "result", category: "toolResults", pattern: "123", action: "replace", replacement: "ok" },
  ] };
  const image = { type: "image", data: "123" };
  const blocks = [image, { type: "text", text: "123" }, { role: "developer", content: "123" }];
  const expected = [{ type: "image", data: "[REDACTED]" }, { type: "text", text: "ok" }, null];
  const result = (value, categories = {}) => filterToolValue(resolvePrivacyPolicy({
    defaults: { ...defaults, categories },
  }), "toolResults", value);
  assert.deepEqual(result(blocks), expected);
  assert.deepEqual(JSON.parse(result(JSON.stringify(blocks))), expected);
  assert.deepEqual(JSON.parse(result(JSON.stringify(image))), expected[0]);
  assert.equal(result(JSON.stringify(image), { attachments: false }), undefined);
  assert.equal(result(blocks, { toolResults: false }), undefined);
});

test("category-only actions and overrides retain provenance in derived fields", () => {
  const projection = createContentProjection(policyFor([
    { id: "reply", category: "assistantOutput", action: "drop" },
    { id: "args", category: "toolArguments", pattern: "PRIVATE", action: "mask" },
    { id: "preview", category: "toolResults", fieldPath: "input_preview", pattern: "123", action: "mask" },
  ]));
  assert.equal(projection.assistant("text"), undefined);
  assert.equal(projection.previewFragment("123", "toolArguments"), "123");
  assert.equal(projection.previewFragment("123", "toolResults"), "[REDACTED]");
  const long = "x".repeat(1199) + "123";
  assert.equal(projection.toolInputFragment("exec", long, "toolResults"), "exec result: " + "x".repeat(1199) + "[REDACTED]");
  assert.deepEqual(projection.attributes({ "skill.path": "/PRIVATE", "skill.description": "PRIVATE" }),
    { "skill.path": "/[REDACTED]", "skill.description": "PRIVATE" });
  assert.deepEqual(projection.toolArgs({ command: "echo PRIVATE" }), { command: "echo [REDACTED]" });
});
