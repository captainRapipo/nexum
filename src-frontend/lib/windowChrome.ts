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
import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "./api";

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
   * between hiding to the tray (`Settings.minimizeToTray`) and quitting (CONTRACT §2.2).
   */
  close(): void {
    if (isTauri) getCurrentWindow().close().catch(report("close"));
  },
};
