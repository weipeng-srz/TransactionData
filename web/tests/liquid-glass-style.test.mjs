import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const appleStyles = readFileSync(new URL("../app/apple-refinement.css", import.meta.url), "utf8");
const globalStyles = readFileSync(new URL("../app/global-markets/global-markets.css", import.meta.url), "utf8");

// Compute contrast from the active theme declarations, including the pale
// selection background and the solid fill of primary buttons.
function luminance(hex) {
  const channels = hex.match(/[\da-f]{2}/gi).map(part => parseInt(part, 16) / 255)
    .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

test("keeps body, secondary and selection text legible against both workbench palettes", () => {
  for (const selector of [":root", ':root[data-appearance="dark"]']) {
    const start = appleStyles.indexOf(selector + " {");
    assert.ok(start >= 0);
    const theme = appleStyles.slice(start, appleStyles.indexOf("}", start));
    const colors = Object.fromEntries([...theme.matchAll(/--([\w-]+): (#[\da-f]{6});/g)].map(([, name, value]) => [name, value]));
    const check = (front, back) => {
      const a = luminance(front), b = luminance(back);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= 4.5, `${selector} ${front} on ${back}: ${ratio.toFixed(2)}`);
    };
    for (const background of ["apple-page", "apple-surface", "apple-surface-soft", "accent-soft"]) {
      for (const foreground of ["apple-text", "apple-secondary", "apple-tertiary", "apple-accent"]) {
        check(colors[foreground], colors[background]);
      }
    }
    for (const foreground of ["teal", "pink", "indigo", "orange", "purple"]) {
      check(colors[foreground], colors["apple-surface"]);
      check(colors[foreground], colors["apple-page"]);
    }
    check("#ffffff", colors["action-fill"] ?? colors["apple-accent"]);
    check("#ffffff", colors["action-hover"] ?? colors["apple-accent-hover"]);
  }
});

test("probabilities remain readable next to the three filled scenario bars", () => {
  assert.match(appleStyles, /\.next-day-scenario header strong\s*\{\s*background: transparent;/);
  assert.doesNotMatch(appleStyles, /\.next-day-scenario\.is-(strong|range|weak) header strong[^{]*\{[^}]*background:\s*var\(/);
});

test("keeps large workbench surfaces opaque and stationary during scroll", () => {
  assert.match(appleStyles, /--apple-material-panel: var\(--apple-material-panel-fill\)/);
  assert.match(appleStyles, /--apple-glass-border: var\(--apple-border\)/);
  assert.match(appleStyles, /\.chart-card,/);
  assert.match(appleStyles, /\.stock-score-card \{/);
  assert.doesNotMatch(appleStyles, /apple-ambient-(?:scroll|drift)|animation-timeline:\s*scroll\(/);
});

test("keeps global-market containers on restrained surfaces without decorative glass shadows", () => {
  assert.match(globalStyles, /\.global-summary,/);
  assert.match(globalStyles, /\.global-map-card,/);
  assert.match(globalStyles, /\.global-region-card \{/);
  assert.match(globalStyles, /\.global-fear-card \{/);
  assert.match(globalStyles, /background: var\(--apple-material-panel\)/);
  assert.doesNotMatch(globalStyles, /var\(--apple-glass-shadow\)|var\(--apple-hover-lift\)|inset 0 1px/);
});

test("stock workspace uses a plain background without ambient layers or floating panels", () => {
  assert.match(appleStyles, /body:has\(\.research-page\) \{ background: var\(--apple-page\); \}/);
  assert.match(appleStyles, /body:has\(\.research-page\)::before, body:has\(\.research-page\)::after \{ content: none; \}/);
  assert.match(appleStyles, /\.research-page :where\(\.app-sidebar[^}]*?\) \{[^}]*box-shadow: none;[^}]*border-radius: var\(--platform-panel-radius\);[^}]*background: var\(--apple-surface\);/);
});
