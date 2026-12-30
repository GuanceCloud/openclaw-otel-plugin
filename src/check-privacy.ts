import { readFileSync } from "node:fs";
import { resolvePrivacyPolicy } from "./privacy-policy.js";

function check(file: string | undefined): string | undefined {
  if (!file || process.argv.length !== 3) return "Usage: node dist/check-privacy.cjs <openclaw.json>";
  let json: string;
  try {
    json = readFileSync(file, "utf8");
  } catch {
    return "Cannot read configuration file.";
  }
  let config;
  try {
    const host = JSON.parse(json);
    config = host?.plugins?.entries?.["openclaw-otel-plugin"]?.config;
  } catch {
    // V8's SyntaxError may quote part of the input.
    return "Invalid JSON in configuration file.";
  }
  if (config?.privacy === undefined) return "Missing plugins.entries.openclaw-otel-plugin.config.privacy";
  return resolvePrivacyPolicy(config.privacy, config.captureContent).diagnostic;
}

const problem = check(process.argv[2]);
if (problem) {
  console.error(`PRIVACY_POLICY_INVALID: ${problem}`);
  process.exitCode = 1;
} else {
  console.log("OpenClaw telemetry privacy policy is valid.");
}
