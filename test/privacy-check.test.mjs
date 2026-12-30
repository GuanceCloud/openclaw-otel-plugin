import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePrivacyPolicy } from "../dist/src/privacy-policy.js";
import { createContentProjection } from "../dist/src/telemetry-privacy.js";
import { createSessionSnapshotStore } from "../dist/src/session-store.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("isolated checker validates all overrides without exposing config, path or parser errors", (t) => {
  const root = fixture(t);
  const file = "PRIVATE.json";
  fs.copyFileSync(new URL("../dist/check-privacy.cjs", import.meta.url), path.join(root, "check.cjs"));
  const run = () => spawnSync(process.execPath, ["check.cjs", file], {
    cwd: root, encoding: "utf8", env: { HOME: root, OPENCLAW_HOME: root },
  });
  const fail = (at) => {
    const { status, stdout, stderr } = run();
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.ok(stderr.includes(at), stderr);
    assert.doesNotMatch(stderr, /PRIVATE/);
  };
  fail("Cannot read");
  const write = (text) => fs.writeFileSync(path.join(root, file), text);
  write('{"PRIVATE":!}');
  fail("Invalid JSON");
  write("{}");
  fail("config.privacy");
  const example = fs.readFileSync(new URL("../docs/telemetry-privacy.md", import.meta.url), "utf8").split("```json")[1].split("```")[0];
  write(example);
  assert.equal(run().status, 0);
  const host = JSON.parse(example);
  const config = host.plugins.entries["openclaw-otel-plugin"].config;
  config.headers = { "X-Token": "PRIVATE" };
  config.captureContent = "none";
  for (const [field, value] of [
    ["category", "UserInput"], ["category", ""], ["category", null], ["category", ["PRIVATE"]],
    ["pattern", "[PRIVATE"], ["fieldPath", "PRIVATE..x"], ["enabled", null], ["replacement", 42],
  ]) {
    config.privacy.agents.PRIVATE = { rules: [{ id: "phone-number" },
      { id: "PRIVATE", pattern: "PRIVATE", action: "drop", [field]: value }] };
    write(JSON.stringify(host));
    fail(`privacy.agents[0].rules[1].${field}`);
    const policy = resolvePrivacyPolicy(config.privacy);
    assert.equal(policy.closed, true);
    assert.doesNotMatch(policy.diagnostic, /PRIVATE/);
  }
  assert.deepEqual(fs.readdirSync(root).sort(), [file, "check.cjs"]);
});

test("unchanged transcript is reprojected by a new gateway policy without reusing the old cache", (t) => {
  const root = fixture(t);
  const dir = path.join(root, "agents/main/sessions");
  fs.mkdirSync(dir, { recursive: true });
  const sessionFile = path.join(dir, "fixture.jsonl");
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify({ fixture: { sessionFile, sessionId: "fixture" } }));
  fs.writeFileSync(sessionFile, ["user", "assistant"].map((role) => JSON.stringify({
    type: "message", message: { role, content: "PRIVATE" },
  })).join("\n"));
  for (const category of ["assistantOutput", "userInput"]) {
    const policy = resolvePrivacyPolicy({ defaults: { rules: [{ id: "same", category, action: "drop" }] } });
    const store = createSessionSnapshotStore(root, createContentProjection(policy));
    store.refreshSessionsIndex();
    for (let i = 0; i < 2; i++) {
      const turn = store.loadSessionSnapshot("fixture").lastRunAssistantTurns[0];
      assert.equal(turn.inputPreview, category === "userInput" ? undefined : "PRIVATE");
      assert.equal(turn.outputPreview, category === "assistantOutput" ? undefined : "PRIVATE");
    }
  }
});
