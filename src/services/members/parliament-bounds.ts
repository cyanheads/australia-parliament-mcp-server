/** @fileoverview Election-based windows for tagging and matching parliamentary service. */
import type { MemberData } from './member-types.js';

type Parliament = MemberData['references']['parliaments'][number];

/** A parliament's service window includes its election and excludes the next election. */
export function parliamentBounds(current: Parliament, next?: Parliament) {
  return {
    start: current.election ?? current.opening,
    endExclusive: next?.election ?? next?.opening ?? null,
  };
}
