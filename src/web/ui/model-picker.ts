// Grouped model list, provider by provider, plus the launch-config field that
// wraps it. A standalone component because model choice shows up outside chat
// too (IM chat defaults, scheduled tasks).

import { Check, ChevronRight } from "lucide";
import { icon } from "./icons.js";
import { modelKey, THINKING_LEVELS, type ModelRef, type ThinkingLevel } from "../../core/types.js";
import { thinkingLabel } from "../../core/reply.js";
import { mustGetJson } from "./api.js";
import { h } from "./dom.js";
import { btn, CONTROL_TRIGGER, field } from "./form.js";
import { closeMenu, openPanel } from "./menu.js";
import { report } from "./report.js";

interface ModelPickerProps {
  models: ModelRef[];
  current?: ModelRef | null;
  thinkingLevel: ThinkingLevel;
  thinkingLevels: ThinkingLevel[];
  /** A pin passes its reasoning level — a plain catalog row has none to pass;
   *  the caller must apply the model first, because supported levels depend on
   *  the model. */
  onPick: (model: ModelRef, thinking?: ThinkingLevel) => void;
  onThinkingPick: (level: ThinkingLevel) => void;
}

// Radio names only need to distinguish picker instances within this page.
let reasoningGroup = 0;

/** A pinned model with its reasoning level. */
type Entry = ModelRef & { thinking: ThinkingLevel };

// Settings → Models: the operator's instance-wide shortlist.
// The last known menu renders instantly; the fetch reconciles it.
let pinnedMenu: Entry[] | null = null;

async function loadPinned(): Promise<Entry[]> {
  const { modelMenu } = await mustGetJson<{ modelMenu: (Entry & { runtime?: string })[] }>(
    "/api/settings",
    "Could not read the pinned model menu",
  );
  // C5: a row on another runtime is for task runs; picked here it would quietly run on Pi.
  return modelMenu.filter((e) => !e.runtime);
}

/** One action selects a model and, for a pin, its optional reasoning level. */
function modelRow(opts: {
  label: string;
  hint?: string;
  checked: boolean;
  onSelect: () => void;
}): HTMLElement {
  const pick = h(
    "button",
    "flex w-full min-w-0 cursor-pointer items-center gap-2 px-3 py-1.5 text-left hover:bg-neutral-100",
    icon(Check, `h-3 w-3 text-indigo-600 ${opts.checked ? "" : "invisible"}`),
    h("span", "truncate", opts.label),
  );
  if (opts.hint) pick.append(h("span", "ml-auto flex-none text-[12px] text-neutral-400", opts.hint));
  pick.onclick = () => opts.onSelect();
  return pick;
}

export function modelPicker({
  models,
  current,
  thinkingLevel,
  thinkingLevels,
  onPick,
  onThinkingPick,
}: ModelPickerProps): HTMLElement {
  let level = thinkingLevel;
  const wrap = h("div", "flex w-full min-w-0 flex-col sm:min-w-72");
  const controls = h("div", "flex flex-col gap-2 border-b border-neutral-200 px-2 py-2");
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "Search models";
  search.setAttribute("aria-label", "Search models");
  search.className =
    "w-full rounded-md border border-neutral-300 px-2 py-1.5 text-[13px] focus:border-indigo-400 focus:outline-none";
  controls.append(search);

  if (thinkingLevels.length) {
    const reasoning = document.createElement("details");
    const selected = h("span", "ml-auto font-medium text-indigo-700", thinkingLabel(level));
    const summary = h("summary", "flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-xl px-3 text-sm text-neutral-700 hover:bg-neutral-100 [&::-webkit-details-marker]:hidden",
      h("span", "font-medium", "Reasoning effort"), selected, icon(ChevronRight, "chev h-3 w-3 text-neutral-400"));
    const choices = h("fieldset", "grid grid-cols-2 gap-1 rounded-xl bg-neutral-50 p-1");
    choices.append(h("legend", "sr-only", "Reasoning effort"));
    const name = `reasoning-${++reasoningGroup}`;
    for (const l of thinkingLevels) {
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = name;
      radio.value = l;
      radio.checked = l === level;
      radio.className = "peer sr-only";
      radio.onchange = () => {
        if (!radio.checked) return;
        level = l;
        selected.textContent = thinkingLabel(level);
        // A pin can name a reasoning level, so its selected mark changes too.
        renderModels(search.value);
        onThinkingPick(level);
      };
      choices.append(h("label", "relative cursor-pointer",
        radio, h("span", "flex min-h-11 items-center rounded-lg border border-transparent px-3 text-sm text-neutral-700 hover:bg-neutral-100 peer-checked:border-indigo-200 peer-checked:bg-indigo-50 peer-checked:font-semibold peer-checked:text-indigo-700 peer-focus-visible:outline-2 peer-focus-visible:outline-indigo-500", thinkingLabel(l))));
    }
    reasoning.append(summary, choices);
    controls.append(reasoning);
  }

  const listWrap = h("div", "max-h-72 overflow-y-auto py-1");
  /** Only pins naming a model available to this session can be selected. */
  const known = new Map(models.map((m) => [modelKey(m), m]));

  const renderPinned = (normalized: string): void => {
    const rows = (pinnedMenu ?? [])
      .map((e) => ({ e, model: known.get(modelKey(e)) }))
      .filter(
        (r): r is { e: Entry; model: ModelRef } =>
          !!r.model && (!normalized || modelKey(r.model).toLowerCase().includes(normalized)),
      );
    if (!rows.length) return;
    listWrap.append(
      h("div", "px-3 pb-0.5 pt-1 text-[11px] font-semibold uppercase tracking-wide text-neutral-400", "Pinned"),
      ...rows.map(({ e, model }) =>
        modelRow({
          label: model.id,
          hint: thinkingLabel(e.thinking),
          checked: !!current && modelKey(current) === modelKey(model) && level === e.thinking,
          onSelect: () => onPick(model, e.thinking),
        })
      ),
      h("div", "my-1 border-t border-neutral-100"),
    );
  };

  const renderModels = (query: string): void => {
    listWrap.replaceChildren();
    const normalized = query.trim().toLowerCase();
    renderPinned(normalized);
    const groups = new Map<string, ModelRef[]>();
    for (const m of models) {
      if (normalized && !modelKey(m).toLowerCase().includes(normalized)) continue;
      const list = groups.get(m.provider);
      if (list) list.push(m);
      else groups.set(m.provider, [m]);
    }
    if (!groups.size) {
      listWrap.append(
        h(
          "div",
          "px-3 py-2 text-[13px] text-neutral-400",
          models.length ? "No matching models." : "No models available.",
        ),
      );
      return;
    }
    for (const [provider, list] of groups) {
      const holdsCurrent = list.some((m) => !!current && modelKey(current) === modelKey(m));
      const group = document.createElement("details");
      group.open = holdsCurrent || normalized.length > 0;
      const summary = h(
        "summary",
        "flex cursor-pointer select-none items-center gap-1.5 px-3 py-1 text-[11px] font-semibold uppercase tracking-wide text-neutral-400 hover:bg-neutral-100",
        icon(ChevronRight, "chev h-3 w-3"),
        h("span", "truncate", provider),
        h("span", "ml-auto flex-none normal-case text-neutral-300", String(list.length)),
      );
      group.append(
        summary,
        ...list.map((m) =>
          modelRow({
            label: m.id,
            checked: !!current && modelKey(current) === modelKey(m),
            onSelect: () => onPick(m),
          }),
        ),
      );
      listWrap.append(group);
    }
  };

  search.oninput = () => renderModels(search.value);
  renderModels("");
  // Rendered from the last known menu, refreshed on every open so an edit in
  // Settings → Models shows up without a page reload. Re-render only on a real
  // change: it would otherwise collapse a group the user just expanded.
  void loadPinned()
    .then((menu) => {
      const changed = JSON.stringify(menu) !== JSON.stringify(pinnedMenu);
      pinnedMenu = menu;
      if (changed) renderModels(search.value);
    })
    .catch((err: unknown) => report("model menu unavailable", err));
  wrap.append(controls, listWrap);
  queueMicrotask(() => search.focus());
  return wrap;
}

