// Wiring only — no logic lives here. See docs/architecture.md.

import { existsSync, mkdirSync } from "node:fs";
import { hostname as machineName } from "node:os";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { PiConfigStore } from "./agent/config.js";
import { normalizeAgentSnapshot } from "./agent/config-sync.js";
import { ConfigSync } from "./config-sync.js";
import { configSyncTask } from "./config-sync-task.js";
import { CredentialStore } from "./agent/credentials.js";
import { IndexedListing } from "./agent/listing.js";
import { PiPackageStore } from "./agent/packages.js";
import { PiAgentFactory } from "./agent/pi.js";
import { RuntimeFactory } from "./agent/runtimes.js";
import { ChannelStore } from "./channels/config.js";
import { createControl } from "./channels/control.js";
import { ConversationStore, resolveConversation } from "./channels/conversations.js";
import { registerChannelRoutes } from "./channels/routes.js";
import { SlackUser } from "./channels/slack-user.js";
import { ChannelRuntime } from "./channels/runtime.js";
import { MainChain } from "./core/chain.js";
import { Chains } from "./core/chains.js";
import { EventHub } from "./core/hub.js";
import { splitSpeaker } from "./core/identity.js";
import { saidText } from "./core/reply.js";
import { pierDb } from "./db.js";
import { deliverLedger, RestartLedger, resumeTurns, stopForExit, trackTurns, TurnsInFlight } from "./stop.js";
import { surfacePrompt } from "./agent/roles.js";
import { Router } from "./core/router.js";
import { searchMessages } from "./core/search.js";
import type { AgentSession, ConversationKey } from "./core/types.js";
import { acquireInstanceLock } from "./lock.js";
import { parseWebParams, runWeb } from "./websearch/run.js";
import { logger } from "./log.js";
import { abnormalNote, runResultText, runSource } from "./tasks/callbacks.js";
import { openItemsStatus } from "./tasks/open-items.js";
import { registerTaskRoutes } from "./tasks/routes.js";
import { TaskService } from "./tasks/service.js";
import { TaskStore } from "./tasks/store.js";
import { PIER_ARTIFACTS, PIER_HOME, PIER_SCRATCH, pierPath, resolveAgentDir } from "./paths.js";
import { MANAGED, ManagedTools, prependPath, writePierShim } from "./tools.js";
import { toolsTask } from "./tools-task.js";
import { Secrets } from "./secrets.js";
import { startUpdate, unitPath, updaterProblem } from "./service.js";
import { SettingsStore } from "./settings.js";
import { currentVersion, startAutoUpdate, UpdateCheck, type UpdateStart } from "./update.js";
import { Vault } from "./vault.js";
import { servePier } from "./socket.js";
import { AuthStore, registerAuthRoutes, requireAuth } from "./web/auth.js";
import { PasskeyStore, registerPasskeyRoutes } from "./web/passkeys.js";
import { registerConfigShareRoute, registerConfigSyncRoutes } from "./web/config-sync.js";
import { PushStore, registerPushRoutes } from "./web/push.js";
import { SessionStateStore } from "./web/session-state.js";
import { untilUnlockSettled } from "./web/instance.js";
import { createServer } from "./web/server.js";
import { registerVaultRoutes } from "./web/vault.js";
import { selected } from "./web/voice.js";
import { doubaoAsr } from "./web/voice-doubao.js";
import { qwenAsr } from "./web/voice-qwen.js";
import { trustSystemCa } from "./system-ca.js";

trustSystemCa();
const log = logger("pier");

// Before any SDK call resolves a path, so everything Pi derives from its agent
// dir lands under PIER_HOME. PIER_AGENT_DIR marks the value as ours: a second
// Pier spawned from inside the first inherits it, and an inherited value is a
// leak, not an operator override (paths.ts).
process.env.PI_CODING_AGENT_DIR = resolveAgentDir(process.env);
process.env.PIER_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;

prependPath(process.env);
writePierShim();

// Before the database and before task recovery, which would mark the running
// instance's queued and active runs interrupted; the port is discovered far too
// late, and a second Pier on another port would never notice at all.
const lock = acquireInstanceLock();
if ("heldBy" in lock) {
  log.error(`another Pier (pid ${lock.heldBy === null ? "unknown" : String(lock.heldBy)}) owns ${PIER_HOME} — refusing to start`);
  process.exit(1);
}
// Every exit path at once: the stop and a crash both end in `process.exit`,
// and the crash that skips this is what the stale-claim takeover is for.
process.on("exit", lock.release);

