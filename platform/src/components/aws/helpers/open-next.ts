import { isALtB } from "../../../util/compare-semver";

// The OpenNext version a Next.js app builds with, unless it's given one
const DEFAULT_OPEN_NEXT_VERSION = "4.3.0";
// The last OpenNext version that supports the Next.js 15 and 16 versions
// below DEFAULT_OPEN_NEXT_VERSION's peer range. Also used when the Next.js
// version can't be read, as it was the default before.
const DEFAULT_OPEN_NEXT_VERSION_NEXT15 = "3.9.14";
// OpenNext dropped Next.js 14 after 3.6.6
const DEFAULT_OPEN_NEXT_VERSION_NEXT14 = "3.6.6";

/**
 * The OpenNext version to build a Next.js app with, from the `next` version
 * in its `package.json`. OpenNext 4.3.0 supports `>=15.5.29 <16 || >=16.4.5`.
 *
 * @param nextVersion The `next` version in the app's `package.json`, or
 * nothing when it can't be read.
 */
export function defaultOpenNextVersion(nextVersion: string | undefined) {
  if (nextVersion === "latest") return DEFAULT_OPEN_NEXT_VERSION;
  // A range (`^16.5.0`, `>=15.0.0`) compares by its lowest version. A spec
  // with no version in it (`workspace:*`, `catalog:`) keeps the old default.
  const match = nextVersion?.match(/^[\^~>=v\s]*(\d+\.\d+\.\d+)(-)?/);
  if (!match) return DEFAULT_OPEN_NEXT_VERSION_NEXT15;
  const [, version, prerelease] = match;
  // A prerelease (`16.4.5-canary.0`) is outside 4.3.0's peer range, as semver
  // puts it before its version.
  const belowPeerRange = (min: string) =>
    isALtB(version, min) || (!!prerelease && version === min);
  if (isALtB(version, "15.0.0")) return DEFAULT_OPEN_NEXT_VERSION_NEXT14;
  if (belowPeerRange("15.5.29")) return DEFAULT_OPEN_NEXT_VERSION_NEXT15;
  if (isALtB(version, "16.0.0")) return DEFAULT_OPEN_NEXT_VERSION;
  if (belowPeerRange("16.4.5")) return DEFAULT_OPEN_NEXT_VERSION_NEXT15;
  return DEFAULT_OPEN_NEXT_VERSION;
}
