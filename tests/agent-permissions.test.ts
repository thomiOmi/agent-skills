import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "bun:test";

interface PermissionEntry {
  action?: unknown;
  resource?: unknown;
  effect?: unknown;
}

interface AgentFrontmatter {
  name?: unknown;
  mode?: unknown;
  permissions?: unknown;
  permission?: unknown;
  bash?: unknown;
  task?: unknown;
  tools?: unknown;
  temperature?: unknown;
  request?: {
    body?: {
      temperature?: unknown;
    };
  };
}

interface ParsedAgent {
  fileName: string;
  frontmatter: AgentFrontmatter;
  permissions: PermissionEntry[];
}

const agentsDirectory = join(import.meta.dir, "..", "agents");
const agentFiles = readdirSync(agentsDirectory)
  .filter(fileName => fileName.endsWith(".md"))
  .sort();

function parseAgent(fileName: string): ParsedAgent {
  const content = readFileSync(join(agentsDirectory, fileName), "utf-8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  if (!match) {
    throw new Error(`Missing frontmatter: ${fileName}`);
  }

  const frontmatter = Bun.YAML.parse(match[1] ?? "") as AgentFrontmatter;
  const permissions = Array.isArray(frontmatter.permissions)
    ? frontmatter.permissions as PermissionEntry[]
    : [];

  return { fileName, frontmatter, permissions };
}

const agents = agentFiles.map(parseAgent);

describe("Agent permissions", () => {
  it("declares a V2 permissions array for every agent", () => {
    expect(agents.length).toBeGreaterThan(0);

    for (const agent of agents) {
      expect(Array.isArray(agent.frontmatter.permissions)).toBe(true);
      expect(agent.permissions.length).toBeGreaterThan(0);
    }
  });

  it("does not use legacy permission keys", () => {
    for (const agent of agents) {
      expect(agent.frontmatter.permission).toBeUndefined();
      expect(agent.frontmatter.bash).toBeUndefined();
      expect(agent.frontmatter.task).toBeUndefined();
      expect(agent.frontmatter.tools).toBeUndefined();
      expect(agent.frontmatter.temperature).toBeUndefined();
    }
  });

  it("uses valid permission entries", () => {
    for (const agent of agents) {
      for (const permission of agent.permissions) {
        expect(typeof permission.action).toBe("string");
        expect(typeof permission.resource).toBe("string");
        expect(["allow", "ask", "deny"]).toContain(permission.effect as string);
      }
    }
  });

  it("grants read access to every agent", () => {
    for (const agent of agents) {
      const readAllowed = agent.permissions.some(
        permission => permission.action === "read"
          && permission.resource === "*"
          && permission.effect === "allow",
      );
      expect(readAllowed).toBe(true);
    }
  });

  it("keeps agent names and modes consistent", () => {
    for (const agent of agents) {
      expect(agent.frontmatter.name).toBe(basename(agent.fileName, ".md"));
      expect(agent.frontmatter.mode).toBe("subagent");
    }
  });

  it("does not let custom agents launch nested subagents", () => {
    for (const agent of agents) {
      const subagentIndexes = agent.permissions.flatMap(
        (permission, index) => permission.action === "subagent" ? [index] : [],
      );
      expect(subagentIndexes.length).toBe(1);

      const lastIndex = subagentIndexes.at(-1) ?? -1;
      const lastSubagent = agent.permissions[lastIndex];
      expect(lastSubagent?.resource).toBe("*");
      expect(lastSubagent?.effect).toBe("deny");
      expect(agent.permissions.slice(lastIndex + 1).some(permission => permission.action === "subagent")).toBe(false);
      expect(lastIndex).toBe(agent.permissions.length - 1);
    }
  });

  it("tightens shell and edit permissions for planning and analysis agents", () => {
    const expected: Array<[string, string, string]> = [
      ["database-engineer.md", "shell", "ask"],
      ["software-architect.md", "shell", "ask"],
      ["data-analyst.md", "edit", "ask"],
      ["refactor-planner.md", "edit", "ask"],
    ];

    for (const [fileName, action, effect] of expected) {
      const agent = agents.find(candidate => candidate.fileName === fileName);
      const permission = agent?.permissions.find(candidate => candidate.action === action);
      expect(permission?.resource).toBe("*");
      expect(permission?.effect).toBe(effect);
    }
  });

  it("does not configure inert request-body sampling", () => {
    for (const agent of agents) {
      expect(agent.frontmatter.request?.body?.temperature).toBeUndefined();
    }
  });

  it("does not hardcode language-specific test commands in permissions", () => {
    for (const agent of agents) {
      for (const permission of agent.permissions) {
        const resource = String(permission.resource);
        expect(resource).not.toContain("bun test");
        expect(resource).not.toContain("npm test");
      }
    }
  });
});
