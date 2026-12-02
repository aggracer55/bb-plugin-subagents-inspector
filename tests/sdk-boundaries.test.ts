import path from "node:path";
import { describe, expect, it } from "vitest";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";

describe("public SDK boundary check", () => {
  it("imports only public SDK entrypoints and allowed packages", async () => {
    const packageRoot = path.resolve(import.meta.dirname, "..");
    const report = await experimental_scanPublicSdkOnly(packageRoot, {
      allow: [
        /^react(?:\/.*)?$/,
        /^react-dom(?:\/.*)?$/,
        /^vitest(?:\/.*)?$/,
        /^@testing-library\/.+$/,
        /^sonner$/,
        /^clsx$/,
        /^tailwind-merge$/,
        /^class-variance-authority$/,
        /^@radix-ui\/.+$/,
        /^vaul$/,
        /^@\/.+$/,
      ],
    });
    expect(report.violations).toEqual([]);
    expect(report.privateDependencies).toEqual([]);
  });
});
