// Routes about the Pier instance itself: settings, updates, secrets control,
// the browser's error reports. Nothing here touches a session.

import type { Hono, MiddlewareHandler } from "hono";
import { runtimeRefusal, type CatalogEntry, type RegistryModel } from "../agent/types.js";
import { logger } from "../log.js";
import type { SecretsMode } from "../secrets.js";
import {
  ACCENTS,
  isVoiceBackend,
  normalizeAccent,
  parseModelMenu,
  normalizeModelRef,
  normalizePublicUrl,
  type SettingsStore,
  VOICE_BACKENDS,
} from "../settings.js";
import { managedRefusal } from "./config-sync.js";
import { boundHost, type PasskeyStore } from "./passkeys.js";
import type { ToolsSyncNote } from "./types.js";
import type { UpdateCheck } from "../update.js";

/** Injected so web/ never learns what systemd is, and the install never runs
 *  as a child of the request that asked for it. */
export interface UpdateApplier {
  apply(): Promise<"started" | "not-installed" | "failed">;
  /** A stale updater is otherwise invisible until the update that needed it (§5). */
  problem(): string | null;
}

/** Never exposes key material: state, mode and the locked reason are all a
 *  browser may see. */
export interface SecretsControl {
  readonly state: "locked" | "unlocked";
  readonly mode: SecretsMode | undefined;
  readonly lockedReason: string;
  unlock(): Promise<void>;
  rotateKek(mode?: SecretsMode): Promise<void>;
  /** vt's own read-only report, no values. */
  doctor(): Promise<string>;
}

/** Ahead of every route: a request that lands while the boot's unlock is in
 *  flight waits for it instead of failing on a store about to be readable. A
 *  refused unlock lets it through, to the Console that repairs it. */
export const untilUnlockSettled = (secrets: { settled(): Promise<void> }): MiddlewareHandler =>
  async (_c, next) => {
    await secrets.settled();
    await next();
  };


const withName = (current: readonly string[], { name, on }: { name: string; on: boolean }): string[] =>
  on ? [...new Set([...current, name])] : current.filter((each) => each !== name);

/** A browser bug can fire in a loop, and the journal is shared. */
const CLIENT_LOG_PER_MINUTE = 60;

