import { describe, expect, it } from "vitest";
import { assembleSystemPrompt, expandSkillCommand, pierSkillFilter, type SkillEntry } from "./prompt.js";

const skill: SkillEntry = { name: "deploy", description: "Ships it.", path: "/skills/deploy/SKILL.md" };

describe("pierSkillFilter", () => {
  it("switches off only Pier's own skills, and pier-tasks for a worker", () => {
    const on = pierSkillFilter(undefined, ["pier-web"], ["/pier/skills"]);
    expect(on({ name: "pier-web", filePath: "/pier/skills/pier-web/SKILL.md" })).toBe(false);
    expect(on({ name: "pier-web", filePath: "/home/u/skills/pier-web/SKILL.md" })).toBe(true);
    expect(on({ name: "pier-tasks", filePath: "/pier/skills/pier-tasks/SKILL.md" })).toBe(true);
    const worker = pierSkillFilter("worker", [], ["/pier/skills"]);
    expect(worker({ name: "pier-tasks", filePath: "/pier/skills/pier-tasks/SKILL.md" })).toBe(false);
  });
});

describe("expandSkillCommand", () => {
  const read = (): string => "---\nname: deploy\ndescription: Ships it.\n---\n\nRun it.\n";

  it("expands as Pi does, the arguments after the block", () => {
    expect(expandSkillCommand("/skill:deploy", [skill], read).text)
      .toBe('<skill name="deploy" location="/skills/deploy/SKILL.md">\nReferences are relative to /skills/deploy.\n\nRun it.\n</skill>');
    expect(expandSkillCommand("/skill:deploy  to prod ", [skill], read).text).toMatch(/<\/skill>\n\nto prod$/);
  });

  it("passes other text and an unknown skill through", () => {
    expect(expandSkillCommand("deploy please", [skill], read)).toEqual({ text: "deploy please" });
    expect(expandSkillCommand("/skill:nope x", [skill], read)).toEqual({ text: "/skill:nope x" });
  });

  it("passes the text through when the file cannot be read, and says why", () => {
    const fail = (): string => { throw new Error("EACCES"); };
    expect(expandSkillCommand("/skill:deploy", [skill], fail)).toEqual({ text: "/skill:deploy", error: "skill deploy could not be read: EACCES" });
  });
});

describe("assembleSystemPrompt", () => {
  const sources = { surface: "", append: [], contextFiles: [], skills: [skill, { ...skill, name: "quiet", hidden: true as const }] };

  it("names the runtime's own edit tool and lists only skills the model may pick", () => {
    const claude = assembleSystemPrompt("claude", { cwd: "/w" }, sources);
    expect(claude.text).toContain("- Change files with `Edit`");
    expect(claude.text).not.toContain("`edits`");
    expect(claude.text).toContain("<name>deploy</name>");
    expect(claude.text).not.toContain("quiet");
    expect(claude.text.endsWith("<cwd>\n/w\n</cwd>")).toBe(true);
    expect(claude.blocks.map((b) => b.label)).toEqual(["Pier baseline", "Skills", "Working directory"]);
  });

  it("carries a worker's contract and an APPEND_SYSTEM.md after it", () => {
    const worker = assembleSystemPrompt("codex", { cwd: "/w", role: "worker" }, { ...sources, append: ["appended"], skills: [] });
    expect(worker.blocks.map((b) => b.label)).toEqual(["Pier baseline", "Role · worker", "APPEND_SYSTEM.md", "Working directory"]);
    expect(worker.text).toMatch(/# You are a worker[\s\S]*<addendum>\nappended\n<\/addendum>\n\n<cwd>/);
  });
});
