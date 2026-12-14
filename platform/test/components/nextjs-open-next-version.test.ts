import { describe, it, expect } from "vitest";

// @ts-ignore
global.$app = { name: "app", stage: "test", providers: {} };
// @ts-ignore
global.$dev = false;

const { defaultOpenNextVersion } = await import(
  "../../src/components/aws/nextjs.js"
);

describe("defaultOpenNextVersion", () => {
  it.each([
    // Next.js 14: OpenNext 3.6.6, the last to support it.
    ["14.2.15", "3.6.6"],
    ["^14.2.4", "3.6.6"],
    // Next.js 15 and 16 below 4.3.0's peer range: 3.9.14, as before.
    ["15.0.1", "3.9.14"],
    ["^15.1.4", "3.9.14"],
    ["15.5.28", "3.9.14"],
    ["16.0.0", "3.9.14"],
    ["16.1.0", "3.9.14"],
    ["~16.4.4", "3.9.14"],
    // Inside 4.3.0's peer range (>=15.5.29 <16 || >=16.4.5): 4.3.0.
    ["15.5.29", "4.3.0"],
    ["^15.5.30", "4.3.0"],
    ["16.4.5", "4.3.0"],
    ["16.5.1", "4.3.0"],
    ["^16.5.0", "4.3.0"],
    ["17.0.0", "4.3.0"],
    ["latest", "4.3.0"],
  ])("next %s builds with OpenNext %s", (next, expected) => {
    expect(defaultOpenNextVersion(next)).toBe(expected);
  });

  it("uses the latest OpenNext when the Next.js version is unknown", () => {
    expect(defaultOpenNextVersion(undefined)).toBe("4.3.0");
  });
});
