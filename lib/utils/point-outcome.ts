/**
 * lib/utils/point-outcome.ts
 *
 * Classifies a scored point by who started on offense and who scored.
 * Shared by season stats and line chemistry. Mirrors the hold/break logic
 * in deriveGameStats (SeasonStatsPanel).
 */

import type { GameSheetData } from "@/types/types"

export type PointOutcome = "hold" | "broken" | "break" | "theirHold"

/**
 * Returns null for unscored points.
 *  - hold:      we started on O and scored
 *  - broken:    we started on O and they scored
 *  - break:     we started on D and scored
 *  - theirHold: we started on D and they scored
 */
export function getPointOutcome(data: GameSheetData, idx: number): PointOutcome | null {
  const pt = data.points[idx]
  if (pt.scorer !== "us" && pt.scorer !== "them") return null

  let expectedPoss: "offense" | "defense" = data.startingPossession || "offense"
  if (idx > 0) {
    const prev = data.points[idx - 1]
    if (prev.scorer === "us") expectedPoss = "defense"
    else if (prev.scorer === "them") expectedPoss = "offense"
  }

  if (pt.scorer === "us") {
    return pt.isCleanHold || (expectedPoss === "offense" && !pt.isCleanBreak) ? "hold" : "break"
  }
  return expectedPoss === "defense" ? "theirHold" : "broken"
}
