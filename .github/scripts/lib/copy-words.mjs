// CONTRACT §4.8: the words no text a user can read may contain. One list for the app's UI
// (check-copy.mjs) and for the texts of the setup wizard (check-installer.mjs).

// CONTRACT §4.8: case-insensitive, whole word. "purge" is banned as a button/CTA
// or heading; a static check cannot tell a CTA from prose, so every visible use
// is reported and genuine prose is allow-listed in review.
export const BANNED = [
  ["deep purge", /\bdeep[\s-]+purge\b/i],
  ["purge", /\bpurge\b/i],
  // Vendor feature names are not claims: AMD "Precision Boost" / "Core Performance
  // Boost", Intel "Turbo Boost", Microsoft "Delivery Optimization".
  ["boost", /(?<!\b(precision|performance|turbo)\s)\bboost(s|ed|ing|er)?\b/i],
  ["optimize", /(?<!\bdelivery\s)\boptimi[sz](e|es|ed|ing|er|ation)\b/i],
  ["speed up", /\bspeed[\s-]+up\b/i],
  ["free RAM", /\bfree[\s-]+(up\s+)?(ram|memory)\b/i],
  ["junk", /\bjunk\b/i],
  ["trash", /\btrash\b/i],
  ["outdated", /\boutdated\b/i],
  // CONTRACT §4.8 [NEW 1.2]: nothing a user can read says "agent" (also "agents",
  // "agent's"). \b keeps "reagent" out; identifiers such as "userAgent" have no space
  // and are exempt as code-like literals.
  ["agent", /\bagents?\b/i],
];
