// Settings → Models: the operator's pinned menu, matched by `pier task
// --model` and listed first in every picker, the model every new session
// starts on, and the title model Pier itself calls.

import { ChevronDown, ChevronUp, Plus, type IconNode } from "lucide";
import { icon } from "./icons.js";
import { MODEL_TIERS, modelKey as key, THINKING_LEVELS, type AgentRuntime, type ModelRef, type ModelTier, type ThinkingLevel } from "../../core/types.js";
import type { AgentDefaults } from "../../agent/types.js";
import { thinkingLabel } from "../../core/reply.js";
import { failure, getJson, sendJson } from "./api.js";
import { h } from "./dom.js";
import { btn, button, card, CONTROL_TRIGGER, empty, field, select, setStatus } from "./form.js";
import { closeMenu, openPanel } from "./menu.js";
import { launchField, modelPicker, type LaunchChoice } from "./model-picker.js";
import { MANAGED_NOTE, subscribed } from "./config-sync.js";

interface MenuEntry extends ModelRef {
  thinking: ThinkingLevel;
  tier?: ModelTier;
  /** Kept as stored: this pane sets no runtime, and a row's runtime is part of its identity. */
  runtime?: AgentRuntime;
}

/** What a pin is set to when the operator pins one without saying — the same
 *  level every other surface falls back to. */
const DEFAULT_THINKING: ThinkingLevel = "medium";

const asChoice = (d: AgentDefaults): LaunchChoice => ({ model: d.defaultModel, thinking: d.defaultThinkingLevel });

/** What no title model means, on the trigger and on the row that clears it. */
const TITLE_OFF = "Off — the first message is the title";

