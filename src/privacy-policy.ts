import { RE2JS } from "re2js";
import { stripAnsiEscapeCodes } from "./trace-runtime.js";

const categories = [
  "userInput", "assistantOutput", "toolArguments", "toolResults", "systemInstructions", "attachments",
] as const;
export type ContentCategory = typeof categories[number];
type Action = "keep" | "mask" | "replace" | "drop";
type FieldPath = readonly string[];

type Rule = {
  id: string;
  enabled: boolean;
  action: Action;
  category?: ContentCategory;
  path?: FieldPath;
  pattern?: RE2JS;
  matchKey?: boolean;
  replacement?: string;
  preserveName?: string;
  incompleteKey?: boolean;
};
export type PrivacyPolicy = {
  closed?: boolean;
  invalid?: boolean;
  diagnostic?: string;
  categories: Partial<Record<ContentCategory, boolean>>;
  rules: readonly Rule[];
};

const MASK = "[REDACTED]";
const ARGUMENTS = "gen_ai.tool.call.arguments";
const RESULT = "gen_ai.tool.call.result";
const MAX_INPUT_CHARS = 256_000;
const MAX_NODES = 8_192;
const MAX_EDITS = 8_192;
const credentialKey = /authorization|cookie|password|passwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential/i;
const completeKey = RE2JS.compile(String.raw`(?is)-----BEGIN[ \t]+(?:[A-Z0-9]+[ \t]+)*PRIVATE[ \t]+KEY-----.*?-----END[ \t]+(?:[A-Z0-9]+[ \t]+)*PRIVATE[ \t]+KEY-----`);

function builtin(id: string, pattern: string, replacement?: string, preserveName?: string): Rule {
  return {
    id, enabled: true, action: replacement ? "replace" : "mask",
    pattern: RE2JS.compile(pattern), replacement, preserveName,
  };
}

// OpenClaw's previous preview sanitizer was transparent. Keep that export
// behavior until a rule is explicitly enabled by configuration.
const builtins: readonly Rule[] = [
  { id: "credential-key", enabled: true, matchKey: true, action: "mask" },
  { id: "credential-private-key-block", enabled: true, pattern: completeKey, action: "replace", replacement: "[REDACTED PRIVATE KEY]" },
  {
    ...builtin("credential-private-key-remainder", String.raw`(?is)-----BEGIN[ \t]+(?:[A-Z0-9]+[ \t]+)*PRIVATE[ \t]+KEY-----.*`, "[REDACTED PRIVATE KEY]"),
    incompleteKey: true,
  },
  builtin("credential-header", String.raw`(?im)\b(authorization|cookie)\s*:\s*[^\r\n]+`, MASK, ": "),
  builtin("credential-assignment", String.raw`(?i)\b(password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)`, MASK, "="),
  builtin("credential-bearer", String.raw`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+`, "Bearer [REDACTED]"),
  builtin("credential-token", String.raw`(?i)\b((?:sk|pk|ak)-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,})\b`),
  { ...builtin("phone-number", String.raw`(?:\+86[ .-]?)?\b1[3-9][0-9]{9}\b|(?:\+?\b1[ .-])?(?:\([2-9][0-9]{2}\)[ .-]?|\b[2-9][0-9]{2}[ .-])[2-9][0-9]{2}[ .-][0-9]{4}\b`), enabled: false },
  { ...builtin("email-address", String.raw`(?i)\b[A-Z0-9_%+.-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}\b`), enabled: false },
  { ...builtin("ipv4-address", String.raw`\b(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\b`), enabled: false },
  { ...builtin("credential-jwt", String.raw`\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}`), enabled: false },
];
const defaultPolicy: PrivacyPolicy = { categories: {}, rules: [] };

// Only use fixed schema keys and numeric indexes in diagnostics. In particular,
// never propagate parser exceptions, rule IDs or arbitrary agent names.
class PolicyError extends Error {}

function invalid(path: string, message: string): never {
  throw new PolicyError(`${path}: ${message}`);
}

function checkedObject(value: unknown, path: string, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(path, "expected an object");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(path, "expected a plain object");
  if (keys && Object.keys(value).some((key) => !keys.includes(key))) invalid(path, "unknown field");
  return value as Record<string, unknown>;
}

function optionalString(value: unknown, limit: number, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > limit) invalid(path, `expected a string of at most ${limit} characters`);
  return value;
}

const validLabel = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);

