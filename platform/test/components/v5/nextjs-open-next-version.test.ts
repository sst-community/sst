import { describe, expect, it } from "vitest";
import { defaultOpenNextVersion } from "../../../src/components/aws/helpers/open-next";

// The OpenNext version a Next.js site builds with when it isn't given one, by
// the `next` version in its package.json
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
    // A prerelease comes before its version, as in semver.
    ["15.5.28-canary.0", "3.9.14"],
    ["15.5.29-canary.0", "3.9.14"],
    ["15.5.30-canary.1", "4.3.0"],
    ["16.4.4-canary.0", "3.9.14"],
    ["16.4.5-canary.0", "3.9.14"],
    ["^16.5.0-canary.2", "4.3.0"],
    // A prerelease of a major compares as that major.
    ["15.0.0-rc.1", "3.9.14"],
    ["16.0.0-canary.3", "3.9.14"],
    // A range compares by its lowest version; build metadata is ignored.
    [">=15.0.0", "3.9.14"],
    [">=16.4.5", "4.3.0"],
    ["16.4.4+build.1", "3.9.14"],
    ["16.4.5+build.1", "4.3.0"],
    // A version that can't be read keeps the OpenNext it built with before.
    ["workspace:*", "3.9.14"],
    ["catalog:", "3.9.14"],
    ["16", "3.9.14"],
  ])("next %s builds with OpenNext %s", (next, expected) => {
    expect(defaultOpenNextVersion(next)).toBe(expected);
  });

  it("keeps OpenNext 3.9.14 when the Next.js version is unknown", () => {
    expect(defaultOpenNextVersion(undefined)).toBe("3.9.14");
  });
});
