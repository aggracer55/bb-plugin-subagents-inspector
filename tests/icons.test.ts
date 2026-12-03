import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Verified canonical BB built-in icon names (core + extended registry).
 * Unknown Lucide names silently fall back to `Zap` in BB's UI.
 */
const VERIFIED_BB_ICONS = new Set([
  "AlertCircle",
  "ArrowLeft",
  "ArrowReloadHorizontal",
  "ArrowUpRight",
  "Bot",
  "Brain",
  "Check",
  "ChevronDown",
  "ChevronLeft",
  "ChevronRight",
  "CircleCheck",
  "CircleQuestion",
  "CircleX",
  "Code",
  "Copy",
  "Download",
  "Eye",
  "FileText",
  "GitBranch",
  "Info",
  "Maximize2",
  "RotateCcw",
  "UserRound",
  "UserRoundPlus",
  "Workflow",
  "X",
]);

describe("BB icon names", () => {
  it("uses only verified BB built-in icon names across manifest and frontend slots", () => {
    const root = path.resolve(import.meta.dirname, "..");
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      bb?: { branding?: { icon?: string } };
    };
    expect(VERIFIED_BB_ICONS.has(pkg.bb?.branding?.icon ?? "")).toBe(true);

    const files = [
      "app.tsx",
      "src/components/SubagentsInfoSection.tsx",
      "src/components/SubagentsContextCard.tsx",
      "src/components/SubagentsPanelTab.tsx",
      "src/components/TaskPromptViewer.tsx",
    ];
    for (const rel of files) {
      const content = readFileSync(path.join(root, rel), "utf8");
      const matches = [
        ...content.matchAll(/<BbIcon[^>]*\bname="([A-Za-z0-9]+)"/g),
        ...content.matchAll(/\bicon:\s*"([A-Za-z0-9]+)"/g),
      ];
      for (const m of matches) {
        const iconName = m[1]!;
        expect(
          VERIFIED_BB_ICONS.has(iconName),
          `Invalid BB icon "${iconName}" in ${rel} (would fall back to Zap)`,
        ).toBe(true);
      }
    }
  });
});
