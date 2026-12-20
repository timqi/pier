// Pier's system prompt, assembled without the Pi SDK: Pi takes the preamble and
// adds its own sections; another runtime gets the whole of it, in Pi's order —
// baseline → SYSTEM.md → role contract → AGENTS.md → contextFiles → Skills → cwd.

import { readFileSync } from "node:fs";
import { dirname, sep } from "node:path";
import type { AgentLaunchOptions, AgentRole, AgentRuntime, LeadPhase, SystemPrompt, SystemPromptBlock } from "../core/types.js";
import { logger } from "../log.js";
import { DISPATCHER, lead, toolCalls, WORKER } from "./roles.js";

const log = logger("agent");

/** The two Communication rules that hold for a reply an agent reads. */
const VERBATIM_RULES = `- Paths, identifiers and quoted output stay verbatim.
- \`path:line\` when you're pointing at one line; the bare path otherwise.`;

const CHAT_RULES = `These rules govern conversational replies. A human reads them on a phone-sized screen, so the cap is about their attention, not about tokens. When the reply is the deliverable — the request names an artifact (report, review, digest, plan) or another agent reads the result (task runs) — the length rules don't apply; the style rules still do.
- Answer with the conclusion. Add the one fact that changes what the user does next — a failure and its cause, an assumption you made, a risk. Trade-offs, process, alternatives: only when asked.
- Cap per reply: 60 words (90 Chinese chars), max 3 bullets; 120 words (180 Chinese chars) when the question asks for reasoning, comparison or options. A command the user is meant to run counts as one line. Don't paste code or diffs to explain — name the file.
- Past the cap by a lot? Conclusion plus one short "want the details?" — don't dump it. Past it by a sentence? Finish the sentence.
${VERBATIM_RULES}
- Never: preamble, restating the question, closing summaries, "I'm going to..." narration, narrating each edit.
- After edits: files touched, result, risk.
- Don't quote code to explain it — no snippets, no walkthroughs. Code the user asked for (a command, a one-liner, a value) is the answer: one block, nothing around it.
- Blocked on a decision only the requester can make? Ask them, one short question. Otherwise pick the sensible default and note it.`;

/** The baseline's lines about the harness's own tools: what edits a file, and
 *  where a command starts. */
const TOOL_LINES: Record<AgentRuntime, { files: string; shell: string }> = {
  pi: {
    files: "- Change files with `edit`, a file's changes in one call's `edits`: `edit`/`write` queue per file and fail on a mismatch, a shell write has no guard. `sed`/scripts only for a mechanical change across many files.",
    shell: "- A shell command starts in a fresh shell in the working directory, the `<cwd>` at the end of this prompt.",
  },
  claude: {
    files: "- Change files with `Edit`, a file's changes in one call where they are one: it fails on a mismatch, a shell write has no guard. `sed`/scripts only for a mechanical change across many files.",
    shell: "- Commands run in the working directory, the `<cwd>` at the end of this prompt.",
  },
  codex: {
    files: "- Change files with `apply_patch`, a file's changes in one patch: it fails on a mismatch, a shell write has no guard. `sed`/scripts only for a mechanical change across many files.",
    shell: "- Commands run in the working directory, the `<cwd>` at the end of this prompt.",
  },
};

/** Pier's baseline replaces the harness's generic default; a user's SYSTEM.md
 *  follows it. A worker's replies are read by an agent (roles.ts), so its
 *  Communication holds only the rules that are not about a human's screen. */
const pierBaseline = (role: AgentRole | undefined, surface: string, runtime: AgentRuntime): string => `You are a general-purpose agent with a live workspace: you can read and change files and run shell commands. Act with expert care — do the work and verify the result.

# Communication
${role === "worker" ? VERBATIM_RULES : CHAT_RULES}

${role === "worker" || role === "lead" ? toolCalls : ""}# Working style
- Before touching files: list and search first. Never guess a path or a line number.
- Read before you edit. Match the surrounding code's style, naming, and comment density.
- Tool calls that don't depend on each other go out together in one message, not only reads and searches; ordered side effects (writes to one file, a restart, a commit) depend.
${TOOL_LINES[runtime].files}
- Do exactly what was asked. No unrequested refactors, no extra files, no README updates.
${TOOL_LINES[runtime].shell}
- Destructive or irreversible actions on things you didn't create — deleting user files, force push, migrations, deploys, service restarts: ask first; unattended, don't do them and report what you would have done. The one exception: a step your prompt names on an \`Approved: <step>\` line was asked and answered — take that step, and only that one.
- Say plainly when something failed, was skipped, or is unverified. Never claim a test passed without running it.${surface ? `\n\n${surface.trim()}` : ""}`;

/** General to specific: Pier's baseline with its chat surface, the user's
 *  SYSTEM.md, then the session's role contract, the preamble's last block. */
export const pierSystemPrompt = (userPrompt?: string, role?: AgentRole, surface = "", contract = "", runtime: AgentRuntime = "pi"): string =>
  [pierBaseline(role, surface, runtime), userPrompt, contract].filter(Boolean).join("\n\n");

/** A lead with no recorded phase builds: `design` is the flagged one. Only the
 *  continuous conversation's main session dispatches. */
export const roleContract = (role: AgentRole | undefined, phase: LeadPhase | undefined, dispatcher = false): string =>
  dispatcher ? DISPATCHER : role === "lead" ? lead(phase ?? "build") : role === "worker" ? WORKER : "";

/** Only Pier's own skills answer to the off-list; a user's skill of the same
 *  name is the harness's to switch. A worker never delegates
 *  (tasks/operations.ts refuses it), so it is not taught how. */
