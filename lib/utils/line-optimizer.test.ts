import { describe, expect, it } from "vitest"
import {
  findCoreGroups,
  lineSizesFromDividers,
  suggestLines,
  type LineConstraints,
  type OptimizerPlayer,
  type ScoreModel,
} from "./line-optimizer"
import type { PairScore } from "./line-chemistry"

const player = (id: string, gender: string): OptimizerPlayer => ({ id, name: id, gender })

function buildModel(
  pairs: [string, string, number][],
  individual: Record<string, number> = {},
  together = 20,
  minPoints = 5
): ScoreModel {
  const pair = new Map<string, Map<string, PairScore>>()
  const set = (a: string, b: string, lift: number) => {
    if (!pair.has(a)) pair.set(a, new Map())
    pair.get(a)!.set(b, { lift, together })
  }
  pairs.forEach(([a, b, lift]) => {
    set(a, b, lift)
    set(b, a, lift)
  })
  return { individual: new Map(Object.entries(individual)), pair, minPoints }
}

/** All pairs inside each group get `lift`; every other pair is -3 */
function groupedPairs(all: string[], groups: string[][], lift: number): [string, string, number][] {
  const groupOf = new Map<string, number>()
  groups.forEach((g, i) => g.forEach((id) => groupOf.set(id, i)))
  const out: [string, string, number][] = []
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const same = groupOf.get(all[i]) !== undefined && groupOf.get(all[i]) === groupOf.get(all[j])
      out.push([all[i], all[j], same ? lift : -3])
    }
  }
  return out
}

const G1 = ["f1", "f2", "m1", "m2"]
const G2 = ["f3", "f4", "m3", "m4"]
const G3 = ["f5", "f6", "m5", "m6"]
const ROSTER12 = [...G1, ...G2, ...G3]
const players12 = ROSTER12.map((id) => player(id, id.startsWith("f") ? "FMP" : "MMP"))
const sorted = (a: string[]) => [...a].sort()

const c4v4: LineConstraints = { lineSizes: [4, 4, 4], playersPerSide: 4, genderRatio: true }

