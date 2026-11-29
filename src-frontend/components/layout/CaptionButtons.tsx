// Caption buttons (CONTRACT §4.6.1 "Window chrome", docs/design/SPEC.md §1): minimise, maximise /
// restore and close, drawn by the app in the Windows place and order at the top right of the window.
// They sit in their own layer above every scrim, so the window can be minimised, maximised and closed
// while a dialog or sheet is open, as with a native title bar. The toolbar keeps their width free.
// main.tsx mounts them next to the app, so a fault in the shell cannot remove them.
import { useEffect, useState, type ReactNode } from "react";
import { CLOSE_BUTTON_NAME, WINDOW_TEXT } from "../../types";
import { cn } from "../../lib/format";
import { CAPTION_MODE, useCloseAction, useWindowFrame, windowActions } from "../../lib/windowChrome";

/**
 * 14 px glyph on a 14-unit grid: one unit is one CSS pixel and the stroke is 1 px. The straight
 * lines run through pixel centres (the .5 coordinates), and the 46 x 32 button puts the glyph at
 * whole pixels (16, 9), so at 100 % every straight stroke fills exactly one row or column of
 * pixels in the full glyph colour, and at 125 %, 150 % and 175 % its outer edge still starts on a
 * whole device pixel. (The 24-unit grid of the design package gave a 0.82 px stroke between two
 * pixel rows: Minimize, Maximize and Restore rendered as a pale blur next to a crisp Close.)
 */
function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg width={14} height={14} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

const MINIMIZE = <path d="M2 7.5h10" />;
const MAXIMIZE = <rect x={2.5} y={2.5} width={9} height={9} rx={1} />;
/** Two overlapping windows: the front one, and the top and right edge of the one behind it. */
const RESTORE = (
  <>
    <rect x={2.5} y={4.5} width={7} height={7} rx={1} />
    <path d="M4.5 2.5H10A1.5 1.5 0 0 1 11.5 4V9.5" />
  </>
);
const CLOSE = <path d="M3 3l8 8M11 3l-8 8" strokeLinecap="round" />;

const CELL = "flex h-(--caption-h) w-(--caption-btn-w) items-center justify-center";

interface CaptionButtonProps {
  label: string;
  onPress: () => void;
  /** Close: the Windows red on hover (the only system red in the app, because it is chrome and not data). */
  danger?: boolean;
  /** The window is not the active one: the glyph is greyed until the pointer is over the button. */
  dimmed: boolean;
  /** The hover look is off until the pointer moves over the buttons again (see `CaptionButtons`). */
  quiet: boolean;
  children: ReactNode;
}

function CaptionButton({ label, onPress, danger = false, dimmed, quiet, children }: CaptionButtonProps) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      data-quiet={quiet || undefined}
      // A press with the pointer must not leave the keyboard focus on a window button (a later
      // Space or Enter would act on the window). Tab still reaches the buttons.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPress}
      className={cn(
        CELL,
        // .caption-btn: the hover of Windows high contrast; .caption-close: the white focus ring
        // on the red hover (styles/nexum.css).
        "caption-btn focus-inset transition-colors duration-(--dur-instant)",
        danger && "caption-close",
        dimmed ? "text-caption-inactive" : "text-icon",
        danger ? "active:bg-caption-close-pressed active:text-white" : "active:bg-pressed",
        !quiet && (danger ? "hover:bg-caption-close hover:text-white" : "hover:bg-caption-hover hover:text-icon"),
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
  const closeAction = useCloseAction();
  const [quiet, setQuiet] = useState(false);

  useEffect(() => {
    if (!active) setQuiet(true);
  }, [active]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) setQuiet(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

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

  // A press on Minimize, Close (to the taskbar or the tray) or Maximize takes the window or the button away from
  // under the pointer, and the page hears of a pointer that left only with the next pointer event:
  // the hover look would stay on the button until then (a red Close after "Show Nexum", a
  // highlighted Minimize after a restore from the taskbar). So the hover look is switched off by
  // every press, and whenever the window stops being the active one or is hidden, until the
  // pointer really moves over the buttons again.
  const press = (action: () => void) => () => {
    setQuiet(true);
    action();
  };

  return (
    <div
      role="group"
      aria-label={WINDOW_TEXT.group}
      data-window-active={active}
      data-window-maximized={maximized}
      className={LAYER}
      onPointerMove={quiet ? () => setQuiet(false) : undefined}
    >
      <CaptionButton label={WINDOW_TEXT.minimize} onPress={press(windowActions.minimize)} dimmed={!active} quiet={quiet}>
        {MINIMIZE}
      </CaptionButton>
      <CaptionButton
        label={maximized ? WINDOW_TEXT.restore : WINDOW_TEXT.maximize}
        onPress={press(windowActions.toggleMaximize)}
        dimmed={!active}
        quiet={quiet}
      >
        {maximized ? RESTORE : MAXIMIZE}
      </CaptionButton>
      <CaptionButton label={closeAction ? CLOSE_BUTTON_NAME[closeAction] : WINDOW_TEXT.close} onPress={press(windowActions.close)} danger dimmed={!active} quiet={quiet}>
        {CLOSE}
      </CaptionButton>
    </div>
  );
}

export default CaptionButtons;