// A schema that cannot be migrated must stop the process before a port is open.
const db = pierDb();

// A setting that silently stops being read is a §5 violation.
for (const stale of ["settings.json", "pins.json", "unread.json"]) {
  if (existsSync(pierPath(stale))) {
    log.warn(`${pierPath(stale)} is no longer read — its value lives in pier.db now; re-enter it in the Console and delete the file`);
  }
}

// Every agent's prompt names these two as where its files go (agent/roles.ts);
// the scratch directory's parent is the workspace, so both exist.
for (const dir of [PIER_ARTIFACTS, PIER_SCRATCH]) mkdirSync(dir, { recursive: true });

const settings = new SettingsStore(db);

// Unlocked below: vt mode waits on a human approval, and nothing that needs a
// token may run before the key arrives.
const secrets = new Secrets();
const vault = new Vault(secrets, db);

let tasks: TaskService;
const conversations = new ConversationStore(db);
let resolveIm: (key: ConversationKey) => Promise<AgentSession>;
let channelStore: ChannelStore;
let readyForConfigReload = false;
const piConfig = new PiConfigStore();
// Before anything reads settings.json: a first boot gets Pier's seed file.
await piConfig.seedSettings();
const configSync = new ConfigSync({
  db, settings, config: piConfig, normalizeAgent: normalizeAgentSnapshot,
  reload: () => readyForConfigReload ? reloadInstance() : Promise.resolve(),
});
const skillsDir = fileURLToPath(new URL("../skills", import.meta.url));
const taskStore = new TaskStore(db);
const piFactory = new PiAgentFactory(
  // Getters, read per session open: a Console change reaches the next session
  // without a restart.
  (role, runtime) => surfacePrompt({ publicUrl: settings.get().publicUrl, skillsDir, scratchDir: PIER_SCRATCH, artifactsDir: PIER_ARTIFACTS }, role, runtime),
  // Documents Pier's own tools, so it loads only inside a Pier session.
  [skillsDir],
  new CredentialStore(db, secrets),
  piConfig,
  () => settings.get().modelMenu,
  () => settings.get(),
  () => settings.get().titleModel,
  // Transcripts carry the speaker header core wrote for the model, and replies
  // the chat markup core strips before anyone sees them.
  new IndexedListing(undefined, undefined, (text) => splitSpeaker(text).text, saidText),
  // `chain` is built after the factory; a session is only resumed once both are.
  (id) => roleOf(id),
);
const roleOf = (id: string) => ({ role: taskStore.roleOf(id), phase: taskStore.leadPhaseOf(id), contextFiles: chain.contextFiles(id) });
// Every surface holds the router; providers and `pier web` auth stay Pi's.
const factory = new RuntimeFactory(piFactory, { roleOf, menu: () => settings.get().modelMenu });
const hub = new EventHub();
const router = new Router(hub, (key) => {
  // Web conversation ids are session ids; an IM id is a chat, resolved through
  // the durable map so a restart does not re-route a group.
  if (key.channelId === "web" || key.channelId === "task") {
    return factory.resume(key.conversationId);
  }
  return resolveIm(key);
}, (key) => conversations.get(key), (id) => chatKeyOf(id));
const chains = new Chains(db, (id) => taskStore.openItems(id).length);
const chain = new MainChain(db, {
  factory, router, home: pierPath("home"), chains,
  ledger: (ids, since, scope) => tasks.ledger(ids, since, scope),
  launcher: (runId) => taskStore.getRun(runId)?.invokedBySessionId ?? null,
  status: (now, chainId) => openItemsStatus(tasks.openItems(chainId), now, tasks.unmatchedDone(chainId)),
  close: (chainId, query) => tasks.closeItem(chainId, query, Date.now()),
  changed: () => hub.emitWorkspace({ type: "chains-changed" }),
  defaults: () => piConfig.readDefaults(),
});
const stopEviction = router.startIdleEviction();
tasks = new TaskService(taskStore, factory, router, hub, {
  modelMenu: () => settings.get().modelMenu,
  systemActions: {
    // A schema gap pauses the subscription mid-run; the task's own switch follows it.
    "config-sync": async (signal) => {
      try { return await configSync.sync(signal); }
      finally { await configurationSync.reconcile(); }
    },
  },
  continuous: chain,
  chains,
  // `channels` is assigned below, before any run can settle.
  designLead: (run, state) => {
    if (!run.targetSessionId) return;
    void channels.designLead({
      sessionId: run.targetSessionId,
      name: run.context.definition.name,
      origin: { kind: "task-callback", taskId: run.taskId, runId: run.id, sourceSessionId: run.targetSessionId, source: runSource(run), state: run.state },
      text: state === "failed" ? run.error ?? run.state : runResultText(run),
    }, state).catch((err: unknown) => log.error(`lead ${run.targetSessionId ?? "?"}: its ${state} state did not reach the home chat`, err));
  },
  // Through the ledger: an interruption is recorded while no chat is connected.
  abnormalEnd: (run) => {
    const home = channelStore.home();
    if (!home) {
      log.info(`run ${run.id} ended ${run.state}; no home chat to tell`);
      return;
    }
    restartLedger.record({ channelId: home.platform, conversationId: home.chatId, note: abnormalNote(run) });
    // An adapter that is down logs the note as waiting (stop.ts) rather than holding it silently.
    void tellChats();
  },
});
const configurationSync = configSyncTask(tasks, configSync);