describe("4v4: three lines of four", () => {
  const model = buildModel(groupedPairs(ROSTER12, [G1, G2, G3], 5))

  it("finds the obvious best three lines (exact) and returns distinct alternatives", () => {
    const res = suggestLines(players12, model, c4v4)
    expect(res.error).toBeUndefined()
    const best = res.suggestions[0]
    expect(best.method).toBe("exact")
    expect(best.lines.map((l) => sorted(l.playerIds).join()).sort()).toEqual(
      [sorted(G1).join(), sorted(G2).join(), sorted(G3).join()].sort()
    )
    expect(best.pair).toBeCloseTo(5)
    expect(best.balancePenalty).toBeCloseTo(0)
    expect(best.benched).toEqual([])
    expect(res.suggestions.length).toBeGreaterThan(1)
    // Alternatives are not just a single swap of the best
    res.suggestions.slice(1).forEach((s) => {
      const same = s.lines.filter((l) =>
        best.lines.some((b) => sorted(b.playerIds).join() === sorted(l.playerIds).join())
      )
      expect(same.length).toBeLessThan(2)
    })
    expect(res.suggestions[0].total).toBeGreaterThanOrEqual(res.suggestions[1].total)
  })

  it("keeps 2 FMP and 2 MMP on every line when the ratio is on, even if an all-female line scores higher", () => {
    const decoy = buildModel([
      ...groupedPairs(ROSTER12, [G1, G2, G3], 5).filter(([a, b]) => !(a.startsWith("f") && b.startsWith("f"))),
      ...["f1", "f2", "f3", "f4"].flatMap((a, i, arr) =>
        arr.slice(i + 1).map((b): [string, string, number] => [a, b, 20])
      ),
    ])
    const on = suggestLines(players12, decoy, c4v4)
    on.suggestions.forEach((s) => s.lines.forEach((l) => expect([l.fmp, l.mmp]).toEqual([2, 2])))
    const off = suggestLines(players12, decoy, { ...c4v4, genderRatio: false }, { individual: 1, pair: 1, balance: 0 })
    expect(off.suggestions[0].lines.some((l) => sorted(l.playerIds).join() === "f1,f2,f3,f4")).toBe(true)
  })

  it("honours pins", () => {
    const res = suggestLines(players12, model, { ...c4v4, pins: { m6: 0, f1: 1 } })
    expect(res.suggestions.length).toBeGreaterThan(0)
    res.suggestions.forEach((s) => {
      expect(s.lines[0].playerIds).toContain("m6")
      expect(s.lines[1].playerIds).toContain("f1")
    })
  })

  it("keeps locked groups on the same line", () => {
    const res = suggestLines(players12, model, { ...c4v4, together: [["f1", "f3"]] })
    expect(res.suggestions.length).toBeGreaterThan(0)
    res.suggestions.forEach((s) => {
      expect(s.lines.some((l) => l.playerIds.includes("f1") && l.playerIds.includes("f3"))).toBe(true)
    })
  })

  it("excludes unavailable players", () => {
    const res = suggestLines(players12, model, { ...c4v4, unavailable: ["m6"] })
    res.suggestions.forEach((s) => {
      expect(s.lines.flatMap((l) => l.playerIds)).not.toContain("m6")
      expect(s.benched).not.toContain("m6")
    })
  })

  it("handles 11 players: one short line, nobody left out, with a warning", () => {
    const res = suggestLines(players12, model, { ...c4v4, unavailable: ["m6"] })
    const best = res.suggestions[0]
    expect(best.lines.map((l) => l.playerIds.length).sort()).toEqual([3, 4, 4])
    expect(best.benched).toEqual([])
    expect(res.warnings.join(" ")).toMatch(/empty/)
    expect(best.warnings.join(" ")).toMatch(/only 3 players/)
    // The other two groups stay intact
    const lineSets = best.lines.map((l) => sorted(l.playerIds).join())
    expect(lineSets).toContain(sorted(G1).join())
    expect(lineSets).toContain(sorted(G2).join())
  })

  it("handles 13 players: leaves out the weakest extra player", () => {
    const extra = player("f7", "FMP")
    const m13 = buildModel(groupedPairs([...ROSTER12, "f7"], [G1, G2, G3], 5), { f7: -4 })
    const res = suggestLines([...players12, extra], m13, c4v4)
    const best = res.suggestions[0]
    expect(best.benched).toEqual(["f7"])
    expect(best.lines.every((l) => l.playerIds.length === 4)).toBe(true)
    expect(res.warnings.join(" ")).toMatch(/left out/)
  })

  it("places as many as it can when the ratio cannot be met (7 FMP + 5 MMP)", () => {
    const skew = players12.map((p) => (p.id === "m6" ? player("m6", "FMP") : p))
    const res = suggestLines(skew, model, c4v4)
    const best = res.suggestions[0]
    expect(best.lines.flatMap((l) => l.playerIds)).toHaveLength(11)
    expect(best.benched).toHaveLength(1)
    best.lines.forEach((l) => {
      expect(l.fmp).toBeLessThanOrEqual(2)
      expect(l.mmp).toBeLessThanOrEqual(2)
    })
  })

  it("stays fast with 14 players (falls back to search when enumeration is too large)", () => {
    const extra = [player("f7", "FMP"), player("m7", "MMP")]
    const m14 = buildModel(groupedPairs([...ROSTER12, "f7", "m7"], [G1, G2, G3], 5))
    const t0 = Date.now()
    const res = suggestLines([...players12, ...extra], m14, c4v4)
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(res.suggestions[0].benched.sort()).toEqual(["f7", "m7"])
  })
  it("reports an error for conflicting pins instead of crashing", () => {
    const res = suggestLines(players12, model, {
      ...c4v4,
      pins: { f1: 0, f3: 1 },
      together: [["f1", "f3"]],
    })
    expect(res.error).toBeDefined()
    expect(res.suggestions).toEqual([])
  })

  it("leaves players with no gender out when the ratio is on, and still solves", () => {
    const res = suggestLines([...players12, player("x1", "")], model, c4v4)
    expect(res.warnings.join(" ")).toMatch(/x1 has no gender/)
    expect(res.suggestions[0].lines.flatMap((l) => l.playerIds)).not.toContain("x1")
  })
})

