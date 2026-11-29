// Window chrome (CONTRACT §4.6.1 "Window chrome"). Nexum's window has no native title bar: the
// 52 px toolbar is the title bar, the shell draws the minimise / maximise / close buttons and marks
// the areas that move the window. This module is the only place that talks to the Tauri window API.
//
// Moving the window is Tauri's own `data-tauri-drag-region` handling (window plugin, drag.js): a
// press on a marked element starts the system's move loop (so Snap, the screen edges and a drag out
// of the maximised state behave as with a native title bar) and a double press maximises or restores.
// The CSS `app-region` property is deliberately not used: an `app-region: drag` box swallows every
// pointer event inside it whatever is drawn on top (a dialog, the status list), which the toolbar's
// controls and the scrims cannot live with.
import { useEffect, useState, useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "./api";
import type { CloseAction } from "../types";

/**
 * Who draws the caption buttons:
 * - `live`: the Tauri window. Real buttons that minimise, maximise / restore and close.
 * - `inert`: the browser preview with `?caption=1`: the same look as a picture, for the
 *   documentation screenshots. Nothing can be pressed and nothing is announced.
 * - `none`: the browser preview without the flag (the browser has its own window buttons).
 */
export type CaptionMode = "live" | "inert" | "none";

function readCaptionFlag(): boolean {
  try {
    const v = new URLSearchParams(window.location.search).get("caption");
    return v === "1" || v === "true";
  } catch {
    return false;
  }
}

export const CAPTION_MODE: CaptionMode = isTauri ? "live" : readCaptionFlag() ? "inert" : "none";

/** True when the shell draws caption buttons (the toolbar keeps their place free). */
export const HAS_CAPTION = CAPTION_MODE !== "none";

/**
 * Spread on an element that moves the window: a press anywhere inside it drags, except on a
 * control (button, link, field, anything focusable) and inside a `NO_DRAG` element.
 */
export const DRAG_REGION = { "data-tauri-drag-region": "deep" } as const;

/** Spread on an element that has no children and moves the window (a strip above a scrim). */
export const DRAG_STRIP = { "data-tauri-drag-region": "" } as const;

/**
 * Spread on anything inside a `DRAG_REGION` that is not a control by itself but must keep its
 * own pointer behaviour: a field's frame, a popover, selectable text.
 */
export const NO_DRAG = { "data-tauri-drag-region": "false" } as const;

export interface WindowFrameState {
  /** The window fills the work area: the middle caption button restores it. */
  maximized: boolean;
  /** The window is the active one. Caption glyphs are greyed while it is not, as in Windows. */
  active: boolean;
}

const STATIC_FRAME: WindowFrameState = { maximized: false, active: true };

/**
 * Maximised and active state of the Nexum window, kept current from the window's own events
 * (a change made by Snap, Win+Up or a double press on the toolbar arrives the same way).
 * Outside Tauri: never maximised, always active.
 */
export function useWindowFrame(): WindowFrameState {
  const [state, setState] = useState<WindowFrameState>(STATIC_FRAME);

  useEffect(() => {
    if (!isTauri) return;
    const win = getCurrentWindow();
    let alive = true;
    const unlisten: Array<() => void> = [];
    const keep = (p: Promise<() => void>) => {
      p.then((off) => (alive ? unlisten.push(off) : off())).catch(() => undefined);
    };

    // A drag resize sends a burst of events: one question at a time, and one more after the last.
    let asking = false;
    let again = false;
    const readMaximized = () => {
      if (asking) {
        again = true;
        return;
      }
      asking = true;
      win
        .isMaximized()
        .then((maximized) => {
          if (alive) setState((s) => (s.maximized === maximized ? s : { ...s, maximized }));
        })
        .catch(() => undefined)
        .finally(() => {
          asking = false;
          if (again && alive) {
            again = false;
            readMaximized();
          }
        });
    };
    const setActive = (active: boolean) => {
      if (alive) setState((s) => (s.active === active ? s : { ...s, active }));
    };

    readMaximized();
    win.isFocused().then(setActive).catch(() => undefined);
    keep(win.onResized(readMaximized));
    keep(win.onFocusChanged(({ payload }) => setActive(payload)));

    return () => {
      alive = false;
      for (const off of unlisten) off();
    };
  }, []);

  return state;
}

/* ------------------------------------------------------------------ */
/* What the close button does ([1.2.1], Settings.closeAction)           */
/* ------------------------------------------------------------------ */

// The caption buttons are mounted next to the app, outside the settings provider (so a fault in the
// shell cannot remove them), yet the close button's name must say what a press does. The provider
// publishes the setting here; the buttons read it. Rust decides what the close request really does.
// `null` until the settings have loaded: the button then carries the plain name "Close".
let closeAction: CloseAction | null = null;
const closeActionListeners = new Set<() => void>();

/** Called by the settings provider whenever `Settings.closeAction` is known or changes. */
export function publishCloseAction(next: CloseAction): void {
  if (next === closeAction) return;
  closeAction = next;
  closeActionListeners.forEach((l) => l());
}

function subscribeCloseAction(listener: () => void): () => void {
  closeActionListeners.add(listener);
  return () => {
    closeActionListeners.delete(listener);
  };
}

/** What a press on the close button does now; `null` while the settings are still loading. */
export function useCloseAction(): CloseAction | null {
  return useSyncExternalStore(subscribeCloseAction, () => closeAction, () => closeAction);
}

function report(what: string) {
  return (err: unknown) => console.warn(`[nexum] window ${what} failed`, err);
}

/** The three caption actions. Each is a no-op outside Tauri. */
export const windowActions = {
  minimize(): void {
    if (isTauri) getCurrentWindow().minimize().catch(report("minimize"));
  },
  toggleMaximize(): void {
    if (isTauri) getCurrentWindow().toggleMaximize().catch(report("maximize"));
  },
  /**
   * Asks the window to close: the same request as Alt+F4 or the taskbar's Close, so Rust decides
   * between minimizing, hiding to the tray and quitting (`Settings.closeAction`, CONTRACT §2.2).
   */
  close(): void {
    if (isTauri) getCurrentWindow().close().catch(report("close"));
  },
};

/* ------------------------------------------------------------------ */
/* A press on a drag area still ends a text edit                       */
/* ------------------------------------------------------------------ */

const CLICKABLE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY"]);
const INTERACTIVE_ROLES = new Set(["button", "link", "menuitem", "tab", "checkbox", "radio", "switch", "option"]);

/**
 * True when Tauri's drag script will treat a press with this event path as a press on a drag area.
 * The same walk as `isDragRegion` in the window plugin's `drag.js` (tauri 2.12): a control without
 * the attribute blocks, `"false"` blocks, `"deep"` drags, a bare attribute drags only when the
 * press is on that very element.
 */
export function isDragPress(path: readonly EventTarget[]): boolean {
  for (const el of path) {
    if (!(el instanceof HTMLElement)) continue;
    const attr = el.getAttribute("data-tauri-drag-region");
    const editable = el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false";
    const tabbable = el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1";
    const clickable = CLICKABLE_TAGS.has(el.tagName) || editable || tabbable || INTERACTIVE_ROLES.has(el.getAttribute("role") ?? "");
    if (clickable && attr === null) return false;
    if (attr === null) continue;
    if (attr === "false") return false;
    if (attr === "deep") return true;
    if (attr === "" || attr === "true") return el === path[0];
  }
  return false;
}

function isTextEntry(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !["button", "checkbox", "radio", "range", "submit", "reset", "file", "color", "image"].includes(el.type);
  return el.isContentEditable;
}

let dragPressBlurInstalled = false;

/**
 * With a native title bar, a press on the title bar never reached the page, and a press on empty
 * toolbar space took the keyboard focus out of a text field like any press on empty space does.
 * Tauri's drag script cancels the press on a drag area (`preventDefault`), so the focus would now
 * stay where it was: a sensor name being edited would not be committed by a press on the toolbar,
 * and the filter field would keep its caret. This puts the old behaviour back for text fields:
 * the field loses the focus first, then the drag starts. Fields inside a dialog are left alone
 * (the dialog keeps its own focus). Called once by `main.tsx`; does nothing outside Tauri, where
 * the browser's own behaviour applies.
 */
export function installDragPressBlur(): void {
  if (!isTauri || dragPressBlurInstalled) return;
  dragPressBlurInstalled = true;
  document.addEventListener(
    "mousedown",
    (e) => {
      if (e.button !== 0 || (e.detail !== 1 && e.detail !== 2)) return;
      const active = document.activeElement;
      if (!isTextEntry(active) || active.closest('[aria-modal="true"]')) return;
      if (isDragPress(e.composedPath())) active.blur();
    },
    // Capture: Tauri's listener stops the event before it bubbles any further.
    true,
  );
}