const managedTools = new ManagedTools();
const toolsUpdate = toolsTask(tasks);

// Before any route exists: two first flips could otherwise both create a task.
const reconciled = await toolsUpdate.reconcile();
if ("problem" in reconciled) log.error(`tools cannot be managed: ${reconciled.problem}`);

const packages = new PiPackageStore(piConfig, { version: currentVersion(), settings }, [skillsDir]);
// At boot, not lazily: the answer waits for the next Console open (update.ts).
packages.watchUpdates();

channelStore = new ChannelStore(db, vault, secrets);
const slackUser = new SlackUser({ store: channelStore });
const sessionState = new SessionStateStore(db);
const control = createControl({
  router, factory, conversations, store: channelStore,
  modelMenu: () => settings.get().modelMenu,
});
const channels = new ChannelRuntime(channelStore, router, chain, control, conversations, (chainId) => {
  const { text, snapshot } = openItemsStatus(tasks.openItems(chainId), Date.now());
  return { text, snapshot };
});
/** The home chat's status card follows every event that can move an open
 *  item or the chat's chain, coalesced: one turn end fires several. */
const STATUS_EVENTS = new Set(["open-items-changed", "task-run-changed", "task-group-changed", "session-state", "chains-changed"]);
let statusTimer: NodeJS.Timeout | undefined;
const refreshStatus = (): void => {
  statusTimer ??= setTimeout(() => {
    statusTimer = undefined;
    void channels.openItems();
  }, 1500);
};
hub.subscribeWorkspace((e) => {
  if (STATUS_EVENTS.has(e.type)) refreshStatus();
});
/** Where a session answers until a user speaks (docs/design/11 §Notifications):
 *  every chain's head in the home chat while its adapter runs, else on the web with Web
 *  Push; an older member gets no home key, or an adapter's start would re-key it
 *  over the head. Any other session: its conversations row. */
function chatKeyOf(sessionId: string): ConversationKey | undefined {
  // home() reads the vault; locked, no adapter can be live anyway.
  const home = secrets.state === "unlocked" ? channelStore.home() : undefined;
  if (home && channels.live(home.platform) && chain.isHead(sessionId)) {
    return { channelId: home.platform, conversationId: home.chatId };
  }
  return conversations.keyOf(sessionId);
}
resolveIm = resolveConversation(
  conversations,
  factory,
  control.launchFor,
  (key, message) => {
    logger("channels").warn(`${key.channelId}:${key.conversationId} ${message}`);
    void channels.notify(key.channelId, key.conversationId, message)
      .catch((err: unknown) => log.error(`could not tell ${key.channelId} about its re-routed session`, err));
  },
);
// Channels connect once tokens are readable; a refused unlock must not take
// down the web surface, which is where the operator repairs it. The chats a
// previous restart cut off are told as soon as channels are up (stop.ts).
const restartLedger = new RestartLedger(db);
// Before any turn can start: a turn that began unrecorded would not resume.
const turnsInFlight = new TurnsInFlight(db);
trackTurns(router, hub, turnsInFlight);
let ledgerDelivery = Promise.resolve();
/** One pass at a time: two concurrent passes would each post the same entry. */
const tellChats = (): Promise<void> =>
  (ledgerDelivery = ledgerDelivery.then(() => deliverLedger(restartLedger, (entry) =>
    channels.notify(entry.channelId, entry.conversationId, entry.note)))
    .catch((err: unknown) => log.error("restart-note delivery failed", err)));
