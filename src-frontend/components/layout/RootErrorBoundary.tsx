// The last line of defence of the window (CONTRACT §4.6.1 "Window chrome", "When drawing fails").
// The window has no native title bar, so everything that moves, minimises or closes it with the
// pointer is drawn by the app. A fault while React draws the shell (sidebar, toolbar, banners,
// dialogs, a provider) unmounts everything below the nearest error boundary; without one at the
// root that is the whole page, and the window would be an empty rectangle that cannot be moved or
// closed with the pointer.
//
// Two parts, both mounted by `main.tsx`:
// - `RootErrorBoundary` wraps `<App />`. Its fallback is a 52 px strip that moves the window and a
//   short message with a Reload button.
// - `ChromeBoundary` wraps the caption buttons, which `main.tsx` mounts next to the app and not
//   inside it. A fault in the app cannot remove them, and a fault in them cannot remove the app.
//
// The fallback uses plain elements and no shared component, hook or formatter: whatever broke the
// shell must not be able to break this too.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { SHELL_FAULT_TEXT } from "../../types";
import { DRAG_STRIP } from "../../lib/windowChrome";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

function reload() {
  window.location.reload();
}

export class RootErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[nexum] the window could not be drawn:", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    let detail = "";
    try {
      detail = error.message || String(error);
    } catch {
      detail = "";
    }
    return (
      <div data-shell-fault="true" className="flex h-full min-h-0 flex-col bg-canvas">
        {/* The place of the toolbar: it moves the window, and the caption buttons sit on its right end. */}
        <div {...DRAG_STRIP} aria-hidden="true" className="h-(--toolbar-h) shrink-0 border-b border-hairline bg-toolbar" />
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6">
          <div role="alert" className="w-full max-w-[520px] rounded-card bg-card px-(--card-pad-x) py-(--card-pad-y) shadow-card">
            <h1 className="text-title-2 text-ink">{SHELL_FAULT_TEXT.title}</h1>
            <p className="mt-2 text-body text-ink-2">{SHELL_FAULT_TEXT.body}</p>
            {detail && (
              <pre className="mt-3 max-h-40 overflow-auto rounded-lg bg-inset p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-2 select-text">
                {detail}
              </pre>
            )}
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                autoFocus
                onClick={reload}
                className="inline-flex h-7 shrink-0 items-center justify-center rounded-btn bg-white px-3 text-[13px] leading-none font-medium text-ink shadow-control select-none hover:bg-row-alt active:bg-sidebar"
              >
                {SHELL_FAULT_TEXT.reload}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }
}

/** Renders nothing when its children fault (used around the caption buttons). */
export class ChromeBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[nexum] the window buttons could not be drawn:", error, info.componentStack);
  }

  render() {
    return this.state.error ? null : this.props.children;
  }
}

export default RootErrorBoundary;