describe("single line (best hold / best break)", () => {
  it("picks the strongest 4 from the roster", () => {
    const model = buildModel(groupedPairs(ROSTER12, [G2], 6))
    const res = suggestLines(
      players12,
      model,
      { lineSizes: [4], playersPerSide: 4, genderRatio: true },
      { individual: 1, pair: 1, balance: 0 }
    )
    expect(sorted(res.suggestions[0].lines[0].playerIds)).toEqual(sorted(G2))
    expect(res.suggestions[0].benched).toHaveLength(8)
  })
})

describe("core groups", () => {
  it("finds non-overlapping groups with strong, well-sampled chemistry", () => {
    const model = buildModel(groupedPairs(ROSTER12, [G1, G2, G3], 5))
    const groups = findCoreGroups(ROSTER12, model.pair, { minPoints: 5, maxSize: 4 })
    expect(groups.map((g) => sorted(g.playerIds).join()).sort()).toEqual(
      [sorted(G1).join(), sorted(G2).join(), sorted(G3).join()].sort()
    )
    const triples = findCoreGroups(ROSTER12, model.pair, { minPoints: 5, maxSize: 3 })
    expect(triples.every((g) => g.playerIds.length === 3)).toBe(true)
    const used = triples.flatMap((g) => g.playerIds)
    expect(new Set(used).size).toBe(used.length)
  })

  it("ignores pairs below the minimum points", () => {
    const model = buildModel(groupedPairs(ROSTER12, [G1], 5), {}, 3)
    expect(findCoreGroups(ROSTER12, model.pair, { minPoints: 5 })).toEqual([])
  })
})

describe("search matches exact", () => {
  it("heuristic search reaches the exact optimum on a noisy 4v4 instance", () => {
    let seed = 7
    const rand = () => {
      seed = (seed * 16807) % 2147483647
      return seed / 2147483647
    }
    const pairs: [string, string, number][] = []
    for (let i = 0; i < ROSTER12.length; i++)
      for (let j = i + 1; j < ROSTER12.length; j++) pairs.push([ROSTER12[i], ROSTER12[j], rand() * 10 - 5])
    const individual = Object.fromEntries(ROSTER12.map((id) => [id, rand() * 4 - 2]))
    const model = buildModel(pairs, individual)
    const exact = suggestLines(players12, model, c4v4)
    const search = suggestLines(players12, model, c4v4, undefined, {
      maxExactNodes: 1,
      maxRestarts: 250,
      timeBudgetMs: 5000,
    })
    expect(exact.suggestions[0].method).toBe("exact")
    expect(search.suggestions[0].method).toBe("search")
    expect(search.suggestions[0].total).toBeCloseTo(exact.suggestions[0].total, 9)
  })
})

