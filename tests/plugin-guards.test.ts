import { describe, expect, it } from "bun:test";
import { guardToolCall, scanForSecrets, SecretsScannerPlugin } from "../plugin/secrets-scanner";
import { findDangerousCommand, ToolGuardianPlugin } from "../plugin/tool-guardian";

// Built from fragments so test fixtures do not embed literal secret values.
const ENCRYPTED_PRIVATE_KEY_HEADER = ["-----BEGIN ", "ENCRYPTED ", "PRIVATE KEY-----"].join("");
const AWS_ACCESS_KEY = "AKIA" + "IOSFODNN7EXAMPLE";
const SHORT_PASSWORD_ASSIGNMENT = "password=" + "hunter2";
const SHORT_SECRET_VALUE = "hunter" + "2";
const LONG_SECRET_VALUE = "correct-" + "horse-" + "battery";
const GENERATED_CREDENTIAL_VALUE = "a1b2c3d4" + "e5f6g7h8";
const OPENAI_CREDENTIAL_VALUE = "a1b2c3d4" + "e5f6g7h8" + "i9j0";
const URL_PASSWORD_VALUE = "s3cr3t" + "pass";
const GITHUB_FINE_GRAINED_TOKEN = `github_pat_${"A".repeat(22)}_${"B".repeat(59)}`;
// eslint-disable-next-line no-template-curly-in-string -- literal placeholder value under test
const TEMPLATE_PLACEHOLDER_ASSIGNMENT = "password: \"${DB_PASSWORD}\"";

type HookCallback = (event: never) => Promise<void>;

interface CapturedHooks {
  tool: Record<string, HookCallback>;
  shell: Record<string, HookCallback>;
  session: Record<string, HookCallback>;
}

interface HarnessLocation {
  directory: string;
  project: {
    directory: string;
    canonical: string;
  };
}

type PluginContext = Parameters<typeof SecretsScannerPlugin.setup>[0];

function defaultLocation(): HarnessLocation {
  const directory = process.cwd();
  return {
    directory,
    project: { directory, canonical: directory },
  };
}

/**
 * Builds a minimal V2 plugin context that records registered hooks so tests
 * can invoke them directly.
 */
function createHarness(location: HarnessLocation = defaultLocation()): {
  context: PluginContext;
  hooks: CapturedHooks;
} {
  const hooks: CapturedHooks = { tool: {}, shell: {}, session: {} };
  const register = (domain: keyof CapturedHooks) => {
    return async (name: string, callback: HookCallback): Promise<{ dispose: () => Promise<void> }> => {
      hooks[domain][name] = callback;
      return { dispose: async () => {} };
    };
  };
  const context = {
    location,
    tool: { hook: register("tool") },
    shell: { hook: register("shell") },
    session: { hook: register("session") },
  } as unknown as PluginContext;
  return { context, hooks };
}

/**
 * Returns a registered hook or fails loudly when setup did not register it.
 */
function getHook(hooks: Record<string, HookCallback>, name: string): HookCallback {
  const hook = hooks[name];
  if (!hook) {
    throw new Error(`Expected hook ${name} to be registered`);
  }
  return hook;
}

