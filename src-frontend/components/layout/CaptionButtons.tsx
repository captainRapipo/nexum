// Caption buttons (CONTRACT §4.6.1 "Window chrome", docs/design/SPEC.md §1): minimise, maximise /
// restore and close, drawn by the app in the Windows place and order at the top right of the window.
// They sit in their own layer above every scrim, so the window can be minimised, maximised and closed
// while a dialog or sheet is open, as with a native title bar. The toolbar keeps their width free.
import type { ReactNode } from "react";
import { WINDOW_TEXT } from "../../types";
import { cn } from "../../lib/format";
import { CAPTION_MODE, useWindowFrame, windowActions } from "../../lib/windowChrome";

/** 14 px glyph on the 24-unit grid of the design package, stroke 1.4. */
function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const MINIMIZE = <path d="M5 12h14" />;
const MAXIMIZE = <rect x={5} y={5} width={14} height={14} rx={1.5} />;
/** Two overlapping windows: the front one, and the top and right edge of the one behind it. */
const RESTORE = (
  <>
    <rect x={5} y={8.5} width={10.5} height={10.5} rx={1.5} />
    <path d="M8.5 5H17.5A1.5 1.5 0 0 1 19 6.5V15.5" />
  </>
);
const CLOSE = <path d="M18 6 6 18M6 6l12 12" />;

const CELL = "flex h-(--caption-h) w-(--caption-btn-w) items-center justify-center";

interface CaptionButtonProps {
  label: string;
  onPress: () => void;
  /** Close: the Windows red on hover (the only system red in the app, because it is chrome and not data). */
  danger?: boolean;
  /** The window is not the active one: the glyph is greyed until the pointer is over the button. */
  dimmed: boolean;
  children: ReactNode;
}

function CaptionButton({ label, onPress, danger = false, dimmed, children }: CaptionButtonProps) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      // A press with the pointer must not leave the keyboard focus on a window button (a later
      // Space or Enter would act on the window). Tab still reaches the buttons.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPress}
      className={cn(
        CELL,
        // .caption-btn: the hover of Windows high contrast (styles/nexum.css).
        "caption-btn focus-inset transition-colors duration-(--dur-instant)",
        dimmed ? "text-caption-inactive" : "text-icon",
        danger
          ? "hover:bg-caption-close hover:text-white active:bg-caption-close-pressed active:text-white"
          : "hover:bg-caption-hover hover:text-icon active:bg-pressed",
      )}
    >
      <Glyph>{children}</Glyph>
    </button>
  );
}

/** Top right corner of the window, above everything but toasts. */
const LAYER = "fixed top-0 right-0 z-[200] flex select-none";

export function CaptionButtons() {
  const { maximized, active } = useWindowFrame();

  if (CAPTION_MODE === "none") return null;

  if (CAPTION_MODE === "inert") {
    // Browser preview with ?caption=1: the look only, for the documentation screenshots.
    return (
      <div aria-hidden="true" className={cn(LAYER, "pointer-events-none text-icon")}>
        <span className={CELL}>
          <Glyph>{MINIMIZE}</Glyph>
        </span>
        <span className={CELL}>
          <Glyph>{MAXIMIZE}</Glyph>
        </span>
        <span className={CELL}>
          <Glyph>{CLOSE}</Glyph>
        </span>
      </div>
    );
  }

  return (
    <div role="group" aria-label={WINDOW_TEXT.group} data-window-active={active} data-window-maximized={maximized} className={LAYER}>
      <CaptionButton label={WINDOW_TEXT.minimize} onPress={windowActions.minimize} dimmed={!active}>
        {MINIMIZE}
      </CaptionButton>
      <CaptionButton label={maximized ? WINDOW_TEXT.restore : WINDOW_TEXT.maximize} onPress={windowActions.toggleMaximize} dimmed={!active}>
        {maximized ? RESTORE : MAXIMIZE}
      </CaptionButton>
      <CaptionButton label={WINDOW_TEXT.close} onPress={windowActions.close} danger dimmed={!active}>
        {CLOSE}
      </CaptionButton>
    </div>
  );
}

export default CaptionButtons;
