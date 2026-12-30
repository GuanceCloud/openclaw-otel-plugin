# OpenClaw telemetry privacy

**Version**. Rule `category` and the offline checker require a build containing
this change. Released v0.8.3 rejects `category` and disables content.

Merge the example into `~/.openclaw/openclaw.json`. Preserve the existing
plugin entry, endpoint, headers and other settings. Restart the gateway after
changes. This plugin reads its own configuration independently of Connector.

## Replace only prompt digits

Save as `privacy-test.json` to check the policy first.

```json
{
  "plugins": {
    "entries": {
      "openclaw-otel-plugin": {
        "config": {
          "captureContent": "preview",
          "privacy": {
            "agents": {
              "openclaw": {
                "rules": [{
                  "id": "test-number",
                  "category": "userInput",
                  "pattern": "\\b[0-9]{12}\\b",
                  "action": "replace",
                  "replacement": "[BANK_CARD]"
                }]
              }
            }
          }
        }
      }
    }
  }
}
```

From the built or installed plugin directory, run

```sh
node dist/check-privacy.cjs ./privacy-test.json
node dist/check-privacy.cjs ~/.openclaw/openclaw.json
```

The checker reads one strict JSON file offline and validates capture mode and
all policy overrides. It never starts OpenClaw. Try a synthetic prompt.
`number 123456789012` becomes `number [BANK_CARD]`. A 16-digit number and
the same 12 digits in replies, tool arguments and results stay unchanged.

## Capture and field paths

`preview` (default) and `full` filter before clipping. Full allows up to
20,000 characters per text or tool value. `none` suppresses all content.
Session IDs, paths, status, timing, token usage and metrics can still be sent.

All categories default to enabled and are case-sensitive. Set
`"categories": {"toolResults": false}` alongside `rules` to omit results,
including previews and history. Use `category` inside a rule to edit one source.

| Category | Captured sources and example paths |
| --- | --- |
| `userInput` | Prompt at `gen_ai.input.messages.0.parts.0.content`, `input_preview` |
| `assistantOutput` | Replies and reasoning at `gen_ai.output.messages.0.parts.*.content`, `output_preview`, `thinking_summary` |
| `toolArguments` | `gen_ai.tool.call.arguments.command`, derived `tool_command`, targets and Skill paths |
| `toolResults` | `gen_ai.tool.call.result.content.0.text`, partial results, metadata previews and diagnostics such as `error` |
| `systemInstructions` | Skill descriptions at `gen_ai.skill.description`, Skill paths and typed system/developer blocks in tools |
| `attachments` | Typed tool blocks such as `gen_ai.tool.call.result.content.1.data` |

Nested blocks also require the enclosing tool category. Use tool roots for
copies in history. A derived field selector alone leaves its source intact.
Paths use dot-separated keys or zero-based indexes before omissions.
Each segment is `*` or 1–64 ASCII letters, digits, underscores or hyphens
(256 characters total). JSON tool text supports both text and child rules.
Incompatible edits omit the field. Flattened text has no child paths.

## Rules and limits

`privacy.agents.openclaw` overrides `privacy.defaults` by switch and rule ID.
Omitted fields inherit, including `enabled` and `category`. New rules default
to enabled and need a unique `id`, an `action` and at least one selector.
All supplied selectors (`category`, `fieldPath`, RE2 `pattern`) must match.
Omit `category` for any source. Omit `pattern` for the whole value.

- `mask` writes `[REDACTED]`. `replace` writes literal `replacement`.
  `drop` removes the value (null slot in tool arrays). `keep` preserves a
  match or value while permitting explicit child rules.
- Agent rules precede shared rules, in array order. The first whole-value
  rule wins. Patterns use original text. Earlier matches win overlaps,
  except a matching `drop` removes the value.
- Configure credential rules explicitly by ID (`credential-key`,
  `credential-private-key-block`, `credential-private-key-remainder`,
  `credential-header`, `credential-assignment`, `credential-bearer`,
  `credential-token`). Set `enabled` to true for `phone-number`,
  `email-address`, `ipv4-address` or `credential-jwt`. This plugin accepts
  `riskType` for compatibility and emits no risk findings.

The checker requires `privacy`. Runtime preserves legacy behavior when absent.
Invalid policies suppress content and log `PRIVACY_POLICY_INVALID`. Indexes
start at zero, with agent keys sorted alphabetically. Under active filtering,
trajectory replay uses only a separately recorded prompt when available.
Retries reuse filtered payloads. Host transcripts, provider-only instructions,
referenced files and other exporters are outside this policy.