export function createModelMenuPane(): { el: HTMLElement; load(): void } {
  let entries: MenuEntry[] = [];
  let catalog: ModelRef[] = [];
  let dirty = false;
  let titleModel: ModelRef | undefined;
  let defaults: LaunchChoice = { model: null, thinking: null };
  /** The menu and the defaults are the subscription source's while it is on:
   *  both cards are shown as stored and take no edit. */
  let managed = false;
  // A move redraws the list, so the arrow that was pressed has to be handed
  // its focus back or a keyboard walk up the list ends after one step. Held by
  // the entry, not its key: one model may be pinned on several rows.
  let focusAfter: { at: MenuEntry; step: -1 | 1 } | null = null;

  const status = h("span", "text-[12px]", "");
  const titleStatus = h("span", "text-[12px]", "");
  const titleBox = h("div", "flex items-center gap-3");
  const defaultStatus = h("span", "text-[12px]", "");
  const defaultBox = h("div", "flex flex-col gap-1.5");
  const save = button("Save menu", true);
  const listBox = h("div", "flex min-w-0 flex-col gap-2");
  const adder = h("div", "flex items-center gap-2");
  // A disabled fieldset disables every control in it, rows the redraw adds
  // included, so no control needs to know; `contents` keeps the card's gap.
  const menuFields = h("fieldset", "contents") as HTMLFieldSetElement;
  const defaultFields = h("fieldset", "contents") as HTMLFieldSetElement;
  const managedNotes = [0, 1].map(() => h("p", "text-[12px] leading-snug text-amber-700", MANAGED_NOTE));
  // w-full alongside max-w: a flex child's min-width would otherwise let an
  // overflowing row widen the card past its column (which is how this page
  // first shipped broken).
  const el = h("div", "mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-6");

  function markDirty(): void {
    dirty = true;
    setStatus(status, "idle", "unsaved changes");
  }

  /** Order is what the menu says beyond each line: pickers list it as stored
   *  and `pier task --model ?` prints it in that order, so first pin reads as
   *  first choice. Arrows, not drag: they work on a thumb and on a keyboard. */
  function moveButton(entry: MenuEntry, step: -1 | 1, glyph: IconNode, label: string): HTMLButtonElement {
    const at = entries.indexOf(entry);
    const to = at + step;
    const el = btn("", "icon-btn max-md:h-11 max-md:w-11 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent");
    el.append(icon(glyph));
    el.title = label;
    el.setAttribute("aria-label", `${label}: ${key(entry)}`);
    el.disabled = to < 0 || to >= entries.length;
    el.onclick = () => {
      entries.splice(to, 0, ...entries.splice(at, 1));
      focusAfter = { at: entry, step };
      markDirty();
      render();
    };
    return el;
  }

  function entryRow(entry: MenuEntry): HTMLElement {
    // Advice, not a lock — the agent may still raise or drop it per task.
    const thinking = select(
      THINKING_LEVELS.map((l): [string, string] => [`thinking: ${thinkingLabel(l)}`, l]),
      entry.thinking,
    );
    // The row is a flex line: fixed widths for the selects, the name takes
    // the rest. CONTROL's w-full would blow the line apart, so it goes.
    thinking.classList.replace("w-full", "w-44");
    thinking.classList.add("flex-none");
    thinking.onchange = () => {
      entry.thinking = thinking.value as ThinkingLevel;
      markDirty();
    };
    // `pier task --model <tier>` resolves to the first row on the tier.
    const tier = select(
      [["tier: none", ""], ...MODEL_TIERS.map((t): [string, string] => [`tier: ${t}`, t])],
      entry.tier ?? "",
    );
    tier.classList.replace("w-full", "w-36");
    tier.classList.add("flex-none");
    tier.onchange = () => {
      if (tier.value) entry.tier = tier.value as ModelTier;
      else delete entry.tier;
      markDirty();
    };
    const remove = button("Remove");
    remove.classList.add("flex-none");
    remove.onclick = () => {
      entries = entries.filter((e) => e !== entry);
      markDirty();
      render();
    };
    const name = h("span", "min-w-0 flex-1 truncate font-mono text-[12px] text-neutral-700", key(entry));
    name.title = key(entry);
    const up = moveButton(entry, -1, ChevronUp, "Move up");
    const down = moveButton(entry, 1, ChevronDown, "Move down");
    if (focusAfter?.at === entry) {
      // At an end that arrow is disabled; the focus goes to the way back.
      const [moved, back] = focusAfter.step === -1 ? [up, down] : [down, up];
      focusAfter = null;
      queueMicrotask(() => (moved.disabled ? back : moved).focus());
    }
    return h(
      "div",
      "flex min-w-0 items-center gap-2 rounded-lg border border-neutral-200 bg-white px-3 py-2 shadow-2xs max-md:flex-wrap",
      h("span", "flex flex-none items-center", up, down),
      name,
      thinking,
      tier,
      remove,
    );
  }

  /** Picking is the pinning, level and all: a pin has a reasoning level from
   *  the moment it exists. A pinned model stays pickable — the same model at
   *  another level is another pin (opus high on one tier, opus low on another). */
  function renderAdder(): void {
    const add = button("Pin model");
    add.prepend(icon(Plus));
    add.classList.add("inline-flex", "items-center", "gap-1.5", "flex-none", "whitespace-nowrap");
    add.disabled = catalog.length === 0;
    add.onclick = () => {
      let thinking = DEFAULT_THINKING;
      openPanel(add, modelPicker({
        models: catalog,
        current: null,
        thinkingLevel: thinking,
        thinkingLevels: [...THINKING_LEVELS],
        onThinkingPick: (level) => {
          thinking = level;
        },
        // A pinned row's own level is ignored: pinning it again means another level.
        onPick: (model) => {
          closeMenu();
          const level = thinking;
          const twin = entries.findIndex((e) => key(e) === key(model) && e.thinking === level && !e.runtime);
          if (twin >= 0) {
            setStatus(status, "failed", `${key(model)} is already pinned at ${thinkingLabel(level)} (row ${String(twin + 1)})`);
            return;
          }
          entries.push({ provider: model.provider, id: model.id, thinking: level });
          markDirty();
          render();
        },
      }));
    };
    adder.replaceChildren(add);
  }

  /** The chat composer's picker, written on pick — no save button: a model
   *  chosen here has no second field to fill in and nothing to be dirty
   *  against. No reasoning level either; a title is one short request. */
  function renderTitleModel(): void {
    // The stored model stays listed when the catalog no longer has it: the row
    // must say what is set, and the failing call says the rest.
    const stored = titleModel;
    const options = stored && !catalog.some((m) => key(m) === key(stored)) ? [stored, ...catalog] : catalog;
    const open = btn(
      stored ? stored.id : TITLE_OFF,
      `${CONTROL_TRIGGER} flex min-w-0 flex-1 items-center ${stored ? "text-neutral-700" : "text-neutral-400"}`,
    );
    if (stored) open.title = key(stored);

    const save = (picked: ModelRef | null): void => {
      closeMenu();
      void (async () => {
        setStatus(titleStatus, "saving", "saving…");
        const res = await sendJson("/api/settings", { titleModel: picked && { provider: picked.provider, id: picked.id } }, "PUT");
        if (!res.ok) {
          setStatus(titleStatus, "failed", await failure(res, "Could not save"));
          return renderTitleModel(); // back to what is stored
        }
        titleModel = ((await res.json()) as { titleModel?: ModelRef }).titleModel;
        setStatus(titleStatus, "saved", titleModel ? "Saved — names the next new session after its first reply." : "Off.");
        renderTitleModel();
      })();
    };

    open.onclick = () => {
      const panel = modelPicker({
        models: options,
        current: stored,
        // No levels, so the picker draws no reasoning selector and neither of
        // these two is ever read: a title is one short request.
        thinkingLevel: "medium",
        thinkingLevels: [],
        onThinkingPick: () => {},
        onPick: save,
      });
      const off = btn(TITLE_OFF, "w-full cursor-pointer px-3 py-1.5 text-left text-[13px] text-neutral-500 hover:bg-neutral-100");
      off.onclick = () => save(null);
      const wrap = h("div", "flex flex-col");
      wrap.append(panel, h("div", "border-t border-neutral-200"), off);
      openPanel(open, wrap);
    };
    titleBox.replaceChildren(open, titleStatus);
  }

  /** The launch picker, written on change like the title model: what is shown
   *  is always what settings.json holds, redrawn from the server's answer. */
  function renderDefaults(): void {
    defaultBox.replaceChildren(
      launchField("Default model", defaults, catalog, (next) => void saveDefaults(next)),
      defaultStatus,
    );
  }

  async function saveDefaults(next: LaunchChoice): Promise<void> {
    setStatus(defaultStatus, "saving", "saving…");
    const res = await sendJson(
      "/api/config/defaults",
      { defaultModel: next.model, defaultThinkingLevel: next.thinking },
      "PUT",
    );
    if (!res.ok) {
      setStatus(defaultStatus, "failed", await failure(res, "Could not save"));
      return renderDefaults(); // back to what is stored
    }
    defaults = asChoice((await res.json()) as AgentDefaults);
    setStatus(
      defaultStatus,
      "saved",
      defaults.model || defaults.thinking ? "Saved — the next new session starts on it." : "Pi default.",
    );
    renderDefaults();
  }

  function render(): void {
    listBox.replaceChildren(
      ...(entries.length
        ? entries.map(entryRow)
        : [empty("Nothing pinned — every picker shows the curated catalog as is.")]),
    );
    renderAdder();
    renderDefaults();
    renderTitleModel();
    menuFields.disabled = managed;
    defaultFields.disabled = managed;
    for (const note of managedNotes) note.hidden = !managed;
  }

  async function saveMenu(): Promise<void> {
    setStatus(status, "saving", "saving…");
    const menu = entries.map(({ provider, id, thinking, tier, runtime }) => ({ provider, id, thinking, ...(tier ? { tier } : {}), ...(runtime ? { runtime } : {}) }));
    const res = await sendJson("/api/settings", { modelMenu: menu }, "PUT");
    if (!res.ok) return setStatus(status, "failed", await failure(res, "Could not save"));
    entries = ((await res.json()) as { modelMenu: MenuEntry[] }).modelMenu;
    dirty = false;
    setStatus(status, "saved", "Saved — agents see it on their next models call.");
    render();
  }
  save.onclick = () => void saveMenu();

  function load(): void {
    if (dirty) return; // an unsaved edit survives tab hops; reload happens on save
    void (async () => {
      const [settings, models, stored, sourced] = await Promise.all([
        getJson<{ modelMenu: MenuEntry[]; titleModel?: ModelRef }>("/api/settings", "Could not load the menu"),
        getJson<ModelRef[]>("/api/models", "Could not load the model catalog"),
        getJson<AgentDefaults>("/api/config/defaults", "Could not read the default model"),
        subscribed(),
      ]);
      if (!settings.ok) return setStatus(status, "failed", settings.error);
      managed = sourced;
      entries = settings.value.modelMenu;
      titleModel = settings.value.titleModel;
      catalog = models.ok ? models.value : [];
      if (stored.ok) {
        defaults = asChoice(stored.value);
        defaultStatus.textContent = "";
      } else setStatus(defaultStatus, "failed", stored.error);
      status.textContent = "";
      render();
    })();
  }

  menuFields.append(
    managedNotes[0]!,
    field("Pinned models", listBox, {
      hint: "The tier is what a dispatcher names — `--model balanced` is the first balanced row, and the "
        + "balanced rows below it are tried in turn when it is not in the catalog. The arrows set that order, "
        + "the order pickers and `pier task --model ?` list.",
    }),
    field("Add", adder, {
      hint: "The list is the live catalog — only models that exist right now can be pinned. "
        + "A model may be pinned again at another reasoning level, each row with its own tier.",
    }),
    h("div", "flex items-center gap-3", save, status),
  );
  defaultFields.append(managedNotes[1]!, defaultBox);
  el.append(
    card(
      "Model menu",
      "Which few models this deployment favors, each with a usual reasoning level and a tier. " +
        "Pinned entries lead every model picker, and agents delegating work name a tier instead of guessing ids.",
      menuFields,
    ),
    card(
      "New sessions",
      "The model and reasoning effort a session starts on when nothing names one — a channel, chat or task with " +
        "its own launch choice overrides it. Pi default leaves the pick to Pi. Stored in settings.json; applies to sessions opened from now on. " +
        "The main conversation uses it for a bot's first head only; each later head keeps the previous one's choice.",
      defaultFields,
    ),
    card(
      "Session titles",
      "A session is titled by its first message unless a model names it: one short request after the first " +
        "reply, on the model picked here — a small, cheap one is plenty. A failed request is reported in the session and the first message stays the title.",
      field("Title model", titleBox),
    ),
  );

  return { el, load };
}
