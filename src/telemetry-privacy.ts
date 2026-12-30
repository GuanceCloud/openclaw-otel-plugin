import { allowsContent, filterContent, filterToolValue, hasContentPolicy, type ContentCategory, type PrivacyPolicy } from "./privacy-policy.js";
import { clipPreview, clipValuePreview, normalizeReasoningPreview, normalizeUserInputPreview } from "./service-utils.js";
import type { SessionSnapshot } from "./service-types.js";

type Attributes = Record<string, unknown>;

const argumentsAliases = ["tool_args_preview"];
const resultAliases = ["tool_result_preview", "tool_meta_preview", "tool_partial_result_preview"];
const inputContentPath = "gen_ai.input.messages.0.parts.0.content";
const outputContentPath = "gen_ai.output.messages.0.parts.0.content";

// These fields carry free-form diagnostics. Their status, type and timing
// are independent attributes, including span status codes.
const errorPaths = new Set([
  "reason", "final_reason", "error", "tool_loop_message", "tool.loop.message",
  "exception.message", "exception.stacktrace",
]);

const toolArgumentFields = new Set([
  "tool_arg_keys", "tool_target", "tool_targets", "tool_command", "tool_commands",
]);
const toolResultFields = new Set(["tool_mcp_name", "tool_mcp_host"]);
const skillDescriptions = new Set(["skill.description", "gen_ai.skill.description"]);
const skillPaths = new Set(["skill.path", "gen_ai.skill.path"]);
const outputFields = new Set(["output_preview", "output_summary", "thinking_summary", "output_length", "output_text_length"]);
const toolArguments = new Set(["gen_ai.tool.call.arguments", "tool_args_preview"]);
const toolResults = new Set(["gen_ai.tool.call.result", "tool_result_preview", "tool_meta_preview", "tool_partial_result_preview"]);
const inputMessages = "gen_ai.input.messages";
const outputMessages = "gen_ai.output.messages";