/** Every path that brings an adapter up delivers what waited for it: boot,
 *  reload, and a Console save that enables it or moves the home chat. */
const startChannels = async (): Promise<void> => {
  await channels.reload();
  await tellChats();
  // A home moved needs its first card; one left behind meanwhile is reconciled.
  refreshStatus();
};
/** Adapters re-read their configuration and sessions are let go, so the next
 *  message re-opens them with current skills, extensions, prompts and
 *  credentials. SIGHUP and the Console's Reload are both this call. */
const reloadInstance = async (includeWatched = false): Promise<number> => {
  await startChannels();
  return router.evictIdle(0, Date.now(), { includeWatched });
};

// No sync at boot: a restart is not a reason to replace the configuration;
// the owned task's next check is.
await configurationSync.reconcile();
readyForConfigReload = true;

/** Once, with adapters up: a resumed reply needs its route, a failed resume a
 *  chat to tell. Runs first, so a run's target is still `running` when the
 *  turns are read, and each session's saved queue has one owner: the run's
 *  resume where there is one, the turn's otherwise. */
let resumed = false;
const resumeOnce = async (): Promise<void> => {
  if (resumed) return;
  resumed = true;
  const now = Date.now();
  const rows = turnsInFlight.list();
  // A run's turn has no row of its own to date the outage by; the newest turn
  // row is the stop's write, and a run left running alongside none shares its era.
  const downMs = Math.max(0, ...rows.map((row) => now - row.at));
  tasks.resumeAfterRestart({ at: now, downMs, queuedFor: (id) => rows.find((row) => row.sessionId === id)?.queued ?? [] });
  await resumeTurns({
    turns: turnsInFlight, ledger: restartLedger, router,
    resumedByRun: (id) => {
      const run = taskStore.findActiveRunForTarget(id);
      return run?.state === "running" && run.context.definition.action.type === "agent";
    },
  });
  await tellChats();
};
// The scheduler's tick starts after the boot pass, so nothing it launches is
// in flight when the last process's runs are resumed; a refused unlock starts
// it at once, and the Console's later unlock runs the pass then.
const unlocked = (): Promise<void> => startChannels().then(resumeOnce)
  .catch((err: unknown) => log.error("resuming what the restart cut failed", err))
  .finally(() => tasks.start());
void secrets.unlock().then(unlocked, (err) => {
  log.error("secrets locked — channels not started; unlock from Console → Settings → Security, or repair master.key", err);
  tasks.start();
});

// Replacing Pier is systemd's job: the oneshot unit snapshots the database,
// installs, then stops and starts the service. Without that unit the Console
// says so instead of offering a button that cannot work.
const updates = new UpdateCheck();
// At boot, not lazily: it puts the answer in the journal of a Pier nobody has
// a browser open on.
void updates.refresh();
// The updater's first act is `systemctl stop`: the stop is the handover.
const handOverToUpdater = (): Promise<UpdateStart> =>
  Promise.resolve(startUpdate({ say: (message: string) => log.info(message) }));
const updater = process.platform === "linux" && existsSync(unitPath())
  ? { apply: handOverToUpdater, problem: () => updaterProblem() }
  : null;
if (updater) {
  const problem = updaterProblem();
  // At boot, when the operator is looking; the alternative is a restart that
  // fails months from now.
  if (problem) log.warn(`the updater cannot run: ${problem}`);
  startAutoUpdate(updates, {
    enabled: () => settings.get().autoUpdate,
    idle: () => router.busy().length === 0 && tasks.activeRunCount() === 0,
    apply: async () => {
      // A version manager can remove the recorded Node months into an uptime.
      const now = updaterProblem();
      if (now) {
        log.error(`auto-update skipped: ${now}`);
        return "not-installed";
      }
      return handOverToUpdater();
    },
  });
}