describe("7v7 pools", () => {
  const P1 = ["a1", "a2", "a3", "a4", "b1", "b2", "b3", "b4"]
  const P2 = ["a5", "a6", "a7", "a8", "b5", "b6", "b7", "b8"]
  const P3 = ["a9", "a10", "a11", "a12", "b9", "b10", "b11", "b12"]
  const all = [...P1, ...P2, ...P3]
  const players = all.map((id) => player(id, id.startsWith("a") ? "FMP" : "MMP"))
  const c7: LineConstraints = {
    lineSizes: lineSizesFromDividers([8, 16], 24),
    playersPerSide: 7,
    genderRatio: true,
  }

  it("lineSizesFromDividers matches the team presets", () => {
    expect(lineSizesFromDividers([8, 16], 24)).toEqual([8, 8, 8])
    expect(lineSizesFromDividers([10, 17], 24)).toEqual([10, 7, 7])
    expect(lineSizesFromDividers([4, 8], 12)).toEqual([4, 4, 4])
  })

  it("finds the three obvious pools quickly (4 FMP + 4 MMP each)", () => {
    const model = buildModel(groupedPairs(all, [P1, P2, P3], 4))
    const t0 = Date.now()
    const res = suggestLines(players, model, c7)
    const elapsed = Date.now() - t0
    expect(elapsed).toBeLessThan(1000)
    const best = res.suggestions[0]
    expect(best.method).toBe("search")
    expect(best.lines.map((l) => sorted(l.playerIds).join()).sort()).toEqual(
      [sorted(P1).join(), sorted(P2).join(), sorted(P3).join()].sort()
    )
    best.lines.forEach((l) => expect([l.fmp, l.mmp]).toEqual([4, 4]))
  })

  it("finds the best pool of 9 for a single offensive line", () => {
    const strong = ["a1", "a2", "a3", "a4", "a5", "b1", "b2", "b3", "b4"]
    const model = buildModel(groupedPairs(all, [strong], 6))
    const res = suggestLines(
      players,
      model,
      { lineSizes: [9], playersPerSide: 7, genderRatio: true },
      { individual: 1, pair: 1, balance: 0 }
    )
    expect(sorted(res.suggestions[0].lines[0].playerIds)).toEqual(sorted(strong))
  })

  it("copes with a short roster (20 players, mixed)", () => {
    const model = buildModel(groupedPairs(all, [P1, P2, P3], 4))
    const res = suggestLines(players.slice(0, 20), model, c7)
    expect(res.error).toBeUndefined()
    expect(res.suggestions.length).toBeGreaterThan(0)
    expect(res.suggestions[0].lines.flatMap((l) => l.playerIds)).toHaveLength(20)
  })
})

describe("keep apart", () => {
  const model = buildModel(groupedPairs(ROSTER12, [G1, G2, G3], 5))

  it("never puts kept-apart players on the same line (exact)", () => {
    // f1 and f2 are the strongest pair in G1; forbidding them together must change the answer
    const res = suggestLines(players12, model, { ...c4v4, apart: [["f1", "f2"]] })
    expect(res.suggestions.length).toBeGreaterThan(0)
    res.suggestions.forEach((s) => {
      expect(s.lines.some((l) => l.playerIds.includes("f1") && l.playerIds.includes("f2"))).toBe(false)
    })
  })

  it("spreads three stars across three pools (search)", () => {
    const P = (prefix: string) => Array.from({ length: 8 }, (_, i) => `${prefix}${i + 1}`)
    const all = [...P("a"), ...P("b"), ...P("c")]
    const players = all.map((id) => player(id, id.startsWith("a") ? "FMP" : id.startsWith("b") ? "MMP" : id < "c5" ? "FMP" : "MMP"))
    // a1, a2, a3 form the strongest trio, but must be kept apart
    const pairs: [string, string, number][] = []
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) pairs.push([all[i], all[j], 0])
    const stars = ["a1", "a2", "a3"]
    stars.forEach((x, i) => stars.slice(i + 1).forEach((y) => pairs.push([x, y, 8])))
    const res = suggestLines(
      players,
      buildModel(pairs),
      { lineSizes: [8, 8, 8], playersPerSide: 7, genderRatio: false, apart: [stars] }
    )
    expect(res.suggestions.length).toBeGreaterThan(0)
    res.suggestions.forEach((s) => {
      const lineOf = stars.map((id) => s.lines.findIndex((l) => l.playerIds.includes(id)))
      expect(new Set(lineOf).size).toBe(3)
    })
  })

  it("reports an error when players are both locked together and kept apart", () => {
    const res = suggestLines(players12, model, { ...c4v4, together: [["f1", "f3"]], apart: [["f1", "f3"]] })
    expect(res.error).toBeDefined()
  })
})
