import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

// Fonts are bundled locally through styles/fonts.css (imported by nexum.css): no network fonts.
import "./styles/nexum.css";
import App from "./App";
import { CaptionButtons } from "./components/layout/CaptionButtons";
import { ChromeBoundary, RootErrorBoundary } from "./components/layout/RootErrorBoundary";
import { installDragPressBlur } from "./lib/windowChrome";

const container = document.getElementById("root");
if (!container) {
  throw new Error("Nexum: #root element not found in index.html");
}

installDragPressBlur();

// The window has no native title bar (CONTRACT §4.6.1 "Window chrome"), so what moves and closes it
// must survive a fault in the app: the caption buttons are mounted next to the app, not inside it,
// and the app sits in a boundary whose fallback still moves the window.
createRoot(container).render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
    {/* Last in the document, so Tab reaches the window buttons after everything else. */}
    <ChromeBoundary>
      <CaptionButtons />
    </ChromeBoundary>
  </StrictMode>,
);