export function createContentProjection(policy: PrivacyPolicy = { categories: {}, rules: [] }, full = false) {
  const active = hasContentPolicy(policy);
  // A serialized message list can mix user, assistant and tool parts.
  // Only legacy, unscoped container selectors can act on the entire list.
  const containerPolicy = { ...policy, categories: {}, rules: policy.rules.filter((rule) => !rule.category) };
  const previewLimit = full ? 20_000 : undefined;
  const clip = (value?: string) => clipPreview(value, previewLimit);
  const valuePreview = (value: unknown) => clipValuePreview(value, previewLimit);
  const allows = (category: ContentCategory) => allowsContent(policy, category);
  const text = (value: unknown, category: ContentCategory, path: string, aliases?: string[]) => {
    const result = filterContent(policy, category, value, path, aliases);
    return typeof result === "string" ? result : undefined;
  };
  const user = (value?: string) => normalizeUserInputPreview(value, (cleaned) =>
    text(cleaned, "userInput", inputContentPath, ["input_preview"]), previewLimit);
  const assistant = (value?: string) =>
    clip(text(value, "assistantOutput", outputContentPath, ["output_preview"]));
  const reasoning = (value?: string, hasText = false, compact = false) => {
    const clean = text(value, "assistantOutput", `gen_ai.output.messages.0.parts.${hasText ? 1 : 0}.content`,
      ["output_summary", "thinking_summary"]);
    return compact ? normalizeReasoningPreview(clean, previewLimit) : clip(clean?.trim());
  };
  const snapshotAssistant = (snapshot?: SessionSnapshot) => {
    const value = snapshot?.lastAssistantText;
    const turn = active && value ? snapshot?.lastRunAssistantTurns?.findLast((turn) => turn.text === value) : undefined;
    return turn ? turn.outputPreview : assistant(value);
  };
  const snapshotReasoning = (snapshot?: SessionSnapshot, compact = false) => {
    const value = snapshot?.lastAssistantThinking;
    const turn = active && value ? snapshot?.lastRunAssistantTurns?.findLast((turn) => turn.thinking === value) : undefined;
    if (!turn) return reasoning(value, Boolean(snapshot?.lastAssistantText), compact);
    return compact ? normalizeReasoningPreview(turn.thinkingPreview, previewLimit) : turn.thinkingPreview;
  };
  const toolArgs = (value: unknown, aliases: string[] = []) =>
    filterToolValue(policy, "toolArguments", value, [...argumentsAliases, ...aliases]);
  const toolResult = (value: unknown, aliases: string[] = []) =>
    filterToolValue(policy, "toolResults", value, [...resultAliases, ...aliases]);

  const previewFragment = (value: string | undefined, category: ContentCategory) => {
    const filtered = filterContent(policy, category, value,
      category === "assistantOutput" ? "output_preview" : "input_preview", [], { derived: true });
    return typeof filtered === "string" ? filtered : undefined;
  };

  // A preview-only pattern can straddle the tool value's clip boundary.
  // Compose each source separately, then clip the combined input preview.
  const toolInputFragment = (name: string, value: unknown, category: "toolArguments" | "toolResults") => {
    if (!allows(category)) return undefined;
    const body = active ? clipValuePreview(value, Infinity) : valuePreview(value);
    const fragment = category === "toolArguments"
      ? body ? `${name}(${body})` : name
      : body ? `${name} result: ${body}` : undefined;
    return previewFragment(fragment, category);
  };

  const diagnostic = (value: unknown, path: string, derived = false) => {
    const result = filterContent(policy, "toolResults", value, path,
      derived ? [] : ["error", "status.message", "exception.message", "gen_ai.tool.call.result"], { derived });
    return typeof result === "string" ? result : undefined;
  };
  const attributes = <T extends Attributes>(attrs: T): T => {
    if (!active) return attrs;
    const output: Attributes = {};
    for (const [key, value] of Object.entries(attrs)) {
      if (errorPaths.has(key)) {
        output[key] = diagnostic(value, key);
      } else if (skillDescriptions.has(key)) {
        output[key] = text(value, "systemInstructions", "gen_ai.skill.description", ["skill.description"]);
      } else if (skillPaths.has(key)) {
        output[key] = filterContent(policy, "systemInstructions", value, "gen_ai.skill.path",
          ["skill.path", "gen_ai.tool.call.arguments", "gen_ai.tool.call.arguments.path", "gen_ai.tool.call.arguments.command"],
          { alsoFrom: "toolArguments" });
      } else if (toolArguments.has(key) || toolResults.has(key)) {
        const category = toolArguments.has(key) ? "toolArguments" : "toolResults";
        if (allows(category)) output[key] = value;
      } else if (toolArgumentFields.has(key) || toolResultFields.has(key)) {
        const category = toolArgumentFields.has(key) ? "toolArguments" : "toolResults";
        // Derive these values from processed arguments and results. Apply
        // explicit selectors to the derived attribute without re-matching
        // global patterns against replacement strings.
        const aliases = key === "tool_command" || key === "tool_commands" ? ["tool_command", "tool_commands"]
          : key === "tool_target" || key === "tool_targets" ? ["tool_target", "tool_targets"] : [];
        output[key] = filterContent(policy, category, value, key, aliases, { derived: true });
      } else if (key === "input_preview") {
        // Snapshot previews can contain allowed tool content with user input disabled.
        if (!policy.closed) output[key] = value;
      } else if (key === "input_length" || outputFields.has(key)) {
        if (allows(key === "input_length" ? "userInput" : "assistantOutput")) output[key] = value;
      } else if (key === inputMessages || key === outputMessages) {
        // The message source already projected the typed parts. A selector
        // for the outer attribute can still remove or replace the container.
        const category = key === inputMessages ? "userInput" : "assistantOutput";
        output[key] = filterContent(containerPolicy, category, value, key, [], { derived: true });
      } else {
        output[key] = value;
      }
    }
    return Object.fromEntries(Object.entries(output).filter(([, value]) => value !== undefined)) as T;
  };

  return {
    active, allows, clip, valuePreview, previewLimit, text, user, assistant, snapshotAssistant, snapshotReasoning,
    toolArgs, toolResult, previewFragment, toolInputFragment, diagnostic, attributes,
  };
}

export type ContentProjection = ReturnType<typeof createContentProjection>;