function mergeSection(policy: PrivacyPolicy, raw: unknown, path: string): PrivacyPolicy {
  const section = checkedObject(raw, path, ["categories", "rules"]);
  const flags = { ...policy.categories };
  if (section.categories !== undefined) {
    for (const [name, value] of Object.entries(checkedObject(section.categories, `${path}.categories`, categories))) {
      if (typeof value !== "boolean") invalid(`${path}.categories.${name}`, "expected a boolean");
      flags[name as ContentCategory] = value;
    }
  }
  if (section.rules === undefined) return { categories: flags, rules: policy.rules };
  if (!Array.isArray(section.rules) || section.rules.length > 128) invalid(`${path}.rules`, "expected an array of at most 128 rules");
  const inherited = new Map(policy.rules.map((rule) => [rule.id, rule]));
  const overrides = new Map<string, Rule>();
  for (const [index, value] of section.rules.entries()) {
    const at = `${path}.rules[${index}]`;
    const raw = checkedObject(value, at, ["id", "category", "enabled", "action", "fieldPath", "pattern", "replacement", "riskType"]);
    const { id, enabled, action, category } = raw;
    if (category !== undefined && !categories.includes(category as ContentCategory)) {
      invalid(`${at}.category`, `use one of ${categories.join(", ")}`);
    }
    if (!validLabel(id) || overrides.has(id)) invalid(`${at}.id`, "expected a unique 1-64 character ASCII label");
    if (enabled !== undefined && typeof enabled !== "boolean") invalid(`${at}.enabled`, "expected a boolean");
    if (action !== undefined && action !== "keep" && action !== "mask" && action !== "replace" && action !== "drop") invalid(`${at}.action`, "use keep, mask, replace or drop");
    const fieldPath = optionalString(raw.fieldPath, 256, `${at}.fieldPath`);
    const pattern = optionalString(raw.pattern, 2048, `${at}.pattern`);
    const replacement = optionalString(raw.replacement, 1024, `${at}.replacement`);
    const riskType = optionalString(raw.riskType, 64, `${at}.riskType`);
    if (riskType && !validLabel(riskType)) invalid(`${at}.riskType`, "expected a 1-64 character ASCII label");

    const base = inherited.get(id);
    if (!base && action === undefined) invalid(`${at}.action`, "required unless inherited");
    const rule: Rule = base ? { ...base } : { id, enabled: true, action: "keep" };
    if (category !== undefined) rule.category = category as ContentCategory;
    if (enabled !== undefined) rule.enabled = enabled;
    if (action !== undefined) {
      if (rule.preserveName && action !== rule.action) rule.replacement = undefined;
      if (action !== "replace") rule.preserveName = undefined;
      rule.action = action;
    }
    if (fieldPath !== undefined) {
      rule.path = fieldPath ? fieldPath.split(".") : undefined;
      if (rule.path?.some((segment) => segment !== "*" && !validLabel(segment))) invalid(`${at}.fieldPath`, "use dot-separated labels or * segments");
      if (rule.path) rule.matchKey = false;
    }
    if (pattern !== undefined) {
      try {
        rule.pattern = pattern ? RE2JS.compile(pattern) : undefined;
      } catch {
        invalid(`${at}.pattern`, "invalid RE2 expression");
      }
      rule.matchKey = false;
      rule.preserveName = undefined;
      rule.incompleteKey = false;
    }
    if (replacement !== undefined) {
      rule.replacement = replacement;
      rule.preserveName = undefined;
    }
    if (!rule.category && !rule.path && !rule.pattern && !rule.matchKey) {
      invalid(at, "supply category, fieldPath or pattern");
    }
    overrides.set(id, rule);
    inherited.delete(id);
  }
  const rules = [...overrides.values(), ...inherited.values()];
  if (rules.length > 128) invalid(`${path}.rules`, "too many effective rules");
  return { categories: flags, rules };
}

