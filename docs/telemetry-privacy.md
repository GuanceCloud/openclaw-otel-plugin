# Configure OpenClaw telemetry privacy

Add the policy under `plugins.entries.openclaw-otel-plugin.config` in
`~/.openclaw/openclaw.json`, alongside the plugin's existing endpoint and
authentication settings. Restart the gateway after editing the policy. The
installers preserve these settings during upgrades.

This example disables tool results, masks supported phone numbers in the
remaining content, and replaces an internal tool argument before the plugin
builds any tool or model-message previews.

```json
{
  "plugins": {
    "entries": {
      "openclaw-otel-plugin": {
        "enabled": true,
        "config": {
          "captureContent": "preview",
          "privacy": {
            "defaults": {
              "categories": {
                "toolResults": false
              },
              "rules": [
                { "id": "phone-number", "enabled": true },
                {
                  "id": "internal-note",
                  "fieldPath": "gen_ai.tool.call.arguments.customer.note",
                  "action": "replace",
                  "replacement": "[INTERNAL]"
                }
              ]
            },
            "agents": {
              "openclaw": {
                "categories": { "assistantOutput": false },
                "rules": [{ "id": "internal-note", "replacement": "[OPENCLAW]" }]
              }
            }
          }
        }
      }
    }
  }
}
```

## Capture modes and categories

`preview` preserves the existing OpenClaw preview limits. `full` allows up
to 20,000 characters per captured text or tool value before serialization.
`none` omits captured content. An invalid capture mode or privacy policy also
omits content. Timing, status codes, correlation identifiers, token usage,
resource metadata, and metrics remain available.

Each category defaults to enabled. Values in `privacy.agents.openclaw`
override the shared values in `privacy.defaults`.

| Category | OpenClaw content |
| --- | --- |
| `userInput` | User text, its preview, and its copy in later model input |
| `assistantOutput` | Assistant text, reasoning, previews, and their copies in later model input |
| `toolArguments` | Structured arguments, commands, targets, argument-derived Skill paths, and argument copies in messages |
| `toolResults` | Results, partial results, tool metadata previews, and free-form diagnostic and error details, including copies in later model input |
| `systemInstructions` | Skill descriptions, typed system or developer blocks within captured content, and opaque trajectory prompts that may combine instructions, user text and injected context |
| `attachments` | Typed image, audio, video, file and attachment blocks inside already captured tool content |

A typed attachment also follows its enclosing tool category. The plugin
filters fields it can observe. Provider-only system instructions and
attachment files referenced by the host are outside its capture surface.
When a policy filters content, trajectory replay uses the separately
recorded user message in place of an opaque assembled prompt. An unavailable
typed user message leaves the prompt content absent.

## Rules and precedence

Each new rule needs an `id`, an `action`, and a `fieldPath`, a `pattern`,
or both. A field path is dot-separated and `*` matches one segment, including
an array index. Patterns use RE2 syntax. Both selectors must match when both
are present. `keep` preserves the value or match, `mask` writes
`[REDACTED]`, `replace` writes the literal `replacement`, and `drop`
omits the whole matching value. Dropped elements within structured tool arrays
leave null slots so index-based selectors retain their meaning.

Use `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result` as canonical
selectors for structured tool content, including copies in reconstructed model
messages. For example, `gen_ai.tool.call.result.content.0.text` selects the
text in the first block of a structured tool result. User, assistant and
reasoning selectors include `gen_ai.input.messages.0.parts.0.content` and
`gen_ai.output.messages.0.parts.0.content`. Message indexes refer to the
captured message before any part or message is omitted. Rules can also select
derived fields by their exported names, such as `tool_command`.

1. The capture mode and each category's switch take precedence over rules.
2. OpenClaw overrides come before shared rules, followed by inherited
   built-ins. Each list keeps its order. An entry with an inherited ID
   changes only the supplied fields, including `enabled`.
3. The first matching rule without a pattern controls the whole field. A
   whole-field `keep` on an object or array still permits explicit child rules.
4. Pattern rules match the original field text. Earlier rules claim
   overlapping matches. A matching `drop` removes the value even when an
   earlier pattern matches part of it.

When a tool field contains JSON text, scoped patterns apply to that text, and
rules for nested paths still apply to the decoded children. The output stays
a string. If child filtering changes a text match so the edits cannot be
applied together, the plugin omits that field.

## Built-in rules

OpenClaw preserves its legacy exports when no policy is configured. Add a
credential rule by ID to apply its built-in replacement. Subsequent layers
can change it or set `"enabled": false`.

| ID | Default action when configured |
| --- | --- |
| `credential-key` | Mask structured credential fields such as `authorization`, `cookie`, `password` and `api_key` |
| `credential-private-key-block` and `credential-private-key-remainder` | Replace complete or unterminated private-key text with `[REDACTED PRIVATE KEY]` |
| `credential-header` and `credential-assignment` | Preserve recognized names and mask their values |
| `credential-bearer` | Replace matching text with `Bearer [REDACTED]` |
| `credential-token` | Mask recognized key strings with prefixes such as `sk-` or `ghp_` |

The opt-in `phone-number`, `email-address`, `ipv4-address`, and
`credential-jwt` rules require `"enabled": true` and mask matching text.
IPv4 masking can also match version strings. JWT matching uses token shape.

The policy covers plugin spans, the plugin's optional OTLP diagnostic logs,
and local model-turn debug messages. The plugin reads OpenClaw transcripts
and trajectory data under the policy active at collection time. OpenClaw
manages those files and its independent exporters separately. The plugin
persists run IDs, timing and replay checkpoints. OTLP retries reuse the
processed payload from the same gateway process.