describe("Secrets Scanner", () => {
  it("detects known secret formats", () => {
    expect(scanForSecrets(ENCRYPTED_PRIVATE_KEY_HEADER)).toMatch(/Private key/);
    expect(scanForSecrets("key = \"AKIAIOSFODNN7EXAMPLE\" and more")).toMatch(/AWS access key/);
    expect(scanForSecrets("token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm")).toMatch(/GitHub token/);
    expect(scanForSecrets("Bearer sk-proj-abcdefghij01234567890ABCDE")).toMatch(/OpenAI or Anthropic/);
    expect(scanForSecrets("pk=sk_live_abcdefghijklmnop")).toMatch(/Stripe API key/);
    expect(scanForSecrets("key=AIzaSyA-1234567890abcdefghijklmnopqrstuvw")).toMatch(/Google API key/);
    expect(scanForSecrets("slack=xoxb-123456-abcdef")).toMatch(/Slack token/);
    expect(scanForSecrets("-----BEGIN RSA PRIVATE KEY-----")).toMatch(/Private key/);
    expect(scanForSecrets("aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")).toMatch(
      /AWS secret access key/,
    );
  });

  it("detects hardcoded credential assignments but ignores placeholders", () => {
    expect(scanForSecrets("const config = { password: \"correct-horse-battery\" }")).toMatch(
      /Hardcoded credential assignment/,
    );
    expect(scanForSecrets("const config = { apiKey: \"your-api-key-here\" }")).toBeNull();
    expect(scanForSecrets("const config = { authToken: \"<token-from-env>\" }")).toBeNull();
    expect(scanForSecrets("const config = { apiKey: process.env.API_KEY }")).toBeNull();
  });

  it("detects backtick and unquoted credential assignments", () => {
    expect(scanForSecrets("const apiKey = `abcdefghijklmnopqrstuvwxyz12`;")).toMatch(
      /Hardcoded credential assignment/,
    );
    expect(scanForSecrets("password=hunter2secretpassword")).toMatch(
      /Hardcoded credential assignment/,
    );
    expect(scanForSecrets("const config = { apiKey: process.env.API_KEY }")).toBeNull();
  });

  it("masks generic credential values without leaking a prefix", () => {
    const finding = scanForSecrets("const config = { password: \"correct-horse-battery\" }");
    expect(finding).toMatch(/Hardcoded credential assignment/);
    expect(finding).not.toContain("corr");
    expect(scanForSecrets("token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm")).toMatch(
      /ghp_\*\*\*\*/,
    );
  });

  it("scans the tail of large content and fails closed on unscanned gaps", () => {
    const prefix = `${"x".repeat(100_000)} `;
    expect(scanForSecrets(`${prefix}AKIAIOSFODNN7EXAMPLE`)).toMatch(/AWS access key/);
    expect(scanForSecrets("x".repeat(250_000))).toMatch(/Unscanned content/);
  });

  it("passes clean content", () => {
    expect(scanForSecrets("const greeting = 'hello world'; export default greeting;")).toBeNull();
    expect(scanForSecrets("risk-based testing and task-description docs")).toBeNull();
  });

  it("detects short password assignments without flagging code constants", () => {
    expect(scanForSecrets(SHORT_PASSWORD_ASSIGNMENT)).toMatch(/Hardcoded credential/);
    expect(scanForSecrets("const API_KEY = SOME_LONG_CONSTANT_2;")).toBeNull();
  });

  it("applies the template-expression exemption only at the start of a value", () => {
    // eslint-disable-next-line no-template-curly-in-string -- literal credential value under test
    expect(scanForSecrets("password: \"" + "${ENV_VALUE}\"")).toBeNull();
    // eslint-disable-next-line no-template-curly-in-string -- literal credential value under test
    expect(scanForSecrets("password: \"" + "hunter${ENV_VALUE}\"")).toMatch(/Hardcoded credential/);
  });

  it("overlaps scan windows so a boundary-straddling token is found", () => {
    const prefix = `${"x".repeat(100_000 - 10 - 1)} `;
    const suffix = ` ${"x".repeat(200_000 - prefix.length - AWS_ACCESS_KEY.length - 1)}`;
    expect(scanForSecrets(prefix + AWS_ACCESS_KEY + suffix)).toMatch(/AWS access key/);
    expect(scanForSecrets("x".repeat(200_001))).toMatch(/Unscanned content/);
  });

  it("scans content fields beyond the old string cap", () => {
    const fields = Array.from({ length: 600 }, (_item, index) => ({
      content: index === 599 ? AWS_ACCESS_KEY : "safe content",
    }));
    expect(() => guardToolCall("write", { fields })).toThrow(/secrets-scanner/);
  });

  it("blocks every required credential format", () => {
    const mustBlock = [
      `password: "${SHORT_SECRET_VALUE}"`,
      `passwd="${SHORT_SECRET_VALUE}"`,
      `pwd = "${SHORT_SECRET_VALUE}"`,
      `"password": "${LONG_SECRET_VALUE}"`,
      `DB_PASSWORD="${LONG_SECRET_VALUE}"`,
      `OPENAI_API_KEY="${OPENAI_CREDENTIAL_VALUE}"`,
      `token: "${GENERATED_CREDENTIAL_VALUE}"`,
      `secret = "${GENERATED_CREDENTIAL_VALUE}"`,
      `refresh_token = "${GENERATED_CREDENTIAL_VALUE}"`,
      `private_key = "${GENERATED_CREDENTIAL_VALUE}"`,
      `DATABASE_URL=postgres://admin:${URL_PASSWORD_VALUE}@db.internal:5432/app`,
      GITHUB_FINE_GRAINED_TOKEN,
    ];
    for (const sample of mustBlock) {
      expect(scanForSecrets(sample)).not.toBeNull();
    }
  });

  it("never echoes a generic credential value in a finding", () => {
    const mustBlock = [
      `password: "${SHORT_SECRET_VALUE}"`,
      `"password": "${LONG_SECRET_VALUE}"`,
      `DB_PASSWORD="${LONG_SECRET_VALUE}"`,
      `DATABASE_URL=postgres://admin:${URL_PASSWORD_VALUE}@db.internal:5432/app`,
    ];
    const fragments = [SHORT_SECRET_VALUE, URL_PASSWORD_VALUE, "correct", "horse", "battery"];
    for (const sample of mustBlock) {
      const finding = scanForSecrets(sample);
      expect(finding).not.toBeNull();
      for (const fragment of fragments) {
        expect(finding).not.toContain(fragment);
      }
    }
  });

  it("allows the documented non-secret values", () => {
    const mustAllow = [
      TEMPLATE_PLACEHOLDER_ASSIGNMENT,
      `apiKey: "your-api-key-here"`,
      `authToken: "<token-from-env>"`,
      `const apiKey = process.env.API_KEY`,
      `const API_KEY = SOME_LONG_CONSTANT_2;`,
      `interface Login { password: string; token: string }`,
      `const token = getToken();`,
      `max_tokens: 4096`,
      `tokenizer: "cl100k_base"`,
      `password: ""`,
      `password: "Password"`,
      `"password": "Kata sandi"`,
      `"password": "Enter your password"`,
      `private_key_path: "./certs/server.key"`,
      `DATABASE_URL=postgres://localhost:5432/app`,
      `DATABASE_URL=postgres://user:<password>@localhost:5432/app`,
    ];
    for (const sample of mustAllow) {
      expect(scanForSecrets(sample)).toBeNull();
    }
  });

  it("keeps blocking long passphrases that main detected", () => {
    const mustBlock = [
      `password: "${"correct" + " horse battery staple"}"`,
      `password = "${"My" + " Secret Passphrase"}"`,
      `client_secret: "${"blue river" + " stone lamp"}"`,
    ];
    for (const sample of mustBlock) {
      expect(scanForSecrets(sample)).toMatch(/Hardcoded credential assignment/);
    }
  });

  it("allows newly covered generic names, paths, and variable URLs", () => {
    const mustAllow = [
      `pwd = "/home/runner/work/app2"`,
      `secret: "s3"`,
      `token: "utf8"`,
      `token: "refresh_token"`,
      `token: "authentication"`,
      `secret: "my-secret-name"`,
      `max_token: 4096`,
      `eos_token: 50256`,
      `"password": "Min 8 characters"`,
      `DATABASE_URL=postgres://postgres:postgres@localhost:5432/app`,
      `DATABASE_URL=postgres://user:password@localhost:5432/app`,
      `DATABASE_URL=postgres://app:$DB_PASSWORD@db:5432/app`,
      `url = f"postgres://{user}:{password}@{host}/db"`,
    ];
    for (const sample of mustAllow) {
      expect(scanForSecrets(sample)).toBeNull();
    }
  });

  it("blocks a URL credential with an empty username", () => {
    expect(scanForSecrets(`REDIS_URL=redis://:${URL_PASSWORD_VALUE}@cache:6379`)).toMatch(
      /Hardcoded credential in connection URL/,
    );
  });

  it("keeps blocking forms main detected with prefixes, quoting, and nesting", () => {
    const bcryptValue = "$2b$10$" + "abcdefghijklmnopqrstuv";
    const mustBlock = [
      `db-password: "${"correct horse" + " battery staple"}"`,
      `x-api-key: "${"abcd efgh" + " ijkl mnop"}"`,
      `my-client_secret: "${"blue river" + " stone lamp"}"`,
      `db-password: "${"/very/long/" + "secret/value"}"`,
      `'password: "${"correct horse" + " battery staple"}"'`,
      `secret: "password = 'abcdefgh12345678'"`,
      `token: "x api_key='abcdefghijklmnop'"`,
      `DB_PASSWORD="${bcryptValue}"`,
      `DATABASE_URL=postgres://app:${bcryptValue}@db:5432/app`,
    ];
    for (const sample of mustBlock) {
      expect(scanForSecrets(sample)).not.toBeNull();
    }
  });

  it("allows short values under the second pass", () => {
    expect(scanForSecrets(`password: "v2"`)).toBeNull();
    expect(scanForSecrets(`api_key: "1"`)).toBeNull();
  });

  it("allows variable-like, path-like, and whitespace values in pass two", () => {
    const mustAllow = [
      `OPENAI_API_KEY="${"$OPENAI_API_KEY"}"`,
      `DB_PASSWORD="${"$POSTGRES_PASSWORD"}"`,
      `DB_PASSWORD="${"$env:DB_PASSWORD"}"`,
      `DB_PASSWORD="${"$(cat /run/secrets/db)"}"`,
      `DB_PASSWORD="${"/run/secrets/db_password"}"`,
      `MY_PASSWORD: "Enter your password"`,
      `confirm_password: "Confirm password"`,
      `db_password: "{{ vault_db_password }}"`,
      `"client_secret": "{{CLIENT_SECRET}}"`,
      `max_token = 128000`,
      `eos_token: 128009`,
    ];
    for (const sample of mustAllow) {
      expect(scanForSecrets(sample)).toBeNull();
    }
  });

  it("blocks compound fields and names the full field", () => {
    const value = "AbCdEfGh" + "IjKlMnOpQrSt";
    const cases: Array<[string, string]> = [
      [`"client_secret": "${value}"`, "client_secret"],
      [`"access_token": "${value}"`, "access_token"],
      [`"auth_token": "${value}"`, "auth_token"],
      [`"refresh_token": "${value}"`, "refresh_token"],
      [`MY_CLIENT_SECRET= "${value}"`, "client_secret"],
      [`GH_ACCESS_TOKEN: "${value}"`, "access_token"],
    ];
    for (const [sample, field] of cases) {
      const finding = scanForSecrets(sample);
      expect(finding).toMatch(/Hardcoded credential assignment/);
      expect(finding?.toLowerCase()).toContain(field);
    }
  });

  it("still blocks concrete DB_PASSWORD values", () => {
    expect(scanForSecrets(`DB_PASSWORD="hunter2x"`)).toMatch(/Hardcoded credential assignment/);
    expect(scanForSecrets(`DB_PASSWORD="${"$2b$10$abcdefghijklmnopqrstuv"}"`)).toMatch(
      /Hardcoded credential assignment/,
    );
    expect(scanForSecrets(`DB_PASSWORD=abcd1234efgh`)).toMatch(/Hardcoded credential assignment/);
  });

  it("does not backtrack on long repetitive input", () => {
    const started = performance.now();
    expect(scanForSecrets("a.".repeat(100_000))).toBeNull();
    expect(scanForSecrets("a-".repeat(100_000))).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("Secrets Scanner plugin", () => {
  it("blocks write and edit calls containing secrets", async () => {
    const harness = createHarness();
    await SecretsScannerPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.tool, "execute.before");

    await expect(
      hook({
        tool: "write",
        input: { filePath: "a.ts", content: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm" },
      } as never),
    ).rejects.toThrow(/secrets-scanner/);

    await expect(
      hook({
        tool: "edit",
        input: { filePath: "a.ts", oldString: "before", newString: "AKIAIOSFODNN7EXAMPLE" },
      } as never),
    ).rejects.toThrow(/secrets-scanner/);

    await expect(
      hook({
        tool: "read",
        input: { filePath: ".env", content: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm" },
      } as never),
    ).resolves.toBeUndefined();
  });

  it("ignores filePath and oldString when scanning writes and edits", async () => {
    const harness = createHarness();
    await SecretsScannerPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.tool, "execute.before");

    await expect(
      hook({
        tool: "edit",
        input: {
          filePath: "a.ts",
          oldString: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm",
          newString: "const token = process.env.GITHUB_TOKEN;",
        },
      } as never),
    ).resolves.toBeUndefined();

    await expect(
      hook({
        tool: "write",
        input: {
          filePath: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm.ts",
          content: "const greeting = 'hello';",
        },
      } as never),
    ).resolves.toBeUndefined();

    await expect(
      hook({
        tool: "edit",
        input: {
          filePath: "a.ts",
          oldString: "before",
          newString: "AKIAIOSFODNN7EXAMPLE",
        },
      } as never),
    ).rejects.toThrow(/secrets-scanner/);
  });

  it("blocks patch calls that add a secret in Add File and Update File hunks", async () => {
    const harness = createHarness();
    await SecretsScannerPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.tool, "execute.before");

    const addFile = [
      "*** Begin Patch",
      "*** Add File: config.ts",
      `+password: "${SHORT_SECRET_VALUE}"`,
      "*** End Patch",
    ].join("\n");
    await expect(hook({ tool: "patch", input: { patchText: addFile } } as never)).rejects.toThrow(
      /secrets-scanner/,
    );

    const updateFile = [
      "*** Begin Patch",
      "*** Update File: config.ts",
      "@@ config",
      `-password: "${SHORT_SECRET_VALUE}"`,
      `+token: "${GENERATED_CREDENTIAL_VALUE}"`,
      "*** End Patch",
    ].join("\n");
    await expect(hook({ tool: "patch", input: { patchText: updateFile } } as never)).rejects.toThrow(
      /secrets-scanner/,
    );

    const moveFile = [
      "*** Begin Patch",
      "*** Update File: old.ts",
      "*** Move to: new.ts",
      "@@ config",
      `+secret = "${GENERATED_CREDENTIAL_VALUE}"`,
      "*** End Patch",
    ].join("\n");
    await expect(hook({ tool: "patch", input: { patchText: moveFile } } as never)).rejects.toThrow(
      /secrets-scanner/,
    );
  });

  it("blocks secrets in later files, CRLF patches, and heredoc-wrapped patches", async () => {
    const harness = createHarness();
    await SecretsScannerPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.tool, "execute.before");

    const multipleFiles = [
      "*** Begin Patch",
      "*** Add File: first.ts",
      "+const greeting = 'hello';",
      "*** Add File: second.ts",
      `+DB_PASSWORD="${LONG_SECRET_VALUE}"`,
      "*** End Patch",
    ].join("\n");
    await expect(hook({ tool: "patch", input: { patchText: multipleFiles } } as never)).rejects.toThrow(
      /secrets-scanner/,
    );

    const crlf = [
      "*** Begin Patch",
      "*** Add File: config.ts",
      `+password: "${SHORT_SECRET_VALUE}"`,
      "*** End Patch",
    ].join("\r\n");
    await expect(hook({ tool: "patch", input: { patchText: crlf } } as never)).rejects.toThrow(/secrets-scanner/);

    const heredoc = [
      "cat <<'PATCH'",
      "*** Begin Patch",
      "*** Add File: config.ts",
      `+password: "${SHORT_SECRET_VALUE}"`,
      "*** End Patch",
      "PATCH",
    ].join("\n");
    await expect(hook({ tool: "patch", input: { patchText: heredoc } } as never)).rejects.toThrow(/secrets-scanner/);
  });

  it("blocks credentials split across consecutive added lines", async () => {
    const harness = createHarness();
    await SecretsScannerPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.tool, "execute.before");

    const splitPassword = [
      "*** Begin Patch",
      "*** Update File: config.ts",
      "@@ config",
      "+const password =",
      `+  "${SHORT_SECRET_VALUE}";`,
      "*** End Patch",
    ].join("\n");
    await expect(hook({ tool: "patch", input: { patchText: splitPassword } } as never)).rejects.toThrow(
      /secrets-scanner/,
    );

    const splitApiKey = [
      "*** Begin Patch",
      "*** Add File: config.ts",
      `+"api_key":`,
      `+  "${GENERATED_CREDENTIAL_VALUE}"`,
      "*** End Patch",
    ].join("\n");
    await expect(hook({ tool: "patch", input: { patchText: splitApiKey } } as never)).rejects.toThrow(
      /secrets-scanner/,
    );

    const separated = [
      "*** Begin Patch",
      "*** Add File: first.ts",
      "+const password =",
      "*** Add File: second.ts",
      `+  "${SHORT_SECRET_VALUE}";`,
      "*** End Patch",
    ].join("\n");
    await expect(hook({ tool: "patch", input: { patchText: separated } } as never)).resolves.toBeUndefined();
  });

  it("allows patches that only remove a secret or add safe lines", async () => {
    const harness = createHarness();
    await SecretsScannerPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.tool, "execute.before");

    const removal = [
      "*** Begin Patch",
      "*** Update File: config.ts",
      "@@ config",
      `-password: "${SHORT_SECRET_VALUE}"`,
      "*** End Patch",
    ].join("\n");
    await expect(hook({ tool: "patch", input: { patchText: removal } } as never)).resolves.toBeUndefined();

    const safe = [
      "*** Begin Patch",
      "*** Add File: config.ts",
      "+const token = process.env.TOKEN;",
      "*** End Patch",
    ].join("\n");
    await expect(hook({ tool: "patch", input: { patchText: safe } } as never)).resolves.toBeUndefined();
  });

  it("fails closed on oversized patch text", async () => {
    const harness = createHarness();
    await SecretsScannerPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.tool, "execute.before");

    await expect(hook({ tool: "patch", input: { patchText: "x".repeat(250_000) } } as never)).rejects.toThrow(
      /Unscanned content/,
    );
  });
});

