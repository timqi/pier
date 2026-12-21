// A status row's hover card: when it opens and closes, and what it says.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installDom, type FakeDocument, type FakeElement } from "./dom.testkit.js";

let doc: FakeDocument;
let card: typeof import("./row-card.js");

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  doc = installDom();
  vi.stubGlobal("addEventListener", vi.fn());
  vi.stubGlobal("innerWidth", 1280);
  vi.stubGlobal("innerHeight", 800);
  card = await import("./row-card.js");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const pointer = (type: string, pointerType = "mouse") => Object.assign(new Event(type), { pointerType });
const shown = () => doc.querySelector(".row-card");

it("opens a row's card on a mouse's rest, says all of it in the status's colour, and closes on leave or press", () => {
  const row = doc.createElement("button");
  doc.body.append(row);
  card.hoverCard(row as unknown as HTMLElement, () => ({ title: "a long title", status: "in progress · 2 active", state: "running", time: "12m", who: "Ops · lead", lines: ["open 2h"] }));
  row.dispatchEvent(pointer("pointerenter", "touch"));
  vi.runAllTimers();
  expect(shown()).toBeNull();
  row.dispatchEvent(pointer("pointerenter"));
  expect(shown()).toBeNull();
  vi.runAllTimers();
  const el = shown() as FakeElement;
  expect(el.querySelectorAll("p").map((p) => p.textContent)).toEqual(["a long title", "in progress · 2 active12m", "Ops · lead", "open 2h"]);
  expect([el.querySelector(".menu-status")!.dataset.status, el.getAttribute("aria-hidden")]).toEqual(["running", "true"]);
  row.dispatchEvent(pointer("pointerleave"));
  expect(shown()).toBeNull();
  row.dispatchEvent(pointer("pointerenter"));
  row.dispatchEvent(pointer("pointerdown"));
  vi.runAllTimers();
  expect(shown()).toBeNull();
});