export function resolvePrivacyPolicy(raw: unknown, captureMode?: unknown): PrivacyPolicy {
  const closed = captureMode === "none";
  if (!closed && captureMode !== undefined && captureMode !== "preview" && captureMode !== "full") {
    return { ...defaultPolicy, closed: true, invalid: true, diagnostic: "captureContent: use preview, full or none" };
  }
  if (raw === undefined) return closed ? { ...defaultPolicy, closed } : defaultPolicy;
  try {
    const value = checkedObject(raw, "privacy", ["defaults", "agents"]);
    // Legacy credential rules inherit enabled=true when explicitly configured.
    // OpenClaw has no implicit credential replacement. The opt-in rules
    // require enabled=true even when their other fields have been patched.
    const inherited = { categories: {}, rules: builtins };
    const defaults = value.defaults === undefined ? inherited : mergeSection(inherited, value.defaults, "privacy.defaults");
    let selected = defaults;
    if (value.agents !== undefined) {
      const agents = checkedObject(value.agents, "privacy.agents");
      for (const [index, name] of Object.keys(agents).sort().entries()) {
        const override = mergeSection(defaults, agents[name], `privacy.agents[${index}]`);
        if (name === "openclaw") selected = override;
      }
    }
    if (closed) return { ...defaultPolicy, closed };
    return {
      ...selected,
      rules: selected.rules.filter((rule) => rule.enabled && !inherited.rules.includes(rule)),
    };
  } catch (error) {
    const diagnostic = error instanceof PolicyError ? error.message : "privacy: invalid policy";
    return { ...defaultPolicy, closed: true, invalid: true, diagnostic };
  }
}

export function allowsContent(policy: PrivacyPolicy, category: ContentCategory): boolean {
  return !policy.closed && policy.categories[category] !== false;
}

export function hasContentPolicy(policy: PrivacyPolicy): boolean {
  return Boolean(policy.closed || policy.rules.length || Object.values(policy.categories).includes(false));
}

function selected(rule: Rule, paths: readonly FieldPath[], key: string, derived: boolean): boolean {
  if (rule.matchKey) return !derived && credentialKey.test(key);
  if (!rule.path) return !derived;
  return paths.some((path) => path.length === rule.path!.length
    && rule.path!.every((segment, index) => segment === "*" || segment === path[index]));
}

type Edit = { start: number; end: number; replacement: string };

function findTextEdits(text: string, rules: readonly Rule[]): Edit[] | undefined {
  if (text.length > MAX_INPUT_CHARS) return undefined;
  let edits: Edit[] = [];
  for (const rule of rules) {
    if (!rule.pattern) continue;
    let offset = 0;
    if (rule.incompleteKey) {
      const keys = completeKey.matcher(text);
      while (keys.find()) offset = keys.end();
    }
    const matcher = rule.pattern.matcher(text.slice(offset));
    const additions: Edit[] = [];
    let upper = 0;
    while (matcher.find()) {
      const start = offset + matcher.start();
      const end = offset + matcher.end();
      if (rule.action === "drop") return undefined;
      while (upper < edits.length && edits[upper].end <= start
        && (edits[upper].start < start || end > start)) upper++;
      if (upper < edits.length && (edits[upper].start < end || edits[upper].start === start)) continue;
      const replacement = rule.action === "keep" ? text.slice(start, end)
        : rule.preserveName ? matcher.group(1) + rule.preserveName + (rule.replacement ?? "")
        : rule.action === "mask" ? MASK : rule.replacement ?? "";
      additions.push({ start, end, replacement });
      if (additions.length + edits.length > MAX_EDITS) return undefined;
    }
    edits = edits.concat(additions).sort((a, b) => a.start - b.start || a.end - b.end);
  }
  return edits.filter(({ start, end, replacement }) => text.slice(start, end) !== replacement);
}

function applyTextEdits(text: string, edits: readonly Edit[]): string | undefined {
  let start = 0;
  const output = edits.map((edit) => {
    const piece = text.slice(start, edit.start) + edit.replacement;
    start = edit.end;
    return piece;
  }).join("") + text.slice(start);
  return output.length <= MAX_INPUT_CHARS ? output : undefined;
}

function filterText(text: string, rules: readonly Rule[]): string | undefined {
  const edits = findTextEdits(text, rules);
  return edits && applyTextEdits(text, edits);
}

const attachmentTypes = new Set([
  "image", "image_url", "input_image", "output_image", "audio", "input_audio", "video",
  "file", "input_file", "output_file", "attachment", "document", "resource", "resource_link",
]);