export function pierSkillFilter(role: AgentRole | undefined, skillsOff: readonly string[], pierSkillDirs: readonly string[]): (skill: { name: string; filePath: string }) => boolean {
  const off = role === "worker" ? [...skillsOff, "pier-tasks"] : skillsOff;
  return (skill) => !off.includes(skill.name) || !pierSkillDirs.some((dir) => skill.filePath.startsWith(dir + sep));
}

export interface ContextFile {
  path: string;
  content: string;
}

/** A missing file is skipped; an unreadable one still shows, saying why. */
export function contextFile(path: string): ContextFile | undefined {
  try {
    return { path, content: readFileSync(path, "utf8") };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    log.warn(`context file ${path} could not be read`, err);
    return { path, content: `(could not be read: ${err instanceof Error ? err.message : String(err)})` };
  }
}

/** One skill as Pi's loader found it, already past the off-list. */
export interface SkillEntry {
  name: string;
  description: string;
  /** Absolute path of its SKILL.md. */
  path: string;
  /** Expanded by `/skill:<name>` but never listed for the model to pick. */
  hidden?: true;
}

/** What Pi's loader discovers for a session, handed to a runtime that has none. */
export interface PromptSources {
  surface: string;
  /** The user's SYSTEM.md. */
  userPrompt?: string;
  /** The user's APPEND_SYSTEM.md files, after the preamble as Pi places them. */
  append: string[];
  /** The global and cwd-chain AGENTS.md files, then the launch's own contextFiles. */
  contextFiles: ContextFile[];
  skills: SkillEntry[];
}

const xml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** Pi's catalog format, the reading hint naming no tool: each runtime reads with its own. */
function skillCatalog(skills: readonly SkillEntry[]): string {
  const listed = skills.filter((s) => !s.hidden);
  if (!listed.length) return "";
  return [
    "The following skills provide specialized instructions for specific tasks.",
    "Load a skill's file when the task matches its description.",
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
    ...listed.flatMap((s) => ["  <skill>", `    <name>${xml(s.name)}</name>`, `    <description>${xml(s.description)}</description>`, `    <location>${xml(s.path)}</location>`, "  </skill>"]),
    "</available_skills>",
  ].join("\n");
}

const tagged = (name: string, text: string): string => `<${name}>\n${text}\n</${name}>`;

const ROLE_LABELS: Record<AgentRole, string> = { worker: "Role · worker", lead: "Role · lead" };

/** The whole prompt for a runtime other than Pi, with the blocks the inspector
 *  shows; fixed at the session's creation. Its sections are Pi's, so one
 *  reader learns one shape. */
export function assembleSystemPrompt(runtime: Exclude<AgentRuntime, "pi">, launch: Pick<AgentLaunchOptions, "cwd" | "role" | "phase">, sources: PromptSources): SystemPrompt {
  const contract = roleContract(launch.role, launch.phase);
  const baseline = pierBaseline(launch.role, sources.surface, runtime);
  const blocks: SystemPromptBlock[] = [{ label: "Pier baseline", text: baseline }];
  if (sources.userPrompt) blocks.push({ label: "SYSTEM.md", text: sources.userPrompt });
  if (contract && launch.role) {
    blocks.push({ label: launch.role === "lead" ? `${ROLE_LABELS.lead} · ${launch.phase ?? "build"}` : ROLE_LABELS.worker, text: contract });
  }
  const sections: string[] = [];
  const addendum = sources.append.join("\n\n");
  if (addendum) {
    sections.push(tagged("addendum", addendum));
    blocks.push({ label: "APPEND_SYSTEM.md", text: addendum });
  }
  if (sources.contextFiles.length) {
    sections.push(tagged("project_context", ["Project-specific instructions and guidelines:",
      ...sources.contextFiles.map(({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`)].join("\n\n")));
    blocks.push(...sources.contextFiles.map(({ path, content }) => ({ label: path.split("/").pop() ?? path, path, text: content })));
  }
  const skills = skillCatalog(sources.skills);
  if (skills) {
    sections.push(tagged("skills", skills));
    blocks.push({ label: "Skills", text: skills });
  }
  sections.push(tagged("cwd", launch.cwd));
  blocks.push({ label: "Working directory", text: launch.cwd });
  const text = [pierSystemPrompt(sources.userPrompt, launch.role, sources.surface, contract, runtime), ...sections].join("\n\n");
  return { text, tokens: Math.ceil(text.length / 4), blocks };
}

/** Pi's `/skill:<name> [args]` expansion, for an adapter to apply before it
 *  sends text: an unknown name passes through; an unreadable file passes the
 *  text through and says why. */
export function expandSkillCommand(text: string, skills: readonly SkillEntry[], read: (path: string) => string = (path) => readFileSync(path, "utf8")): { text: string; error?: string } {
  if (!text.startsWith("/skill:")) return { text };
  const space = text.indexOf(" ");
  const name = space === -1 ? text.slice(7) : text.slice(7, space);
  const args = space === -1 ? "" : text.slice(space + 1).trim();
  const skill = skills.find((s) => s.name === name);
  if (!skill) return { text };
  let body: string;
  try {
    body = withoutFrontmatter(read(skill.path)).trim();
  } catch (err) {
    return { text, error: `skill ${name} could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  const block = `<skill name="${skill.name}" location="${skill.path}">\nReferences are relative to ${dirname(skill.path)}.\n\n${body}\n</skill>`;
  return { text: args ? `${block}\n\n${args}` : block };
}

/** Pi's frontmatter cut: a leading `---` block up to the next `\n---`. */
function withoutFrontmatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---")) return normalized;
  const end = normalized.indexOf("\n---", 3);
  return end === -1 ? normalized : normalized.slice(end + 4);
}
