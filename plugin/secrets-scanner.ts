import { Plugin } from "@opencode/plugin";

/**
 * Secrets Scanner - blocks tool calls that would write hardcoded secrets.
 *
 * Scans only content-bearing fields (content for write, newString for edit,
 * and each run of consecutive added lines of patchText for patch) against
 * known secret formats (AWS, GitHub, OpenAI, Anthropic, Stripe, Google, Slack,
 * private key blocks, connection URLs with credentials, and generic credential
 * assignments) and throws before the tool executes when a likely secret is
 * found. Placeholder values and variable references are ignored to avoid false
 * positives. Forms already detected on main keep their original behavior;
 * relaxations apply only to names and syntax main never handled.
 *
 * Large content is scanned at both ends; content too large to scan fully
 * fails closed. Findings for generic assignments never echo a secret value.
 *
 * Scope: only file-writing tools (write, edit, patch). Reading .env files and
 * running shell commands are out of scope for this guard.
 *
 * Disable this plugin via OpenCode config: add `-agent-skills.secrets-scanner`
 * to the `plugins` array in opencode.jsonc.
 */

interface SecretPattern {
  name: string;
  pattern: RegExp;
  reveal?: string;
}

const SECRET_PATTERNS: SecretPattern[] = [
  { name: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    name: "AWS secret access key",
    pattern: /\baws.{0,30}?secret.{0,30}?[A-Z0-9/+=]{32,}/i,
  },
  { name: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  {
    name: "GitHub fine-grained token",
    pattern: /\bgithub_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59,}\b/,
    reveal: "github_pat_",
  },
  { name: "OpenAI or Anthropic API key", pattern: /\bsk-[\w-]{20,}\b/ },
  { name: "Stripe API key", pattern: /\bsk_(live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: "Google API key", pattern: /\bAIza[\w-]{35,}/ },
  { name: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  {
    name: "Private key block",
    pattern: /-----BEGIN (ENCRYPTED |RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY( BLOCK)?-----/,
  },
];

const CREDENTIAL_FIELDS = [
  "password",
  "passwd",
  "pwd",
  "api[_-]?key",
  "api[_-]?secret",
  "secret[_-]?key",
  "access[_-]?token",
  "auth[_-]?token",
  "client[_-]?secret",
  "refresh[_-]?token",
  "private[_-]?key",
  "token",
  "secret",
].join("|");

// An optional prefix covers names such as DB_PASSWORD and OPENAI_API_KEY;
// the required ':' or '=' separator keeps private_key_path and tokenizer out
// of scope. Quoted keys are supported so JSON follows the JS object rule.
const CREDENTIAL_ASSIGNMENT = new RegExp(
  `(?<!\\w)["']?(?:\\w+[_-])?(${CREDENTIAL_FIELDS})["']?\\s*[:=]\\s*`
  + `(?:\`([^\`\\n]+)\`|"([^"\\n]+)"|'([^'\\n]+)'|([\\w+/=-]{4,})(?=[\\s,;)}\\]]|$))`,
  "gi",
);

// A credential embedded in a connection URL, e.g. postgres://user:<password>@host.
// Bounded quantifiers keep the scan linear on long repetitive input. The
// username may be empty, as in redis://:<password>@cache.
const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]{0,20}):\/\/([^/@\s:]{0,64}):([^@\s/]{1,128})@/gi;

const PLACEHOLDER_VALUE
  = /^(?:\$\{|<|%[A-Z_]+%|your|example|sample|placeholder|changeme|dummy|xxx|\*+|test[-_]?key|insert|replace)/i;
const TEMPLATE_EXPRESSION = /^\$\{/;
// Unquoted SCREAMING_SNAKE_CASE values reference code constants rather than
// carrying a literal secret; flagging them creates false positives.
const CODE_CONSTANT = /^[A-Z][A-Z0-9_]*$/;
// Forms main already detected must keep their original behavior; relaxations
// apply only to names and syntax main never handled.
const LEGACY_CREDENTIAL_FIELDS
  = /^(?:api[_-]?key|api[_-]?secret|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password)$/i;
const GENERIC_CREDENTIAL_FIELDS = /^(?:token|secret)$/i;
const VARIABLE_REFERENCE = /^(?:\$|\{)/;
const FILE_PATH_VALUE = /^(?:\.{0,2}[/\\]|[a-z]:[/\\])/i;
const MIN_NEW_VALUE_LENGTH = 6;
const MIN_OPAQUE_VALUE_LENGTH = 12;

/** True when the match uses a key and syntax the scanner on main already handled. */
function isLegacyAssignment(match: string): boolean {
  if (/^["']/.test(match)) {
    return false;
  }
  const key = match.split(/[:=]/)[0]?.trim() ?? "";
  return LEGACY_CREDENTIAL_FIELDS.test(key);
}

const MAX_SCAN_CHARS = 100_000;
// Longest fixed-width secret token plus assignment context. The two windows
// overlap by this much so a token straddling the boundary is still scanned.
const MAX_PATTERN_LENGTH = 256;
const MAX_DEPTH = 4;
// Raised from 512 so later content fields in large structured writes are not
// silently skipped before the scan runs.
const MAX_CONTENT_STRINGS = 4096;
const CONTENT_FIELDS: Record<string, readonly string[]> = {
  write: ["content"],
  edit: ["newString"],
  patch: ["patchText"],
};

/**
 * Redacts a finding. A prefix is exposed only for public token formats whose
 * leading characters identify the provider rather than the secret itself.
 */
function mask(value: string, revealPrefix: boolean, prefix?: string): string {
  return revealPrefix ? `${prefix ?? value.slice(0, 4)}****` : "****";
}

/**
 * Values in forms main already detected keep the original rule: a digit or a
 * long opaque value is a credential, even if it contains whitespace. Forms
 * newly covered here ignore short values, whitespace, file paths, variable
 * references, and identifier-like values under the generic token/secret names.
 */
function isCredentialValue(value: string, legacy: boolean, field: string): boolean {
  if (value === "" || PLACEHOLDER_VALUE.test(value) || TEMPLATE_EXPRESSION.test(value)) {
    return false;
  }
  if (!legacy) {
    if (VARIABLE_REFERENCE.test(value) || FILE_PATH_VALUE.test(value)) {
      return false;
    }
    if (value.length < MIN_NEW_VALUE_LENGTH || /\s/.test(value)) {
      return false;
    }
    if (GENERIC_CREDENTIAL_FIELDS.test(field) && !/\d/.test(value)) {
      return false;
    }
  }
  if (/\d/.test(value)) {
    return true;
  }
  return value.length >= MIN_OPAQUE_VALUE_LENGTH;
}

/** URL credentials that are references, placeholders, or the username are not secrets. */
function isAllowedUrlCredential(username: string, credential: string): boolean {
  return credential === ""
    || PLACEHOLDER_VALUE.test(credential)
    || TEMPLATE_EXPRESSION.test(credential)
    || VARIABLE_REFERENCE.test(credential)
    || /^password$/i.test(credential)
    || (username !== "" && credential === username);
}

/** Scans one bounded chunk and returns a finding or null. */
function scanChunk(text: string): string | null {
  for (const { name, pattern, reveal } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (match !== null) {
      return `${name} (${mask(match[0], true, reveal)})`;
    }
  }
  URL_CREDENTIAL.lastIndex = 0;
  let url: RegExpExecArray | null = URL_CREDENTIAL.exec(text);
  while (url !== null) {
    const username = url[2] ?? "";
    const credential = url[3] ?? "";
    if (!isAllowedUrlCredential(username, credential)) {
      return `Hardcoded credential in connection URL: ${url[1]} = ****`;
    }
    url = URL_CREDENTIAL.exec(text);
  }
  CREDENTIAL_ASSIGNMENT.lastIndex = 0;
  let assignment: RegExpExecArray | null = CREDENTIAL_ASSIGNMENT.exec(text);
  while (assignment !== null) {
    const value = assignment[2] ?? assignment[3] ?? assignment[4] ?? assignment[5] ?? "";
    const field = assignment[1] ?? "";
    const isUnquoted = assignment[5] !== undefined;
    // Bare values are only flagged when they look like generated credentials;
    // plain identifiers and property chains stay allowed.
    if (isUnquoted && (!/\d/.test(value) || CODE_CONSTANT.test(value))) {
      assignment = CREDENTIAL_ASSIGNMENT.exec(text);
      continue;
    }
    if (isCredentialValue(value, isLegacyAssignment(assignment[0]), field)) {
      return `Hardcoded credential assignment: ${field} = ${mask(value, false)}`;
    }
    assignment = CREDENTIAL_ASSIGNMENT.exec(text);
  }
  return null;
}

/**
 * Scans text for likely secrets. Two overlapping windows cover the ends of
 * large content; anything beyond them fails closed with an explicit finding.
 */
export function scanForSecrets(text: string): string | null {
  if (text.length > MAX_SCAN_CHARS * 2) {
    return "Unscanned content exceeds the safe scan limit";
  }
  const firstWindow = text.slice(0, MAX_SCAN_CHARS + MAX_PATTERN_LENGTH);
  const secondWindow = text.slice(Math.max(0, text.length - MAX_SCAN_CHARS - MAX_PATTERN_LENGTH));
  const chunks = text.length > MAX_SCAN_CHARS ? [firstWindow, secondWindow] : [text];
  for (const chunk of chunks) {
    const finding = scanChunk(chunk);
    if (finding !== null) {
      return finding;
    }
  }
  return null;
}

/**
 * Groups each run of consecutive added lines into one block so a credential
 * split across `+` lines is still seen. Headers, context lines, removed lines,
 * file boundaries, and heredoc wrappers end the run and are never scanned.
 * Trailing carriage returns are removed before a line is added to a block.
 */
function patchAddedBlocks(patchText: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  for (const line of patchText.split("\n")) {
    const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (normalized.startsWith("+")) {
      current.push(normalized.slice(1));
      continue;
    }
    if (current.length > 0) {
      blocks.push(current.join("\n"));
      current = [];
    }
  }
  if (current.length > 0) {
    blocks.push(current.join("\n"));
  }
  return blocks;
}

/** Scans runs of added patch lines and fails closed on oversized input. */
function scanPatchForSecrets(patchText: string): string | null {
  if (patchText.length > MAX_SCAN_CHARS * 2) {
    return "Unscanned content exceeds the safe scan limit";
  }
  for (const block of patchAddedBlocks(patchText)) {
    const finding = scanForSecrets(block);
    if (finding !== null) {
      return finding;
    }
  }
  return null;
}

/**
 * Collects strings only from content-bearing fields so filePath and oldString
 * cannot trigger a false positive when a secret is being removed.
 */
function collectContentStrings(
  value: unknown,
  contentFields: readonly string[],
  depth: number,
  visited: WeakSet<object>,
  out: string[],
): void {
  if (depth > MAX_DEPTH || out.length > MAX_CONTENT_STRINGS) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectContentStrings(item, contentFields, depth + 1, visited, out);
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (visited.has(value)) {
    return;
  }
  visited.add(value);
  for (const [key, item] of Object.entries(value)) {
    if (contentFields.includes(key) && typeof item === "string") {
      out.push(item);
      continue;
    }
    collectContentStrings(item, contentFields, depth + 1, visited, out);
  }
}

/**
 * Throws when a content-bearing field in the tool args contains a likely
 * secret. The optional contentFields argument keeps direct callers compatible.
 */
export function guardToolCall(
  tool: string,
  args: unknown,
  contentFields: readonly string[] = CONTENT_FIELDS[tool] ?? ["content", "newString"],
): void {
  const strings: string[] = [];
  collectContentStrings(args, contentFields, 0, new WeakSet(), strings);
  for (const text of strings) {
    const finding = tool === "patch" ? scanPatchForSecrets(text) : scanForSecrets(text);
    if (finding !== null) {
      throw new Error(
        `Blocked by secrets-scanner: ${finding}. `
        + "Remove the secret from the content and use environment variables or a secrets manager instead. "
        + "To disable this plugin, add `-agent-skills.secrets-scanner` to the plugins array in opencode.jsonc.",
      );
    }
  }
}

/**
 * V2 plugin definition. Registers a tool execution hook that scans write,
 * edit, and patch inputs before they reach the filesystem.
 */
export const SecretsScannerPlugin = Plugin.define({
  id: "agent-skills.secrets-scanner",
  async setup(context) {
    await context.tool.hook("execute.before", async (event) => {
      if (event.tool !== "write" && event.tool !== "edit" && event.tool !== "patch") {
        return;
      }
      guardToolCall(event.tool, event.input, CONTENT_FIELDS[event.tool]);
    });
  },
});

export default SecretsScannerPlugin;