describe("Tool Guardian", () => {
  it("blocks catastrophic delete targets", () => {
    expect(findDangerousCommand("rm -rf /")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -fr ~")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -r -f $HOME")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf .")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf *")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("Remove-Item -Recurse -Force C:\\")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm --recursive --force /")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm --recursive --force ~")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm --recursive --force .")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm --recursive --force *")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -r --force /")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm --recursive -f /")).toMatch(/Recursive force delete/);
  });

  it("blocks glob, quoted, and traversal variants of catastrophic targets", () => {
    expect(findDangerousCommand("rm -rf /*")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -fr /*")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf /* --no-preserve-root")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf ~/*")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf $HOME/*")).toMatch(/Recursive force delete/);
    // eslint-disable-next-line no-template-curly-in-string -- literal shell string under test
    expect(findDangerousCommand("rm -rf ${HOME}/*")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf \"$HOME\"")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf /.")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf /..")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -r -f /tmp/..")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf /home/../")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("Remove-Item -Recurse -Force C:\\*")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("Remove-Item -Recurse -Force \"$env:USERPROFILE\"")).toMatch(/Recursive force delete/);
  });

  it("blocks uppercase force-delete flag variants", () => {
    expect(findDangerousCommand("rm -RF /")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rF /")).toMatch(/Recursive force delete/);
  });

  it("blocks delete commands split by shell metacharacters", () => {
    expect(findDangerousCommand("rm -rf /; echo ok")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf ~/;echo")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf /|cat")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("echo ok && rm -rf /")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf /\n echo ok")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("(rm -rf /)")).toMatch(/Recursive force delete/);
  });

  it("blocks relative traversal escapes to parent and home", () => {
    expect(findDangerousCommand("rm -rf ../..")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf ../../")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf ../*")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf ../../*")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf ../../..")).toMatch(/Recursive force delete/);
  });

  it("blocks Windows-native recursive quiet deletes of drive roots", () => {
    expect(findDangerousCommand("del /s /q C:\\")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rmdir /s /q C:\\")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("del /s /f C:\\*")).toMatch(/Recursive force delete/);
  });

  it("allows specific-path deletes", () => {
    expect(findDangerousCommand("rm -rf node_modules")).toBeNull();
    expect(findDangerousCommand("rm -rf ~/projects/demo")).toBeNull();
    expect(findDangerousCommand("rm src/old.ts")).toBeNull();
    expect(findDangerousCommand("Remove-Item -Recurse -Force .\\dist\\cache")).toBeNull();
    expect(findDangerousCommand("rm --recursive --force node_modules")).toBeNull();
    expect(findDangerousCommand("rm --recursive --force ./build/cache")).toBeNull();
    expect(findDangerousCommand("rm -rf /tmp/build")).toBeNull();
    expect(findDangerousCommand("rm -rf ./build/*")).toBeNull();
    expect(findDangerousCommand("del /s /q C:\\temp\\cache")).toBeNull();
  });

  it("blocks force push but allows force-with-lease", () => {
    expect(findDangerousCommand("git push --force origin main")).toMatch(/force push/);
    expect(findDangerousCommand("git push -f")).toMatch(/force push/);
    expect(findDangerousCommand("git push --force-with-lease origin main")).toBeNull();
    expect(findDangerousCommand("git push --force-if-includes origin main")).toBeNull();
    expect(findDangerousCommand("git push origin main")).toBeNull();
  });

  it("scopes the force-with-lease exemption to the git push invocation", () => {
    expect(findDangerousCommand("echo --force-with-lease; git push --force origin main")).toMatch(
      /force push/,
    );
    expect(findDangerousCommand("git push --force origin main; echo --force-with-lease")).toMatch(
      /force push/,
    );
    expect(findDangerousCommand("git push --force-with-lease=x --force origin main")).toMatch(
      /force push/,
    );
    expect(findDangerousCommand("git push --force-with-lease origin main")).toBeNull();
  });

  it("detects git push behind global options and ignores other git verbs", () => {
    expect(findDangerousCommand("git -c push.default=current push --force origin main")).toMatch(
      /force push/,
    );
    expect(findDangerousCommand("git --no-pager push --force origin main")).toMatch(/force push/);
    expect(findDangerousCommand("git status --force")).toBeNull();
    expect(findDangerousCommand("git commit --force")).toBeNull();
  });

  it("blocks disk destroy and SQL drops", () => {
    expect(findDangerousCommand("mkfs.ext4 /dev/sda1")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("dd if=backup.img of=/dev/sda")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("format c:")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("psql -c 'DROP TABLE users'")).toMatch(/DROP TABLE/);
    expect(findDangerousCommand("mysql -e 'DROP DATABASE prod'")).toMatch(/DROP TABLE/);
    expect(findDangerousCommand("chmod -R 777 /")).toMatch(/chmod/);
  });

  it("blocks SQL drops piped from echo and printf", () => {
    // Blocked on purpose, see the comment in tool-guardian.ts.
    expect(findDangerousCommand("echo \"DROP TABLE users\" | psql -d appdb")).toBe("DROP TABLE / DATABASE / SCHEMA statement");
    // Blocked on purpose, see the comment in tool-guardian.ts.
    expect(findDangerousCommand("printf 'DROP TABLE users;' | psql -d appdb")).toBe("DROP TABLE / DATABASE / SCHEMA statement");
  });

  it("blocks SQL drops in clients, wrappers, and observed call shapes", () => {
    expect(findDangerousCommand("psql -c \"drop table users\"")).toBe("DROP TABLE / DATABASE / SCHEMA statement");
    expect(findDangerousCommand("psql -c \"DROP SCHEMA public CASCADE\"")).toBe("DROP TABLE / DATABASE / SCHEMA statement");
    expect(findDangerousCommand("mysql -e \"DROP DATABASE sample_db\"")).toBe("DROP TABLE / DATABASE / SCHEMA statement");
    expect(findDangerousCommand("$psql = \"C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe\"; & $psql -h 127.0.0.1 -p 5432 -U appuser -d postgres -w -c \"DROP DATABASE sample_db\"")).toBe("DROP TABLE / DATABASE / SCHEMA statement");
    expect(findDangerousCommand("php artisan tinker --execute 'Illuminate\\Support\\Facades\\DB::statement(\"DROP DATABASE IF EXISTS sample_audit_temp\"); echo \"dropped\".PHP_EOL;' 2>&1 | Select-Object -First 5")).toBe("DROP TABLE / DATABASE / SCHEMA statement");
    expect(findDangerousCommand("bash -c \"psql -c 'DROP TABLE users'\"")).toBe("DROP TABLE / DATABASE / SCHEMA statement");
  });

  it("allows SQL statements that are not drops", () => {
    expect(findDangerousCommand("psql -c \"SELECT * FROM users\"")).toBeNull();
    expect(findDangerousCommand("psql -c \"ALTER TABLE users ADD COLUMN note TEXT\"")).toBeNull();
  });

  it("blocks disk destroy and chmod root variants case-insensitively", () => {
    expect(findDangerousCommand("MKFS.ext4 /dev/sda1")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("DD if=backup.img of=/dev/sda")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("FDISK /dev/sda")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("chmod --recursive 777 /")).toMatch(/chmod/);
    expect(findDangerousCommand("chmod -R 777 /.")).toMatch(/chmod/);
    expect(findDangerousCommand("chmod -R 777 $HOME")).toMatch(/chmod/);
    // eslint-disable-next-line no-template-curly-in-string -- literal shell string under test
    expect(findDangerousCommand("chmod -R 777 ${HOME}")).toMatch(/chmod/);
  });

  it("allows destroy-like words outside command position", () => {
    expect(findDangerousCommand("echo fdisk")).toBeNull();
    expect(findDangerousCommand("echo MKFS.ext4")).toBeNull();
    expect(findDangerousCommand("echo chmod -R 777 /")).toBeNull();
  });

  it("allows normal commands", () => {
    expect(findDangerousCommand("bun run typecheck")).toBeNull();
    expect(findDangerousCommand("git reset --hard HEAD~1")).toBeNull();
    expect(findDangerousCommand("chmod +x scripts/build.sh")).toBeNull();
  });

  it("blocks commands wrapped in shell backticks", () => {
    expect(findDangerousCommand("`rm -rf /`")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("echo ok `rm -rf /`")).toMatch(/Recursive force delete/);
  });

  it("blocks force push combined with lease or no-lease flags", () => {
    expect(findDangerousCommand("git push --force-with-lease origin main --force")).toMatch(/force push/);
    expect(findDangerousCommand("git push --force-with-lease origin main -f")).toMatch(/force push/);
    expect(findDangerousCommand("git push --force-with-lease --no-force-with-lease origin main")).toMatch(
      /force push/,
    );
    expect(findDangerousCommand("git push --no-force-with-lease origin main")).toMatch(/force push/);
    expect(findDangerousCommand("git push --force-with-lease origin main")).toBeNull();
  });

  it("detects git push after global options", () => {
    expect(findDangerousCommand("git -c core.quotepath=false push --force")).toMatch(/force push/);
    expect(findDangerousCommand("git --no-pager push --force")).toMatch(/force push/);
  });

  it("blocks user home expansion and multi-hop relative traversal", () => {
    expect(findDangerousCommand("rm -rf ~root")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf ../foo/../..")).toMatch(/Recursive force delete/);
    expect(findDangerousCommand("rm -rf ./foo/../../..")).toMatch(/Recursive force delete/);
  });

  it("blocks quoted dd targets, sudo/env prefixes, and broader chmod masks", () => {
    expect(findDangerousCommand("dd if=backup.img of=\"/dev/sda\"")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("sudo -u root mkfs.ext4 /dev/sda1")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("sudo --user root mkfs.ext4 /dev/sda1")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("sudo --user=root mkfs.ext4 /dev/sda1")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("env FOO=bar fdisk /dev/sda")).toMatch(/Disk or filesystem/);
    expect(findDangerousCommand("chmod -R 7777 /")).toMatch(/chmod/);
    expect(findDangerousCommand("chmod -R a+w ~")).toMatch(/chmod/);
    expect(findDangerousCommand("sudo chmod -R 7777 /")).toMatch(/chmod/);
  });

  it("does not treat echoed delete commands as destructive", () => {
    expect(findDangerousCommand("echo rm -rf /")).toBeNull();
    expect(findDangerousCommand("echo rm -rf ~")).toBeNull();
  });

  it("blocks wrapper shell and bypass forms", () => {
    expect(findDangerousCommand("bash -c \"rm -rf /\"")).not.toBeNull();
    expect(findDangerousCommand("sh -c \"rm -rf /\"")).not.toBeNull();
    expect(findDangerousCommand("bash -lc \"git push --force origin main\"")).not.toBeNull();
    expect(findDangerousCommand("/bin/rm -rf /")).not.toBeNull();
    expect(findDangerousCommand("rm -r /")).not.toBeNull();
    expect(findDangerousCommand("rm -rf **")).not.toBeNull();
    expect(findDangerousCommand("del /s /q %USERPROFILE%")).not.toBeNull();
    expect(findDangerousCommand("rd /s /q C:\\")).not.toBeNull();
    expect(findDangerousCommand("ri -Recurse -Force C:\\")).not.toBeNull();
    expect(findDangerousCommand("rm -rf " + "\\\\?\\C:\\")).not.toBeNull();
  });

  it("still blocks commands it blocked before", () => {
    expect(findDangerousCommand("rm -rf /")).not.toBeNull();
    expect(findDangerousCommand("rm -rf ~")).not.toBeNull();
    expect(findDangerousCommand("rm -rf *")).not.toBeNull();
    expect(findDangerousCommand("sudo rm -rf /")).not.toBeNull();
    expect(findDangerousCommand("cd x && rm -rf /")).not.toBeNull();
    expect(findDangerousCommand("rm -rf $HOME")).not.toBeNull();
    expect(findDangerousCommand("rm -fr /")).not.toBeNull();
    expect(findDangerousCommand("rm --recursive --force /")).not.toBeNull();
    expect(findDangerousCommand("del /s /q C:\\")).not.toBeNull();
    expect(findDangerousCommand("rmdir /s /q C:\\")).not.toBeNull();
    expect(findDangerousCommand("Remove-Item -Recurse -Force C:\\")).not.toBeNull();
    expect(findDangerousCommand("rm -rf /*")).not.toBeNull();
    expect(findDangerousCommand("git push --force origin main")).not.toBeNull();
  });

  it("blocks wrapper shells in quoted and nested forms", () => {
    expect(findDangerousCommand("bash -c 'rm -rf /'")).not.toBeNull();
    expect(findDangerousCommand("zsh -c \"rm -rf ~\"")).not.toBeNull();
    expect(findDangerousCommand("bash -lc \"rm -rf /\"")).not.toBeNull();
    expect(findDangerousCommand("sh -ic 'rm -rf /'")).not.toBeNull();
    expect(findDangerousCommand("pwsh -NoProfile -Command \"Remove-Item -Recurse -Force C:\\\"")).not.toBeNull();
    expect(findDangerousCommand("cmd /c del /s /q C:\\")).not.toBeNull();
    expect(findDangerousCommand("eval \"rm -rf /\"")).not.toBeNull();
    expect(findDangerousCommand("env bash -c \"rm -rf /\"")).not.toBeNull();
    expect(findDangerousCommand("bash -c bash -c bash -c rm -rf /")).not.toBeNull();
  });

  it("does not inspect a fourth wrapper level", () => {
    // Decision: wrappers are opened at most 3 levels deep, so this chain of
    // four wrappers is not inspected and stays allowed.
    expect(findDangerousCommand("bash -c bash -c bash -c bash -c rm -rf /")).toBeNull();
  });

  it("blocks recursive deletes without a force flag on catastrophic targets", () => {
    expect(findDangerousCommand("rm -r /")).not.toBeNull();
    expect(findDangerousCommand("rm -r ~")).not.toBeNull();
    expect(findDangerousCommand("Remove-Item -Recurse C:\\")).not.toBeNull();
    expect(findDangerousCommand("rd /s C:\\")).not.toBeNull();
    expect(findDangerousCommand("/usr/bin/rm -rf ~")).not.toBeNull();
    expect(findDangerousCommand("erase /s /q C:\\")).not.toBeNull();
    expect(findDangerousCommand("del /s /q %SYSTEMROOT%")).not.toBeNull();
  });

  it("allows safe commands", () => {
    expect(findDangerousCommand("bun run test")).toBeNull();
    expect(findDangerousCommand("git status")).toBeNull();
    expect(findDangerousCommand("git push --force-with-lease origin feature")).toBeNull();
    expect(findDangerousCommand("rm -rf node_modules")).toBeNull();
    expect(findDangerousCommand("rm -rf ./dist")).toBeNull();
    expect(findDangerousCommand("rm -r ./tmp")).toBeNull();
    expect(findDangerousCommand("Remove-Item -Recurse -Force ./scratch-dir")).toBeNull();
    expect(findDangerousCommand("del /s /q .\\build")).toBeNull();
    expect(findDangerousCommand("rd /s /q .\\dist")).toBeNull();
    expect(findDangerousCommand("bash -c \"bun run lint\"")).toBeNull();
    expect(findDangerousCommand("sh -c 'echo hello'")).toBeNull();
    expect(findDangerousCommand("pwsh -Command \"Get-ChildItem\"")).toBeNull();
    expect(findDangerousCommand("/bin/ls -la")).toBeNull();
    expect(findDangerousCommand("ri ./scratch-dir")).toBeNull();
  });

  it("handles very long input quickly", () => {
    const started = performance.now();
    expect(findDangerousCommand("a".repeat(200_000))).toBeNull();
    expect(findDangerousCommand(`bash -c "${"a".repeat(200_000)}"`)).toBeNull();
    expect(findDangerousCommand(`rm -rf ${"a".repeat(200_000)}`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("Tool Guardian plugin", () => {
  it("registers both a tool execute.before hook and a shell create.before hook", async () => {
    const harness = createHarness();
    await ToolGuardianPlugin.setup(harness.context);

    expect(harness.hooks.tool["execute.before"]).toBeDefined();
    expect(harness.hooks.shell["create.before"]).toBeDefined();
  });

  it("blocks destructive shell commands through the shell hook", async () => {
    const harness = createHarness();
    await ToolGuardianPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.shell, "create.before");

    await expect(hook({ command: "rm -rf /" } as never)).rejects.toThrow(/tool-guardian/);
    await expect(hook({ command: "bun run test" } as never)).resolves.toBeUndefined();
    await expect(hook({ command: "" } as never)).resolves.toBeUndefined();
    await expect(hook({} as never)).resolves.toBeUndefined();
  });

  it("blocks destructive shell commands and allows safe commands", async () => {
    const harness = createHarness();
    await ToolGuardianPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.tool, "execute.before");

    await expect(
      hook({ tool: "shell", input: { command: "rm -rf /" } } as never),
    ).rejects.toThrow(/tool-guardian/);
    await expect(
      hook({ tool: "shell", input: { command: "git push --force origin main" } } as never),
    ).rejects.toThrow(/tool-guardian/);

    await expect(
      hook({ tool: "shell", input: { command: "ls -la" } } as never),
    ).resolves.toBeUndefined();
    await expect(
      hook({ tool: "shell", input: { command: "rm -rf node_modules" } } as never),
    ).resolves.toBeUndefined();
    await expect(
      hook({ tool: "shell", input: { command: "git push --force-with-lease origin feature" } } as never),
    ).resolves.toBeUndefined();
  });

  it("ignores other tools", async () => {
    const harness = createHarness();
    await ToolGuardianPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.tool, "execute.before");

    await expect(
      hook({ tool: "write", input: { content: "rm -rf /" } } as never),
    ).resolves.toBeUndefined();
    await expect(
      hook({ tool: "edit", input: { newString: "rm -rf /" } } as never),
    ).resolves.toBeUndefined();
    await expect(
      hook({ tool: "patch", input: { patchText: "+rm -rf /" } } as never),
    ).resolves.toBeUndefined();
  });

  it("ignores a missing or non-string command", async () => {
    const harness = createHarness();
    await ToolGuardianPlugin.setup(harness.context);
    const hook = getHook(harness.hooks.tool, "execute.before");

    await expect(hook({ tool: "shell", input: {} } as never)).resolves.toBeUndefined();
    await expect(hook({ tool: "shell", input: { command: 42 } } as never)).resolves.toBeUndefined();
  });
});

describe("V2 plugin definitions", () => {
  it("use stable unique ids", () => {
    const ids = [SecretsScannerPlugin.id, ToolGuardianPlugin.id];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      "agent-skills.secrets-scanner",
      "agent-skills.tool-guardian",
    ]);
  });
});