function isAttachment(record: Record<string, unknown>): boolean {
  return ArrayBuffer.isView(record) || record instanceof ArrayBuffer
    || (typeof record.type === "string" && (record.type === "Buffer" || attachmentTypes.has(record.type.toLowerCase())))
    || (typeof record.mimeType === "string" && /^(?:image|audio|video)\//i.test(record.mimeType));
}

function sourceCategory(policy: PrivacyPolicy, value: unknown, parent: ContentCategory): ContentCategory | undefined {
  if (!value || typeof value !== "object") return parent;
  const record = value as Record<string, unknown>;
  const instruction = record.role === "system" || record.role === "developer"
    || record.type === "system" || record.type === "developer" || record.type === "system_instruction";
  if (instruction && !allowsContent(policy, "systemInstructions")) return undefined;
  if (isAttachment(record)) return "attachments";
  return instruction ? "systemInstructions" : parent;
}

export function filterContent(
  policy: PrivacyPolicy,
  category: ContentCategory,
  value: unknown,
  path: string,
  aliases: readonly string[] = [],
  options: { derived?: boolean; structured?: boolean; alsoFrom?: ContentCategory } = {},
): unknown {
  if (!allowsContent(policy, category) || (options.alsoFrom && !allowsContent(policy, options.alsoFrom)) || value === undefined) return undefined;
  if (!hasContentPolicy(policy)) return value;
  let nodes = 0;
  let chars = 0;
  const walk = (current: unknown, paths: readonly FieldPath[], key: string, depth: number, parent: ContentCategory): unknown => {
    if (++nodes > MAX_NODES || depth > 32) return undefined;
    let parsed: object | undefined;
    if (typeof current === "string") {
      chars += current.length;
      if (chars > MAX_INPUT_CHARS) return undefined;
      if (options.structured && /^\s*[\[{]/.test(current)) {
        try {
          parsed = JSON.parse(current);
        } catch {
          // A string that merely resembles JSON still receives text rules.
        }
      }
    }
    const source = sourceCategory(policy, parsed ?? current, parent);
    if (!source || !allowsContent(policy, source)) return undefined;
    const rules = policy.rules.filter((rule) => (!rule.category || rule.category === source || rule.category === options.alsoFrom)
      && selected(rule, paths, key, options.derived === true));
    const whole = rules.find((rule) => !rule.pattern);
    if (whole && whole.action !== "keep") {
      if (whole.action === "drop") return undefined;
      return whole.action === "mask" ? MASK : whole.replacement ?? "";
    }

    if (typeof current === "string") {
      if (parsed !== undefined) {
        // Unscoped patterns still run on decoded children. Scoped patterns
        // also inspect the original text at the selected field path.
        const scoped = whole ? [] : rules.filter((rule) => rule.path && rule.pattern);
        const original = scoped.length ? stripAnsiEscapeCodes(current) : current;
        const edits = findTextEdits(original, scoped);
        if (!edits) return undefined;
        if (edits.length === 1 && edits[0].start === 0 && edits[0].end === original.length) {
          return applyTextEdits(original, edits);
        }
        const filtered = walkObject(parsed, paths, depth, source);
        if (filtered === undefined) return undefined;
        const serialized = JSON.stringify(filtered);
        if (serialized === JSON.stringify(parsed)) return edits.length ? applyTextEdits(original, edits) : current;
        if (!edits.length) return serialized;

        // If child filtering changes the original pattern matches, omit
        // the field to enforce both policies and leave replacements intact.
        const remaining = findTextEdits(serialized, scoped);
        if (!remaining || remaining.length !== edits.length || edits.some((edit, index) => {
          const next = remaining[index];
          return edit.replacement !== next.replacement
            || original.slice(edit.start, edit.end) !== serialized.slice(next.start, next.end);
        })) return undefined;
        return applyTextEdits(serialized, remaining);
      }
      if (whole?.action === "keep") return current;
      const cleaned = stripAnsiEscapeCodes(current);
      return filterText(cleaned, rules);
    }
    if (current && typeof current === "object") return walkObject(current, paths, depth, source);
    if (current === null || typeof current === "number" || typeof current === "boolean") {
      if (whole || current === null) return current;
      const text = String(current);
      const filtered = filterText(text, rules);
      return filtered === text ? current : filtered;
    }
    return undefined;
  };
  function walkObject(current: object, paths: readonly FieldPath[], depth: number, source: ContentCategory): unknown {
    const entries = Object.entries(current);
    if (entries.length > MAX_NODES) return undefined;
    const filterChild = (key: string, value: unknown) =>
      walk(value, paths.map((path) => [...path, key]), key, depth + 1, source);
    if (Array.isArray(current)) return current.map((value, index) => filterChild(String(index), value) ?? null);
    return Object.fromEntries(entries.map(([key, value]) => [key, filterChild(key, value)])
      .filter(([, value]) => value !== undefined));
  }
  try {
    return walk(value, [path, ...aliases].map((item) => item.split(".")), "", 0, category);
  } catch {
    return undefined;
  }
}

export function filterToolValue(
  policy: PrivacyPolicy,
  category: "toolArguments" | "toolResults",
  value: unknown,
  aliases: readonly string[] = [],
): unknown {
  return filterContent(policy, category, value, category === "toolArguments" ? ARGUMENTS : RESULT, aliases, { structured: true });
}
