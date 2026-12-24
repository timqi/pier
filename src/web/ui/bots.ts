// Settings → Bots: every chain, active and archived, with what a person changes
// about one — its name, face, charter and whether it is archived.

import { allChains, archive, botFace, nameField, onChainsRendered, openAppearance, renameChain, unarchive } from "./chains.js";
import { openCharter } from "./charter.js";
import { agoLabel, h, prose } from "./dom.js";
import { button, card, empty } from "./form.js";
import type { ChainInfo } from "../types.js";

interface BotRow {
  el: HTMLElement;
  paint(c: ChainInfo): void;
}

/** Built once per bot and repainted in place: an open Appearance panel stays
 *  anchored to its button, and a name being typed is not redrawn under the caret. */
function botRow(first: ChainInfo): BotRow {
  let bot = first;
  const face = h("span", "flex flex-none");
  const name = h("span", "text-[13px] font-medium text-neutral-800 [overflow-wrap:anywhere]");
  const since = h("span", "text-[12px] text-neutral-500");
  const label = h("div", "flex min-w-0 flex-col", name, since);
  const main = h("div", "ml-1 min-w-0 flex-1", label);
  const said = h("p", "basis-full text-[12px] text-red-600 empty:hidden");
  said.setAttribute("role", "alert");

  // A link, so the hash router opens the conversation as any bookmark of it does.
  const open = h("a", "btn inline-flex items-center text-[13px]", "Open") as HTMLAnchorElement;
  open.href = `#/chain/${encodeURIComponent(bot.id)}`;
  const rename = button("Rename");
  const appearance = button("Appearance");
  const charter = button("Charter");
  const shelve = button("");

  const closeField = (): void => {
    said.textContent = "";
    main.replaceChildren(label);
    rename.focus();
  };
  rename.onclick = () => {
    said.textContent = "";
    const field = nameField(bot.name, `Rename ${bot.name}`, (value) => void renameChain(bot.id, value).then((why) => {
      if (why === null) closeField();
      else said.textContent = why;
    }), () => {}, closeField);
    main.replaceChildren(field);
    field.querySelector("input")?.focus();
  };
  appearance.onclick = () => openAppearance(bot, appearance);
  charter.onclick = () => openCharter(bot);
  shelve.onclick = () => {
    said.textContent = "";
    shelve.disabled = true;
    const refused = (why: string): void => { said.textContent = why; };
    void (bot.archivedAt === undefined ? archive(bot, refused) : unarchive(bot.id).then((why) => { if (why) refused(why); }))
      .finally(() => {
        shelve.disabled = false;
        if (document.activeElement === document.body) shelve.focus(); // disabling it dropped the focus
      });
  };

  return {
    el: h("li", "bot-row flex flex-wrap items-center gap-x-2 gap-y-2 rounded-lg border border-neutral-200 px-3 py-2",
      face, main, open, h("div", "flex items-center gap-2 max-sm:grid max-sm:w-full max-sm:grid-cols-2", rename, appearance, charter, shelve), said),
    paint(c) {
      bot = c;
      face.replaceChildren(botFace(c));
      name.textContent = c.name;
      since.textContent = c.archivedAt === undefined ? `created ${agoLabel(c.createdAt)}` : `archived ${agoLabel(c.archivedAt)}`;
      shelve.textContent = c.archivedAt === undefined ? "Archive" : "Unarchive";
      for (const [el, verb] of [[open, "Open"], [rename, "Rename"], [appearance, "Appearance of"], [charter, "Charter of"], [shelve, shelve.textContent]] as const)
        el.setAttribute("aria-label", `${verb} ${c.name}`);
    },
  };
}

export function createBotsPane(): { el: HTMLElement; show(): void } {
  const active = h("ul", "flex flex-col gap-2");
  const archived = h("ul", "flex flex-col gap-2");
  const rows = new Map<string, BotRow>();

  function fill(list: HTMLElement, chains: ChainInfo[], none: string): void {
    const els = chains.map((c) => {
      const row = rows.get(c.id) ?? botRow(c);
      rows.set(c.id, row);
      row.paint(c);
      return row.el;
    });
    // Left alone while the same rows stand: taken out and put back, a row loses its focus.
    if (els.length && els.length === list.children.length && els.every((el, i) => el === list.children[i])) return;
    list.replaceChildren(...(els.length ? els : [h("li", "", empty(none))]));
  }

  function paint(): void {
    const all = allChains();
    const none = all ? "" : "Loading the bots…";
    const held = document.activeElement as HTMLElement | null;
    fill(active, all?.filter((c) => c.archivedAt === undefined) ?? [], none);
    fill(archived, all?.filter((c) => c.archivedAt !== undefined) ?? [], none || "No archived bots.");
    if (held?.isConnected && held !== document.activeElement) held.focus({ preventScroll: true }); // its row changed lists
  }
  onChainsRendered(paint);

  return {
    el: h("div", "mx-auto flex max-w-3xl flex-col gap-6",
      card("Bots", prose("Each bot is a conversation of its own, with its own memory and charter. A new one is made by `/chain new <name>` in the composer."), active),
      card("Archived", "Out of the sidebar and taking no messages; Open reads its history.", archived)),
    show: paint,
  };
}
