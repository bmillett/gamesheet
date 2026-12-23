import { describe, expect, it } from "vitest"
import { computeScopedPairScores, scopeAgreement } from "./line-chemistry"
import type { GameSheetRow } from "@/types/types"

const IDS = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"]

/** Deterministic sheet with varied 4-player lineups and actions */
function makeSheet(): GameSheetRow {
  let seed = 11
  const rand = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  const points = Array.from({ length: 120 }, (_, i) => {
    const pool = [...IDS].sort(() => rand() - 0.5)
    const line = pool.slice(0, 4)
    const win = rand() < 0.5 + (line.includes("p1") ? 0.15 : 0) - (line.includes("p2") ? 0.1 : 0)
    return {
      pointNumber: i + 1,
      playerIds: line,
      isCleanHold: false,
      isCleanBreak: false,
      scorer: win ? ("us" as const) : ("them" as const),
      goalScorerId: win ? line[0] : undefined,
      assistPlayerId: win ? line[1] : undefined,
      playerStats: rand() < 0.3 ? { [line[2]]: { dBlocks: 0, throwaways: 1, drops: 0 } } : undefined,
    }
  })
  return {
    id: "s1",
    team_id: "t",
    opponent_name: null,
    tournament_name: null,
    field: null,
    game_date: null,
    created_at: "",
    updated_at: "",
    sheet_data: { players: [], points, ourTimeouts: 0, theirTimeouts: 0, startingPossession: "offense" },
  }
}

describe("scopeAgreement", () => {
  it("classifies how the two scopes relate", () => {
    expect(scopeAgreement(1, 3)).toBe("both-pos")
    expect(scopeAgreement(-1, -3)).toBe("both-neg")
    expect(scopeAgreement(1, -3)).toBe("self-only")
    expect(scopeAgreement(-1, 3)).toBe("line-only")
    expect(scopeAgreement(0, -3)).toBe("mixed")
    expect(scopeAgreement(null, 3)).toBeNull()
  })
})

describe("computeScopedPairScores", () => {
  const sheets = [makeSheet()]

  it("returns the player-only and whole-line lifts and picks one by scope", () => {
    const self = computeScopedPairScores(sheets, IDS, "self", "net", 1)
    const line = computeScopedPairScores(sheets, IDS, "line", "net", 1)
    const a = self.get("p1")!.get("p2")!
    expect(a.lift).toBe(a.self)
    expect(line.get("p1")!.get("p2")!.lift).toBe(a.line)
    expect(a.self).not.toBeNull()
    expect(a.line).not.toBeNull()
    // Whole line counts everyone on the field, so its scale is larger
    const abs = (m: typeof self, key: "self" | "line") => {
      let s = 0
      IDS.forEach((x, i) => IDS.slice(i + 1).forEach((y) => (s += Math.abs(m.get(x)!.get(y)![key] ?? 0))))
      return s
    }
    expect(abs(self, "line")).toBeGreaterThan(abs(self, "self"))
  })

  it("blend is symmetric and puts whole-line lifts on the player-only scale", () => {
    const s0 = computeScopedPairScores(sheets, IDS, "blend", "net", 1, 0)
    const s1 = computeScopedPairScores(sheets, IDS, "blend", "net", 1, 1)
    const half = computeScopedPairScores(sheets, IDS, "blend", "net", 1, 0.5)
    let sumSelf = 0
    let sumBlend1 = 0
    IDS.forEach((x, i) =>
      IDS.slice(i + 1).forEach((y) => {
        const p0 = s0.get(x)!.get(y)!
        const p1 = s1.get(x)!.get(y)!
        const ph = half.get(x)!.get(y)!
        expect(p0.lift).toBeCloseTo(p0.self!, 9)
        expect(ph.lift).toBeCloseTo((p0.lift! + p1.lift!) / 2, 9)
        expect(half.get(y)!.get(x)!.lift).toBeCloseTo(ph.lift!, 9)
        sumSelf += Math.abs(p0.self!)
        sumBlend1 += Math.abs(p1.lift!)
      })
    )
    // Fully whole-line, rescaled, has the same mean size as player-only
    expect(sumBlend1).toBeCloseTo(sumSelf, 6)
  })
})