export interface LaunchChoice {
  model: ModelRef | null;
  thinking: ThinkingLevel | null;
}

const describe = ({ model, thinking }: LaunchChoice): string =>
  model
    ? `${model.id}${thinking ? ` · ${thinkingLabel(thinking)}` : ""}`
    : thinking
    ? `Pi default · ${thinkingLabel(thinking)}`
    : "Pi default";

/** "Pi default" means passing neither, so a new session starts on whatever
 *  the project and Pi would have chosen. With `inherited`, an unset field
 *  follows that choice instead, and the trigger names what it resolves to. */
export function launchField(
  label: string,
  choice: LaunchChoice,
  models: ModelRef[],
  onChange: (next: LaunchChoice) => void,
  inherited?: LaunchChoice,
): HTMLElement {
  const follows = !choice.model && !choice.thinking;
  const summary = !inherited
    ? describe(choice)
    : follows
    ? `Default (${describe(inherited)})`
    : describe({ model: choice.model ?? inherited.model, thinking: choice.thinking ?? inherited.thinking });
  const open = btn(
    summary,
    `${CONTROL_TRIGGER} flex items-center gap-1.5 ${choice.model ? "text-neutral-700" : "text-neutral-400"}`,
  );
  open.title = choice.model
    ? modelKey(choice.model)
    : inherited ? "Follows the default at every launch" : "Whatever the project and Pi pick";
  open.onclick = () => {
    const panel = modelPicker({
      models,
      current: choice.model,
      // Unset reads as Medium in the selector; it is only written once the
      // user actually picks one, so "Pi default" survives choosing a model.
      thinkingLevel: choice.thinking ?? inherited?.thinking ?? "medium",
      // No session to ask for a model's supported subset — this configures a
      // launch, not a live turn — and Pi clamps a level a model cannot do.
      thinkingLevels: [...THINKING_LEVELS],
      // A pinned combo carries its own reasoning level; apply both at once.
      onPick: (model, thinking) => {
        closeMenu();
        onChange({ model, thinking: thinking ?? choice.thinking });
      },
      onThinkingPick: (thinking) => {
        choice = { ...choice, thinking };
        onChange(choice);
      },
    });
    const clear = btn(inherited ? "Default" : "Pi default", "w-full cursor-pointer px-3 py-1.5 text-left text-[13px] text-neutral-500 hover:bg-neutral-100");
    clear.onclick = () => {
      closeMenu();
      onChange({ model: null, thinking: null });
    };
    const wrap = h("div", "flex flex-col");
    wrap.append(panel, h("div", "border-t border-neutral-200"), clear);
    openPanel(open, wrap);
  };
  return field(label, open);
}