export function registerInstanceRoutes(
  app: Hono,
  deps: {
    settings: SettingsStore;
    updates: UpdateCheck;
    /** `null` when no service manager owns this process. */
    updater?: UpdateApplier | null;
    secrets: SecretsControl;
    /** Handed over as data by main.ts: the catalog reads what tools.ts
     *  installed, and web/ may not import it. */
    catalog?: () => Promise<{ entries: CatalogEntry[]; toolsTaskId: string | null }>;
    /** Code, not state: the tools a switch may turn on. */
    names?: readonly string[];
    /** What became of the install belongs on the switch, not only in the
     *  journal (§5). Reads the stored set itself. */
    onToolsChanged?: () => Promise<ToolsSyncNote | null>;
    /** A callback because web/ must not import channels/. */
    onUnlocked?: () => void;
    /** The public URL rides in the prompt a session opens with; idle ones are recycled. */
    onSettingsChanged?: () => void;
    /** Main and every bot without its own colour take theirs from the instance's accent. */
    onAccentChanged?: () => void;
    /** A passkey is bound to the public URL's host: moving it would lock the operator out. */
    passkeys?: PasskeyStore;
    /** The configuration subscription is on: the model menu is the source's. */
    subscribed?: () => boolean;
    /** Pi's catalog, for the wire API a menu row's runtime needs. */
    catalogModels?: () => Promise<readonly Pick<RegistryModel, "provider" | "id" | "api">[]>;
  },
): void {
  const {
    settings,
    passkeys,
    subscribed = () => false,
    catalogModels = () => Promise.resolve([]),
    updates,
    updater = null,
    secrets,
    catalog,
    names = [],
    onUnlocked,
    onSettingsChanged,
    onAccentChanged,
    onToolsChanged,
  } = deps;
  const updateLog = logger("update");
  // A workbench that threw after the response left is otherwise invisible here.
  const clientLog = logger("client");
  let reports: number[] = [];
  app.post("/api/client-log", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      message?: unknown;
      stack?: unknown;
      view?: unknown;
    } | null;
    if (typeof body?.message !== "string" || !body.message.trim()) {
      return c.json({ error: "message required" }, 400);
    }
    const now = Date.now();
    reports = reports.filter((at) => now - at < 60_000);
    if (reports.length >= CLIENT_LOG_PER_MINUTE) return c.body(null, 429);
    reports.push(now);
    const cap = (value: unknown, max: number): string =>
      typeof value === "string" ? value.slice(0, max) : "";
    const where = cap(body.view, 120);
    const stack = cap(body.stack, 2000);
    // ua included: "only on iOS" is the answer half these questions have.
    clientLog.warn(
      `${cap(body.message, 500)} [${where || "/"}] ${cap(c.req.header("user-agent"), 160)}` +
        (stack ? `\n${stack}` : ""),
    );
    return c.body(null, 204);
  });

  // The catalog rides along so the switches cannot disagree with the setting
  // they are drawn from. One shape for read and write.
  const instanceSettings = async () => {
    const shown = await catalog?.();
    return {
      ...settings.get(),
      /** The presets the swatches are drawn from: one table, the server's. */
      accents: ACCENTS,
      catalog: shown?.entries ?? [],
      /** The install and every daily update is one task's history. */
      toolsTaskId: shown?.toolsTaskId ?? null,
    };
  };

  app.get("/api/settings", async (c) => c.json(await instanceSettings()));

  // The workbench's reconnect probe: answers at once, never waiting on the registry.
  app.get("/api/version", (c) => c.json({ current: updates.current }));

  // `statusNow` so a browser opened seconds after a restart is told the truth.
  app.get("/api/update", async (c) =>
    c.json({
      ...(await updates.statusNow()),
      canApply: updater !== null,
      autoUpdate: settings.get().autoUpdate,
      // Whether or not an update is pending: the next restart is too late.
      problem: updater?.problem() ?? null,
    }));

  // Handed to the service manager's oneshot unit: an npm child of this
  // process would be killed by the very restart it is performing.
  app.post("/api/update", async (c) => {
    if (!updater) {
      return c.json({ error: "no service manager owns this Pier — update it with: pier update" }, 409);
    }
    const { current, latest, available } = await updates.statusNow();
    if (!available) {
      return c.json({ error: latest === null ? "the registry could not be reached" : `${current} is the latest` }, 409);
    }
    const problem = updater.problem();
    if (problem !== null) {
      updateLog.error(`update to ${latest} refused: ${problem}`);
      return c.json({ error: problem }, 409);
    }
    const started = await updater.apply().catch((err: unknown): "failed" => {
      updateLog.error("update handover failed", err);
      return "failed";
    });
    if (started !== "started") {
      updateLog.error(`update to ${latest} refused by the updater: ${started}`);
      return c.json({
        error: started === "not-installed"
          ? "the systemd unit is not installed — run: pier service install"
          : "the updater could not be started; see the journal",
      }, 500);
    }
    updateLog.info(`updating to ${latest} on the Console's request — Pier stops and starts again`);
    return c.json({ started: true, latest });
  });

  // Partial: each surface sends only what it edits. A switch sends a delta,
  // not a list: two quick clicks each carrying a list would drop one.
  app.put("/api/settings", async (c) => {
    const body = await c.req.json().catch(() => null) as
      | {
        publicUrl?: unknown;
        modelMenu?: unknown;
        titleModel?: unknown;
        autoUpdate?: unknown;
        tool?: unknown;
        accent?: unknown;
        voice?: unknown;
      }
      | null;
    const fields = body
      ? [body.publicUrl, body.modelMenu, body.titleModel, body.autoUpdate, body.tool, body.accent, body.voice]
      : [];
    if (!fields.some((v) => v !== undefined)) {
      return c.json({
        error: "publicUrl, modelMenu, titleModel, autoUpdate, tool, accent or voice required",
      }, 400);
    }
    // One transaction: a request stores every field it carries, or none.
    const writes: (() => void)[] = [];
    const refuse = (error: string) => c.json({ error }, 400);
    if (body?.publicUrl !== undefined) {
      if (typeof body.publicUrl !== "string") return refuse("publicUrl must be a string");
      const publicUrl = normalizePublicUrl(body.publicUrl);
      if (publicUrl === null) return refuse("not a URL: expected http(s)://host, no query or fragment");
      const bound = passkeys ? boundHost(passkeys, settings.get().publicUrl) : null;
      if (bound && (!publicUrl.startsWith("https://") || new URL(publicUrl).hostname !== bound)) {
        return refuse(`passkeys are bound to ${bound}; remove them first`);
      }
      writes.push(() => settings.setPublicUrl(publicUrl));
    }
    if (body?.accent !== undefined) {
      if (typeof body.accent !== "string") return refuse("accent must be a string");
      const accent = normalizeAccent(body.accent);
      if (accent === null) return refuse(`accent must be one of ${Object.keys(ACCENTS).join(", ")}, or empty`);
      writes.push(() => settings.setAccent(accent));
    }
    if (body?.voice !== undefined) {
      const { voice } = body;
      if (!isVoiceBackend(voice)) return refuse(`voice must be one of ${VOICE_BACKENDS.join(", ")}`);
      writes.push(() => settings.setVoice(voice));
    }
    if (body?.modelMenu !== undefined) {
      if (subscribed()) return managedRefusal(c);
      const menu = parseModelMenu(body.modelMenu);
      if (typeof menu === "string") return refuse(menu);
      const onRuntime = menu.filter((row) => row.runtime);
      const models = onRuntime.length ? await catalogModels() : [];
      for (const row of onRuntime) {
        const why = runtimeRefusal(row, models);
        if (why) return refuse(`modelMenu row ${String(menu.indexOf(row) + 1)}: ${why}`);
      }
      writes.push(() => settings.setModelMenu(menu));
    }
    if (body?.titleModel !== undefined) {
      // null is the off switch; anything else has to be a model.
      const ref = body.titleModel === null ? null : normalizeModelRef(body.titleModel);
      if (ref === null && body.titleModel !== null) return refuse("titleModel must be {provider, id} or null");
      writes.push(() => settings.setTitleModel(ref));
    }
    if (body?.autoUpdate !== undefined) {
      const { autoUpdate } = body;
      if (typeof autoUpdate !== "boolean") return refuse("autoUpdate must be a boolean");
      writes.push(() => settings.setAutoUpdate(autoUpdate));
    }
    /** Applied to the set as it is now, not the list the browser had. */
    const delta = (raw: unknown): { name: string; on: boolean } | string => {
      const given = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : null;
      const name = typeof given?.name === "string" ? given.name.trim() : "";
      if (!name || name.length > 64 || typeof given?.on !== "boolean") return "expected {name, on}";
      return { name, on: given.on };
    };
    let toolsChanged = false;
    if (body?.tool !== undefined) {
      const one = delta(body.tool);
      if (typeof one === "string") return refuse(`tool: ${one}`);
      // Switching off is never refused: a stored name may be one this Pier no longer has.
      if (one.on && !names.includes(one.name)) return refuse(`tool: this Pier manages no tool called ${one.name}`);
      toolsChanged = true;
      // A flip also forgets the names no switch shows (an older Pier's custom
      // tools): nothing else in the Console could turn them off.
      writes.push(() => settings.setTools(withName(settings.get().tools.filter((name) => names.includes(name)), one)));
    }

    settings.transact(() => {
      for (const write of writes) write();
    });
    // Stored first: the switch shows what was written even when the install
    // cannot start, and then says why.
    const note = toolsChanged ? await onToolsChanged?.() : null;
    // Read when a session opens; the model menu is read per picker call.
    if (body?.publicUrl !== undefined) onSettingsChanged?.();
    if (body?.accent !== undefined) onAccentChanged?.();
    return c.json({ ...(await instanceSettings()), ...(note ? { toolsSync: note } : {}) });
  });

  // Layer-1 key status and control; unlock is how a locked instance recovers
  // without a restart.
  const secretsStatus = () => ({
    state: secrets.state,
    mode: secrets.mode ?? null,
    ...(secrets.state === "locked" ? { reason: secrets.lockedReason } : {}),
  });

  app.get("/api/secrets", (c) => c.json(secretsStatus()));

  app.post("/api/secrets/unlock", async (c) => {
    try {
      await secrets.unlock();
    } catch (err) {
      return c.json({ error: String(err) }, 500);
    }
    onUnlocked?.();
    return c.json(secretsStatus());
  });

  // Safe while locked; without it "locked" is one error string and no way to repair.
  app.get("/api/secrets/doctor", async (c) => {
    try {
      return c.json({ report: await secrets.doctor() });
    } catch (err) {
      return c.json({ error: String(err) }, 500);
    }
  });

  app.post("/api/secrets/rotate", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { mode?: unknown };
    if (body.mode !== undefined && body.mode !== "vt" && body.mode !== "file") {
      return c.json({ error: "mode must be vt or file" }, 400);
    }
    try {
      await secrets.rotateKek(body.mode);
    } catch (err) {
      return c.json({ error: String(err) }, 500);
    }
    return c.json(secretsStatus());
  });
}