const app = new Hono();
// Hono's default handler writes nothing to the log.
app.onError((err, c) => {
  log.error(`${c.req.method} ${c.req.path} failed`, err);
  return c.json({ error: String(err) }, 500);
});
// Before every route: Hono runs middleware in registration order, so a surface
// added later is covered without knowing this exists.
const auth = new AuthStore(db);
const passkeys = new PasskeyStore(db);
// First: the listener opens while vt may still be reading the KEK, and routes
// on every surface read the vault.
app.use("*", untilUnlockSettled(secrets));
registerConfigShareRoute(app, configSync);
app.use("*", requireAuth(auth));
registerAuthRoutes(app, auth, () => passkeys.any());
registerPasskeyRoutes(app, { store: passkeys, auth, publicUrl: () => settings.get().publicUrl });
registerConfigSyncRoutes(app, {
  sync: configSync,
  status: () => ({ ...configurationSync.status(), publicUrl: settings.get().publicUrl }),
  reconcile: configurationSync.reconcile,
  run: configurationSync.run,
});
registerTaskRoutes(app, tasks);
registerChannelRoutes(app, channelStore, { reload: startChannels }, conversations, () => piConfig.readDefaults(), () => slackUser.view());
registerVaultRoutes(app, { vault, doctor: () => secrets.doctor() });
const machine = machineName().split(".")[0] ?? "";
registerPushRoutes(app, {
  store: new PushStore(db, secrets),
  hub,
  unread: (id) => sessionState.unread(id),
  channelOf: (id) => router.conversationOf(id)?.channelId,
  browserOf: (id) => sessionState.browserOf(id),
  summary: (id) => factory.find(id),
  chainName: (id) => {
    const chainId = chain.chainOf(id)?.chainId;
    return chainId === undefined ? undefined : chains.get(chainId)?.name;
  },
  host: machine,
  publicUrl: () => settings.get().publicUrl,
});
const recognizers = {
  doubao: doubaoAsr(() => vault.get("DOUBAO_ASR_API_KEY")),
  qwen: qwenAsr(() => vault.get("DASHSCOPE_API_KEY")),
};
const voice = selected(() => {
  const backend = settings.get().voice;
  return backend === "off" ? undefined : recognizers[backend];
});
app.route("/", createServer({
  factory,
  router,
  hub,
  sessions: sessionState,
  config: piConfig,
  packages,
  providers: piFactory,
  settings,
  catalogModels: async () => (await piFactory.webContext()).modelRegistry.getAll(),
  host: machine,
  subscribed: () => configSync.status().enabled,
  // Assembled here: the catalog reads tools.ts's install record, which web/ may not import.
  catalog: () => Promise.resolve({ entries: managedTools.status(settings.get().tools), toolsTaskId: toolsUpdate.id() }),
  names: MANAGED.map((tool) => tool.name),
  onToolsChanged: toolsUpdate.changed,
  secrets,
  passkeys,
  updates,
  updater,
  onUnlocked: () => void unlocked(),
  reload: () => reloadInstance(true),
  backgroundRuns: (id) => tasks.backgroundRuns(id),
  activeBackgroundRunCounts: () => tasks.activeBackgroundRunCounts(),
  parkedMessages: (id) => tasks.parkedMessages(id),
  taskSessions: () => tasks.taskSessions(),
  leads: () => taskStore.leads(),
  openItems: () => tasks.openItems(),
  itemHistory: (problem, chainId) => taskStore.itemHistory(chainId, problem),
  closeItem: (chainId, problem) => tasks.closeItem(chainId, problem, Date.now(), true),
  stopItem: (chainId, problem) => tasks.stopItem(chainId, problem),
  itemRuns: (chainId, problem) => tasks.itemRuns(chainId, problem),
  invokedBy: (id) => taskStore.creatorOf(id)?.invokedBySessionId ?? undefined,
  itemSent: (item, sessionId) => {
    taskStore.markOpenItems([], Date.now(), sessionId, chain.chainOf(sessionId)?.chainId ?? chains.first().id, { topic: item });
  },
  // The live key is the last surface spoken from; a task's alias says nothing.
  channelOf: (id) => {
    const live = router.conversationOf(id);
    return live && live.channelId !== "task" ? live.channelId : chatKeyOf(id)?.channelId;
  },
  continuous: chain,
  voice,
}));

const port = Number(process.env.PORT ?? 3141);
const hostname = process.env.HOST ?? "127.0.0.1";

servePier({
  vault,
  // The deep link an agent's "no secret named X" error carries; loopback when
  // no public URL is set, since nothing in the process can discover one.
  fileUrl: (name) => `${settings.get().publicUrl || `http://127.0.0.1:${String(port)}`}/app/#/settings/vault?name=${name}`,
  task: (params, callerSessionId) => tasks.handle(params, callerSessionId),
  // Progress and cost go to the log: the CLI's answer is the text alone.
  web: async (params, callerSessionId) => {
    const parsed = parseWebParams(params);
    const note = (text: string): void => log.info(`web ${callerSessionId}: ${text}`);
    const result = await runWeb(parsed, await piFactory.webContext(router.modelOf(callerSessionId)), note);
    note(`done ${JSON.stringify(result.details)}`);
    return result;
  },
  search: searchMessages(factory, { chains, members: (id) => chain.members(id).map((m) => m.sessionId) }),
  chain: async (params) => {
    const { id, name } = chains.operation(params);
    hub.emitWorkspace({ type: "chains-changed" });
    return { id, name };
  },
  slack: (params, callerSessionId) => slackUser.handle(params, callerSessionId),
  // Live in the router, or on disk: the same two places a callback target is looked for.
  knows: async (id) => router.stateOf(id) !== undefined || (await factory.find(id)) !== undefined,
  login: () => `${settings.get().publicUrl || `http://127.0.0.1:${String(port)}`}/login/${auth.mintLink()}`,
});

// Every command a turn runs inherits this env: `NODE_ENV=production` makes an
// agent's `npm install` skip devDependencies, and PORT/HOST would aim its dev
// server at Pier's socket.
for (const leak of ["NODE_ENV", "PORT", "HOST"]) delete process.env[leak];
const server = serve({ fetch: app.fetch, port, hostname }, () => {
  log.info(`workbench on http://${hostname}:${port}`);
  log.info(`pid ${process.pid}, node ${process.version}, home ${PIER_HOME}`);
  // The one path that cannot be guessed from PIER_HOME.
  if (process.env.PI_CODING_AGENT_DIR !== pierPath("pi")) {
    log.info(`agent dir ${process.env.PI_CODING_AGENT_DIR} (PI_CODING_AGENT_DIR)`);
  }
});

process.on("uncaughtException", (err) => {
  log.error("uncaught exception, exiting", err);
  process.exit(1); // Node's own default outcome, with the area named
});
// Node's default is to crash; a stray rejection in one adapter's background
// work must not take every session and scheduled task down with it.
process.on("unhandledRejection", (reason) => {
  log.error("unhandled rejection", reason);
});
let shuttingDown = false;
const shutdown = (signal: string): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  // A socket an adapter cannot close must not turn `systemctl restart` into a
  // 90-second wait for SIGKILL.
  setTimeout(() => process.exit(0), 3000).unref();
  stopEviction();
  void stopForExit({
    closeInbound: () => {
      server.close();
      return channels.stop();
    },
    router, turns: turnsInFlight, ledger: restartLedger, tasks,
  }, signal)
    // Runtime children are Pier's: none outlives the process that spoke to it.
    .then(() => factory.dispose())
    .catch((err: unknown) => log.error("stopping did not finish cleanly", err))
    .finally(() => {
      // Every workbench tab holds an SSE stream open, which `close()` alone
      // would wait out. (`in`: the served type is a union with HTTP/2.)
      if ("closeAllConnections" in server) server.closeAllConnections();
      process.exit(0);
    });
};
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    log.info(`${signal} received, stopping`);
    shutdown(signal);
  });
}
// Only under systemd: a foreground `pier serve` keeps SIGHUP's default, dying
// with its terminal instead of surviving as an orphan that holds the port.
if (process.env.INVOCATION_ID) {
  process.on("SIGHUP", () => {
    log.info("SIGHUP received, reloading channels and recycling idle sessions");
    void reloadInstance()
      .then((n) => log.info(`recycled ${String(n)} idle session(s)`))
      .catch((err: unknown) => log.error("reload failed", err));
  });
}
