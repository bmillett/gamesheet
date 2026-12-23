/**
 * lib/utils/line-optimizer.ts
 *
 * Pure solver behind "Suggest lines". Given the available players, chemistry
 * scores (see line-chemistry.ts) and constraints, it returns the top few
 * distinct line sets, each with a score breakdown. Suggestions only: the data
 * is observational (coaching choices, matchups, fatigue are baked in).
 *
 * Score of a line  = wI * mean(individual) + wP * mean(pair lifts)
 * Score of a set   = size-weighted mean of its line scores
 *                    - wB * (best line score - worst line score)
 * Pairs with fewer than minPoints together count as 0 (neutral), so thin data
 * never pulls a line up or down.
 *
 * "Lines" are slots with a capacity. 4v4: 3 lines of 4. 7v7: pools of 7-10 from
 * which 7 are rotated onto the field. A one-line problem ("best hold line") is
 * the same solver with a single line of capacity k.
 *
 * Search:
 *  - Exact enumeration (guaranteed optimum) whenever it fits a node budget:
 *    4v4 with 12-14 players, any single line.
 *  - Otherwise swap-based hill climbing from seeded random restarts, bounded by
 *    a time budget (7v7 pools).
 *
 * Odd numbers are normal: fewer players than spots leaves a line short, more
 * players than spots leaves the weakest-fitting ones out, and if the gender
 * ratio cannot be met by everyone, the solver places as many as it can.
 *
 * TODO(7v7): this is a first version. Revisit how the 7 on the field are chosen
 * from a pool, rotation/fatigue, and how O and D pools are split.
 */

import type { PairScore } from "@/lib/utils/line-chemistry"

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface OptimizerPlayer {
  id: string
  name: string
  /** "FMP" | "MMP" | "" */
  gender: string
}

export interface ScoreModel {
  /** Individual score per player id (missing = 0) */
  individual: Map<string, number>
  /** Symmetric pair scores from computePairScores */
  pair: Map<string, Map<string, PairScore>>
  /** Pairs with fewer points together than this are treated as 0 */
  minPoints: number
}

export interface Weights {
  individual: number
  pair: number
  balance: number
}

export const DEFAULT_WEIGHTS: Weights = { individual: 1, pair: 1, balance: 1 }

export interface LineConstraints {
  /** Capacity of each line, e.g. [4, 4, 4] (4v4) or [8, 8, 8] (7v7 pools) */
  lineSizes: number[]
  /** 4 or 7 */
  playersPerSide: number
  genderRatio: boolean
  /** Players that must not be placed (injured, away, ...) */
  unavailable?: string[]
  /** Player id -> line index (0-based) the player must be on */
  pins?: Record<string, number>
  /** Groups of player ids that must share a line (line not fixed) */
  together?: string[][]
  /** Groups of player ids that must be on different lines (e.g. spread the strongest players) */
  apart?: string[][]
}

export interface SolveOptions {
  /** Number of suggestions to return (default 5) */
  topN?: number
  /** Suggestions must differ from each other by at least this many players' placement (default 3: more than one swap) */
  minDifference?: number
  /** Time budget for the heuristic search, ms (default 300) */
  timeBudgetMs?: number
  /** Restart cap for the heuristic search (default 250) */
  maxRestarts?: number
  /** Seed for the heuristic search (default 1) */
  seed?: number
  /** Node budget for exact enumeration before falling back to search (default 600000) */
  maxExactNodes?: number
}

export interface PairDetail {
  a: string
  b: string
  lift: number
  together: number
}

export interface LineBreakdown {
  playerIds: string[]
  /** Mean individual score of the line */
  individual: number
  /** Mean pair lift of the line (pairs below minPoints count as 0) */
  pair: number
  /** wI * individual + wP * pair */
  score: number
  fmp: number
  mmp: number
  /** Pairs with enough data to count, out of all pairs on the line */
  pairsWithData: number
  pairsTotal: number
  /** Best pairs on the line with data */
  topPairs: PairDetail[]
}

export interface Suggestion {
  lines: LineBreakdown[]
  /** Available players not placed on any line */
  benched: string[]
  /** Weighted contributions; total = individual + pair - balancePenalty */
  individual: number
  pair: number
  balancePenalty: number
  total: number
  /** "exact" is a guaranteed optimum for the constraints; "search" is a good local optimum */
  method: "exact" | "search"
  warnings: string[]
}

export interface SolveResult {
  suggestions: Suggestion[]
  /** Notes that apply to the whole request (short lines, players left out, ...) */
  warnings: string[]
  error?: string
}

export interface CoreGroup {
  playerIds: string[]
  /** Mean of the pair lifts inside the group */
  meanLift: number
  /** Fewest points together among the group's pairs */
  minTogether: number
  pairs: PairDetail[]
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Line capacities from divider positions, e.g. [8, 16] with 24 slots -> [8, 8, 8] */
export function lineSizesFromDividers(dividers: number[], totalSlots: number): number[] {
  const cuts = [0, ...[...dividers].sort((a, b) => a - b), totalSlots]
  const sizes: number[] = []
  for (let i = 1; i < cuts.length; i++) if (cuts[i] > cuts[i - 1]) sizes.push(cuts[i] - cuts[i - 1])
  return sizes
}

/**
 * Whether a group of players can share one line under the gender ratio.
 * 4v4 ratio: at most 2 FMP and 2 MMP. 7v7 pools are checked as a whole, so any group fits.
 */
export function groupFitsRatio(
  ids: string[],
  genders: Map<string, string>,
  playersPerSide: number,
  genderRatio: boolean
): boolean {
  if (!genderRatio || playersPerSide !== 4) return true
  let f = 0
  let m = 0
  for (const id of ids) {
    const g = genders.get(id)
    if (g === "FMP") f++
    else if (g === "MMP") m++
    else return false
  }
  return f <= 2 && m <= 2
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---------------------------------------------------------------------------
// Core groups ("obvious chemistry wins")
// ---------------------------------------------------------------------------

/**
 * Greedy, non-overlapping groups of 2..maxSize players whose every pair has a
 * positive lift on at least minPoints shared points. Ranked by mean lift.
 */
export function findCoreGroups(
  playerIds: string[],
  pair: Map<string, Map<string, PairScore>>,
  opts: {
    minPoints: number
    maxSize?: number
    maxGroups?: number
    /** Reject a candidate group (e.g. gender ratio) */
    allowed?: (ids: string[]) => boolean
  }
): CoreGroup[] {
  const maxSize = opts.maxSize ?? 3
  const maxGroups = opts.maxGroups ?? 6
  const allowed = opts.allowed ?? (() => true)

  const get = (a: string, b: string): PairDetail | null => {
    const ps = pair.get(a)?.get(b) ?? pair.get(b)?.get(a)
    if (!ps || ps.lift == null || ps.lift <= 0 || ps.together < opts.minPoints) return null
    return { a, b, lift: ps.lift, together: ps.together }
  }

  const all: PairDetail[] = []
  for (let i = 0; i < playerIds.length; i++) {
    for (let j = i + 1; j < playerIds.length; j++) {
      const d = get(playerIds[i], playerIds[j])
      if (d) all.push(d)
    }
  }
  all.sort((x, y) => y.lift - x.lift)

  const used = new Set<string>()
  const groups: CoreGroup[] = []
  for (const seed of all) {
    if (used.has(seed.a) || used.has(seed.b)) continue
    const members = [seed.a, seed.b]
    if (!allowed(members)) continue
    let pairs: PairDetail[] = [seed]
    while (members.length < maxSize) {
      let best: { id: string; added: PairDetail[]; mean: number } | null = null
      for (const c of playerIds) {
        if (used.has(c) || members.includes(c)) continue
        const added: PairDetail[] = []
        for (const m of members) {
          const d = get(m, c)
          if (!d) break
          added.push(d)
        }
        if (added.length !== members.length) continue
        if (!allowed([...members, c])) continue
        const mean = added.reduce((s, d) => s + d.lift, 0) / added.length
        if (!best || mean > best.mean) best = { id: c, added, mean }
      }
      if (!best) break
      members.push(best.id)
      pairs = [...pairs, ...best.added]
    }
    members.forEach((id) => used.add(id))
    groups.push({
      playerIds: members,
      meanLift: pairs.reduce((s, d) => s + d.lift, 0) / pairs.length,
      minTogether: Math.min(...pairs.map((d) => d.together)),
      pairs,
    })
  }
  groups.sort((x, y) => y.meanLift - x.meanLift)
  return groups.slice(0, maxGroups)
}

// ---------------------------------------------------------------------------
// Internal problem representation
// ---------------------------------------------------------------------------

type RatioMode = "none" | "max2" | "pool"

interface Problem {
  n: number
  ids: string[]
  names: string[]
  /** 0 unknown, 1 FMP, 2 MMP */
  gender: Uint8Array
  ind: Float64Array
  pm: Float64Array
  has: Uint8Array
  togetherPts: Float64Array
  caps: number[]
  L: number
  w: Weights
  ratio: RatioMode
  playersPerSide: number
  /** Unit = a single player or a locked group; moves act on whole units */
  unit: Int32Array
  units: number[][]
  unitPin: number[]
  unitF: number[]
  unitM: number[]
  /** Lines with the same class are interchangeable (same capacity, nothing pinned) */
  classOf: number[]
  anyPins: boolean
  /** Keep-apart group ids each player belongs to */
  apartOf: number[][]
  apartGroups: number
}

function buildProblem(
  players: OptimizerPlayer[],
  model: ScoreModel,
  c: LineConstraints,
  w: Weights
): { p: Problem; warnings: string[] } | { error: string } {
  const warnings: string[] = []
  const unavailable = new Set(c.unavailable ?? [])
  const seen = new Set<string>()
  const elig: OptimizerPlayer[] = []
  for (const pl of players) {
    if (seen.has(pl.id) || unavailable.has(pl.id)) continue
    seen.add(pl.id)
    if (c.genderRatio && pl.gender !== "FMP" && pl.gender !== "MMP") {
      warnings.push(`${pl.name} has no gender set, so they were left out (gender ratio is on).`)
      continue
    }
    elig.push(pl)
  }
  const n = elig.length
  const L = c.lineSizes.length
  if (L === 0 || c.lineSizes.some((s) => s <= 0)) return { error: "No lines to fill." }
  if (n === 0) return { error: "No available players." }

  const index = new Map(elig.map((pl, i) => [pl.id, i]))

  // Locked groups -> units (union-find)
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])))
  for (const g of c.together ?? []) {
    const idx = Array.from(new Set(g.map((id) => index.get(id)).filter((v): v is number => v != null)))
    for (let k = 1; k < idx.length; k++) parent[find(idx[k])] = find(idx[0])
  }
  const rootToUnit = new Map<number, number>()
  const unit = new Int32Array(n)
  const units: number[][] = []
  for (let i = 0; i < n; i++) {
    const r = find(i)
    let u = rootToUnit.get(r)
    if (u === undefined) {
      u = units.length
      rootToUnit.set(r, u)
      units.push([])
    }
    units[u].push(i)
    unit[i] = u
  }

  const gender = new Uint8Array(n)
  elig.forEach((pl, i) => (gender[i] = pl.gender === "FMP" ? 1 : pl.gender === "MMP" ? 2 : 0))
  const unitF = units.map((m) => m.filter((i) => gender[i] === 1).length)
  const unitM = units.map((m) => m.filter((i) => gender[i] === 2).length)

  // Pins
  const unitPin = units.map(() => -1)
  for (const [id, line] of Object.entries(c.pins ?? {})) {
    const i = index.get(id)
    if (i === undefined || line < 0 || line >= L) continue
    const u = unit[i]
    if (unitPin[u] >= 0 && unitPin[u] !== line) {
      return { error: `${elig[i].name} is locked with players who are pinned to different lines.` }
    }
    unitPin[u] = line
  }
  const maxCap = Math.max(...c.lineSizes)
  const pinnedCount = c.lineSizes.map(() => 0)
  for (let u = 0; u < units.length; u++) {
    const size = units[u].length
    if (unitPin[u] >= 0) pinnedCount[unitPin[u]] += size
    else if (size > maxCap) return { error: `A locked group of ${size} players does not fit on any line.` }
  }
  for (let j = 0; j < L; j++) {
    if (pinnedCount[j] > c.lineSizes[j]) {
      return { error: `Line ${j + 1} has ${pinnedCount[j]} pinned players but only ${c.lineSizes[j]} spots.` }
    }
  }

  // Keep-apart groups
  const apartOf: number[][] = elig.map(() => [])
  let apartGroups = 0
  for (const g of c.apart ?? []) {
    const idx = Array.from(new Set(g.map((id) => index.get(id)).filter((v): v is number => v != null)))
    if (idx.length < 2) continue
    for (const i of idx) apartOf[i].push(apartGroups)
    const sharedUnit = idx.find((i, k) => idx.some((j, m) => m !== k && unit[j] === unit[i]))
    if (sharedUnit !== undefined) {
      return { error: `${elig[sharedUnit].name} is locked together with a player who must be kept apart from them.` }
    }
    const pinLines = idx.map((i) => unitPin[unit[i]]).filter((l) => l >= 0)
    if (new Set(pinLines).size < pinLines.length) {
      return { error: "Two players who must be kept apart are pinned to the same line." }
    }
    apartGroups++
  }

  // Scores
  const ind = new Float64Array(n)
  const pm = new Float64Array(n * n)
  const has = new Uint8Array(n * n)
  const togetherPts = new Float64Array(n * n)
  for (let i = 0; i < n; i++) {
    ind[i] = model.individual.get(elig[i].id) ?? 0
    for (let j = 0; j < n; j++) {
      if (i === j) continue
      const ps = model.pair.get(elig[i].id)?.get(elig[j].id) ?? model.pair.get(elig[j].id)?.get(elig[i].id)
      if (ps) togetherPts[i * n + j] = ps.together
      if (ps && ps.lift != null && ps.together >= model.minPoints) {
        pm[i * n + j] = ps.lift
        has[i * n + j] = 1
      }
    }
  }

  const ratio: RatioMode = !c.genderRatio ? "none" : c.playersPerSide === 4 ? "max2" : "pool"
  const pinnedLine = c.lineSizes.map(() => false)
  unitPin.forEach((pin) => {
    if (pin >= 0) pinnedLine[pin] = true
  })
  const classOf = c.lineSizes.map((cap, j) => (pinnedLine[j] ? 1000 + j : cap))

  return {
    p: {
      n,
      ids: elig.map((x) => x.id),
      names: elig.map((x) => x.name),
      gender,
      ind,
      pm,
      has,
      togetherPts,
      caps: c.lineSizes,
      L,
      w,
      ratio,
      playersPerSide: c.playersPerSide,
      unit,
      units,
      unitPin,
      unitF,
      unitM,
      classOf,
      anyPins: pinnedLine.some(Boolean),
      apartOf,
      apartGroups,
    },
    warnings,
  }
}

/** Gender rule for a finished line */
function lineGenderOk(p: Problem, count: number, f: number, m: number): boolean {
  if (p.ratio === "max2") return f <= 2 && m <= 2
  if (p.ratio === "pool") {
    // A pool must be able to field both ratios (4/3 and 3/4) once it has 8+; a pool of 7 needs 3+ of each
    const need = count >= 8 ? 4 : count === 7 ? 3 : 0
    return f >= need && m >= need
  }
  return true
}

function scoreLines(p: Problem, lines: number[][]): number {
  const { ind, pm, n, w } = p
  let total = 0
  let sInd = 0
  let sPair = 0
  let lo = Infinity
  let hi = -Infinity
  let nonEmpty = 0
  for (const line of lines) {
    const k = line.length
    if (k === 0) continue
    let si = 0
    let sp = 0
    for (let a = 0; a < k; a++) {
      si += ind[line[a]]
      for (let b = a + 1; b < k; b++) sp += pm[line[a] * n + line[b]]
    }
    const pairMean = k > 1 ? sp / ((k * (k - 1)) / 2) : 0
    total += k
    sInd += si
    sPair += k * pairMean
    const s = w.individual * (si / k) + w.pair * pairMean
    if (s < lo) lo = s
    if (s > hi) hi = s
    nonEmpty++
  }
  if (total === 0) return -Infinity
  let v = (w.individual * sInd + w.pair * sPair) / total
  if (nonEmpty > 1) v -= w.balance * (hi - lo)
  return v
}

interface Cand {
  score: number
  lines: number[][]
}

function canonicalKey(p: Problem, lines: number[][]): string {
  return lines
    .map((l, j) => `${p.classOf[j]}:${l.slice().sort((a, b) => a - b).join(",")}`)
    .sort()
    .join("|")
}

/** Keeps roughly the best `cap` distinct candidates */
class Store {
  items: Cand[] = []
  private threshold = -Infinity
  constructor(private cap: number, private p: Problem) {}

  offer(score: number, lines: number[][]) {
    if (score < this.threshold) return
    this.items.push({ score, lines: lines.map((l) => l.slice()) })
    if (this.items.length >= this.cap * 2) this.trim()
  }

  private trim() {
    const best = new Map<string, Cand>()
    for (const c of this.items) {
      const k = canonicalKey(this.p, c.lines)
      const prev = best.get(k)
      if (!prev || c.score > prev.score) best.set(k, c)
    }
    this.items = Array.from(best.values()).sort((a, b) => b.score - a.score)
    if (this.items.length > this.cap) this.items.length = this.cap
    this.threshold = this.items.length >= this.cap ? this.items[this.cap - 1].score : -Infinity
  }

  finish(): Cand[] {
    this.trim()
    return this.items
  }
}

// ---------------------------------------------------------------------------
// Exact enumeration
// ---------------------------------------------------------------------------

/** Returns false if the node budget was exhausted before the search finished */
function solveExact(p: Problem, T: number, store: Store, maxNodes: number): boolean {
  const { n, L, caps, units, unit, unitPin, gender, classOf } = p
  const lines: number[][] = caps.map(() => [])
  const fc = caps.map(() => 0)
  const mc = caps.map(() => 0)
  const reserved = caps.map(() => 0)
  const unitLine = units.map((_, u) => unitPin[u])
  const totalCap = caps.reduce((s, c) => s + c, 0)
  const benchAllowed = n - T
  let benchUsed = 0
  let placed = 0
  let nodes = 0
  let aborted = false

  units.forEach((m, u) => {
    if (unitPin[u] >= 0) reserved[unitPin[u]] += m.length
  })

  const rec = (i: number) => {
    if (aborted) return
    if (++nodes > maxNodes) {
      aborted = true
      return
    }
    if (i === n) {
      if (benchUsed !== benchAllowed) return
      for (let j = 0; j < L; j++) if (!lineGenderOk(p, lines[j].length, fc[j], mc[j])) return
      store.offer(scoreLines(p, lines), lines)
      return
    }
    const remaining = n - i
    const benchLeft = benchAllowed - benchUsed
    if (benchLeft > remaining) return
    if (remaining - benchLeft > totalCap - placed) return

    const u = unit[i]
    const size = units[u].length
    const g = gender[i]
    const assigned = unitLine[u]

    for (let j = 0; j < L; j++) {
      if (assigned >= 0 && j !== assigned) continue
      const len = lines[j].length
      if (assigned >= 0) {
        // Line space was reserved for this unit's members
      } else if (len + reserved[j] + size > caps[j]) {
        continue
      }
      if (p.ratio === "max2" && (g === 1 ? fc[j] >= 2 : mc[j] >= 2)) continue
      if (p.apartGroups > 0 && p.apartOf[i].some((a) => lines[j].some((k) => p.apartOf[k].includes(a)))) continue
      // Interchangeable empty lines: only fill the first one
      if (len === 0 && assigned < 0) {
        let blocked = false
        for (let k = 0; k < j; k++) {
          if (classOf[k] === classOf[j] && lines[k].length === 0 && reserved[k] === 0) {
            blocked = true
            break
          }
        }
        if (blocked) continue
      }

      lines[j].push(i)
      if (g === 1) fc[j]++
      else if (g === 2) mc[j]++
      placed++
      let setLine = false
      if (assigned < 0) {
        if (size > 1) {
          unitLine[u] = j
          setLine = true
          reserved[j] += size - 1
        }
      } else {
        reserved[j]--
      }

      rec(i + 1)

      if (assigned < 0) {
        if (setLine) {
          unitLine[u] = -1
          reserved[j] -= size - 1
        }
      } else {
        reserved[j]++
      }
      placed--
      if (g === 1) fc[j]--
      else if (g === 2) mc[j]--
      lines[j].pop()
    }

    // Leave this player out (never for pinned players or locked groups)
    if (assigned < 0 && size === 1 && benchUsed < benchAllowed) {
      benchUsed++
      rec(i + 1)
      benchUsed--
    }
  }

  rec(0)
  return !aborted
}

// ---------------------------------------------------------------------------
// Heuristic search (swap-based hill climbing with random restarts)
// ---------------------------------------------------------------------------

function solveSearch(
  p: Problem,
  T: number,
  store: Store,
  rng: () => number,
  deadline: number,
  maxRestarts: number
): boolean {
  const { L, caps, units, unitPin, unitF, unitM } = p
  const U = units.length
  const size = units.map((m) => m.length)
  const movable: number[] = []
  for (let u = 0; u < U; u++) if (unitPin[u] < 0) movable.push(u)

  const shuffle = <A,>(arr: A[]): A[] => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      const t = arr[i]
      arr[i] = arr[j]
      arr[j] = t
    }
    return arr
  }

  const buildLines = (assign: Int16Array): number[][] => {
    const lines: number[][] = caps.map(() => [])
    for (let u = 0; u < U; u++) if (assign[u] >= 0) for (const i of units[u]) lines[assign[u]].push(i)
    return lines
  }

  const G = p.apartGroups
  const feasible = (assign: Int16Array): boolean => {
    const cnt = caps.map(() => 0)
    const f = caps.map(() => 0)
    const m = caps.map(() => 0)
    const gc = new Int16Array(L * Math.max(G, 1))
    for (let u = 0; u < U; u++) {
      const j = assign[u]
      if (j < 0) continue
      cnt[j] += size[u]
      f[j] += unitF[u]
      m[j] += unitM[u]
      if (G > 0) {
        for (const i of units[u]) for (const a of p.apartOf[i]) if (++gc[j * G + a] > 1) return false
      }
    }
    for (let j = 0; j < L; j++) {
      if (cnt[j] > caps[j]) return false
      if (!lineGenderOk(p, cnt[j], f[j], m[j])) return false
    }
    return true
  }

  const randomStart = (): Int16Array | null => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const assign = new Int16Array(U).fill(-1)
      const cnt = caps.map(() => 0)
      const f = caps.map(() => 0)
      const m = caps.map(() => 0)
      let placed = 0
      const gcnt = new Int16Array(L * Math.max(G, 1))
      const put = (u: number, j: number) => {
        assign[u] = j
        cnt[j] += size[u]
        f[j] += unitF[u]
        m[j] += unitM[u]
        placed += size[u]
        if (G > 0) for (const i of units[u]) for (const a of p.apartOf[i]) gcnt[j * G + a]++
      }
      const fits = (u: number, j: number) => {
        if (cnt[j] + size[u] > caps[j] || placed + size[u] > T) return false
        if (G > 0 && units[u].some((i) => p.apartOf[i].some((a) => gcnt[j * G + a] > 0))) return false
        if (p.ratio === "max2" && (f[j] + unitF[u] > 2 || m[j] + unitM[u] > 2)) return false
        return true
      }
      for (let u = 0; u < U; u++) if (unitPin[u] >= 0) put(u, unitPin[u])

      const pool = shuffle(movable.slice())
      if (p.ratio === "pool") {
        // Seed each line with the minimum of each gender so every pool can field either ratio
        for (let j = 0; j < L; j++) {
          const need = caps[j] >= 8 ? 4 : caps[j] === 7 ? 3 : 0
          for (const want of [1, 2]) {
            for (const u of pool) {
              if ((want === 1 ? f[j] : m[j]) >= need) break
              if (assign[u] >= 0 || size[u] !== 1 || (want === 1 ? unitF[u] : unitM[u]) === 0) continue
              if (fits(u, j)) put(u, j)
            }
          }
        }
      }
      // Locked groups first (they are the hardest to place), then singles
      pool.sort((a, b) => size[b] - size[a])
      for (const u of pool) {
        if (assign[u] >= 0) continue
        for (const j of shuffle(caps.map((_, k) => k))) {
          if (fits(u, j)) {
            put(u, j)
            break
          }
        }
      }
      if (placed === T && feasible(assign)) return assign
    }
    return null
  }

  // Per-line aggregates so a move only re-scores the (at most two) lines it touches
  interface Agg {
    k: number
    si: number
    sp: number
  }
  const aggOf = (mem: number[]): Agg => {
    let si = 0
    let sp = 0
    for (let a = 0; a < mem.length; a++) {
      si += p.ind[mem[a]]
      for (let b = a + 1; b < mem.length; b++) sp += p.pm[mem[a] * p.n + mem[b]]
    }
    return { k: mem.length, si, sp }
  }
  const scoreAggs = (aggs: Agg[]): number => {
    const { w } = p
    let total = 0
    let sInd = 0
    let sPair = 0
    let lo = Infinity
    let hi = -Infinity
    let nonEmpty = 0
    for (const g of aggs) {
      if (g.k === 0) continue
      const pairMean = g.k > 1 ? g.sp / ((g.k * (g.k - 1)) / 2) : 0
      total += g.k
      sInd += g.si
      sPair += g.k * pairMean
      const s = w.individual * (g.si / g.k) + w.pair * pairMean
      if (s < lo) lo = s
      if (s > hi) hi = s
      nonEmpty++
    }
    if (total === 0) return -Infinity
    let v = (w.individual * sInd + w.pair * sPair) / total
    if (nonEmpty > 1) v -= w.balance * (hi - lo)
    return v
  }
  /** Capacity, gender and keep-apart rules for one line */
  const lineOk = (j: number, mem: number[]): boolean => {
    if (mem.length > caps[j]) return false
    let f = 0
    let m = 0
    for (const i of mem) {
      if (p.gender[i] === 1) f++
      else if (p.gender[i] === 2) m++
    }
    if (!lineGenderOk(p, mem.length, f, m)) return false
    if (G > 0) {
      for (let a = 0; a < mem.length; a++)
        for (let b = a + 1; b < mem.length; b++)
          if (p.apartOf[mem[a]].some((g) => p.apartOf[mem[b]].includes(g))) return false
    }
    return true
  }

  const climb = (assign: Int16Array): number => {
    const lines = buildLines(assign)
    const aggs = lines.map(aggOf)
    let cur = scoreAggs(aggs)
    const without = (mem: number[], u: number) => mem.filter((i) => p.unit[i] !== u)

    /** Rotate three equal-size units across three different lines; escapes optima that no single swap can leave */
    const tryCycles = (): boolean => {
      const placed = movable.filter((u) => assign[u] >= 0)
      for (let x = 0; x < placed.length; x++) {
        for (let y = x + 1; y < placed.length; y++) {
          for (let z = y + 1; z < placed.length; z++) {
            const trio = [placed[x], placed[y], placed[z]]
            const ls = trio.map((u) => assign[u])
            if (ls[0] === ls[1] || ls[1] === ls[2] || ls[0] === ls[2]) continue
            if (size[trio[0]] !== size[trio[1]] || size[trio[1]] !== size[trio[2]]) continue
            for (const shift of [1, 2]) {
              // unit t moves to the line of unit (t + shift) % 3
              const newLines = trio.map((u, t) => without(lines[ls[t]], u).concat(units[trio[(t + 3 - shift) % 3]]))
              if (!newLines.every((mem, t) => lineOk(ls[t], mem))) continue
              const trial = aggs.slice()
              newLines.forEach((mem, t) => (trial[ls[t]] = aggOf(mem)))
              const s = scoreAggs(trial)
              if (s > cur + 1e-12) {
                trio.forEach((u, t) => (assign[u] = ls[(t + shift) % 3]))
                newLines.forEach((mem, t) => {
                  lines[ls[t]] = mem
                  aggs[ls[t]] = trial[ls[t]]
                })
                cur = s
                return true
              }
            }
          }
        }
      }
      return false
    }


    let improved = true
    while (improved) {
      improved = false
      const order = shuffle(movable.slice())
      for (let x = 0; x < order.length; x++) {
        const a = order[x]
        // Relocate to another line with room
        for (let j = 0; j < L; j++) {
          const la = assign[a]
          if (la < 0 || la === j) continue
          const newLa = without(lines[la], a)
          const newLj = lines[j].concat(units[a])
          if (!lineOk(la, newLa) || !lineOk(j, newLj)) continue
          const trial = aggs.slice()
          trial[la] = aggOf(newLa)
          trial[j] = aggOf(newLj)
          const s = scoreAggs(trial)
          if (s > cur + 1e-12) {
            assign[a] = j
            lines[la] = newLa
            lines[j] = newLj
            aggs[la] = trial[la]
            aggs[j] = trial[j]
            cur = s
            improved = true
          }
        }
        // Swap with another unit of the same size (including benched ones)
        for (let y = x + 1; y < order.length; y++) {
          const b = order[y]
          const la = assign[a]
          const lb = assign[b]
          if (size[a] !== size[b] || la === lb) continue
          const newLa = la >= 0 ? without(lines[la], a).concat(units[b]) : null
          const newLb = lb >= 0 ? without(lines[lb], b).concat(units[a]) : null
          if ((newLa && !lineOk(la, newLa)) || (newLb && !lineOk(lb, newLb))) continue
          const trial = aggs.slice()
          if (newLa) trial[la] = aggOf(newLa)
          if (newLb) trial[lb] = aggOf(newLb)
          const s = scoreAggs(trial)
          if (s > cur + 1e-12) {
            assign[a] = lb
            assign[b] = la
            if (newLa) {
              lines[la] = newLa
              aggs[la] = trial[la]
            }
            if (newLb) {
              lines[lb] = newLb
              aggs[lb] = trial[lb]
            }
            cur = s
            improved = true
          }
        }
      }
      if (!improved && tryCycles()) improved = true
    }
    return cur
  }


  /** Random feasible swaps of equal-size units, to escape a local optimum */
  const kick = (assign: Int16Array, swaps: number) => {
    let done = 0
    for (let attempt = 0; attempt < 30 && done < swaps && movable.length > 1; attempt++) {
      const a = movable[Math.floor(rng() * movable.length)]
      const b = movable[Math.floor(rng() * movable.length)]
      if (a === b || size[a] !== size[b] || assign[a] === assign[b]) continue
      const ta = assign[a]
      assign[a] = assign[b]
      assign[b] = ta
      if (feasible(assign)) {
        done++
      } else {
        assign[b] = assign[a]
        assign[a] = ta
      }
    }
  }

  // Iterated local search: each restart climbs, then repeatedly kicks and re-climbs
  const KICKS_PER_RESTART = 25
  let found = false
  for (let r = 0; r < maxRestarts && (r === 0 || Date.now() < deadline); r++) {
    const start = randomStart()
    if (!start) break
    let best = start
    let bestScore = climb(best)
    store.offer(bestScore, buildLines(best))
    found = true
    for (let k = 0; k < KICKS_PER_RESTART && Date.now() < deadline; k++) {
      const cand = best.slice()
      kick(cand, 2)
      const s = climb(cand)
      store.offer(s, buildLines(cand))
      if (s >= bestScore - 1e-12) {
        best = cand
        bestScore = s
      }
    }
  }
  return found
}

// ---------------------------------------------------------------------------
// Result building
// ---------------------------------------------------------------------------

/** Players whose placement differs, minimised over relabelling of interchangeable lines */
function placementDifference(p: Problem, a: Cand, b: Cand): number {
  const posOf = (c: Cand) => {
    const pos = new Int16Array(p.n).fill(-1)
    c.lines.forEach((l, j) => l.forEach((i) => (pos[i] = j)))
    return pos
  }
  const pa = posOf(a)
  const pb = posOf(b)
  const perms: number[][] = []
  const permute = (cur: number[], rest: number[]) => {
    if (rest.length === 0) {
      perms.push(cur)
      return
    }
    rest.forEach((r, k) => permute([...cur, r], [...rest.slice(0, k), ...rest.slice(k + 1)]))
  }
  if (p.L <= 5) permute([], Array.from({ length: p.L }, (_, j) => j))
  else perms.push(Array.from({ length: p.L }, (_, j) => j))

  let best = Infinity
  for (const perm of perms) {
    if (perm.some((target, j) => p.classOf[j] !== p.classOf[target])) continue
    let d = 0
    for (let i = 0; i < p.n; i++) {
      const mapped = pb[i] < 0 ? -1 : perm[pb[i]]
      if (pa[i] !== mapped) d++
    }
    if (d < best) best = d
  }
  return best === Infinity ? p.n : best
}

function buildSuggestion(p: Problem, cand: Cand, method: "exact" | "search"): Suggestion {
  const { ind, pm, has, togetherPts, n, w } = p
  const details = cand.lines.map((mem, j) => {
    const k = mem.length
    let si = 0
    let sp = 0
    let withData = 0
    let f = 0
    let m = 0
    const pairs: PairDetail[] = []
    for (let a = 0; a < k; a++) {
      si += ind[mem[a]]
      if (p.gender[mem[a]] === 1) f++
      else if (p.gender[mem[a]] === 2) m++
      for (let b = a + 1; b < k; b++) {
        const idx = mem[a] * n + mem[b]
        sp += pm[idx]
        if (has[idx]) {
          withData++
          pairs.push({ a: p.ids[mem[a]], b: p.ids[mem[b]], lift: pm[idx], together: togetherPts[idx] })
        }
      }
    }
    const individual = k > 0 ? si / k : 0
    const pairMean = k > 1 ? sp / ((k * (k - 1)) / 2) : 0
    pairs.sort((x, y) => y.lift - x.lift)
    const breakdown: LineBreakdown = {
      playerIds: mem.map((i) => p.ids[i]),
      individual,
      pair: pairMean,
      score: w.individual * individual + w.pair * pairMean,
      fmp: f,
      mmp: m,
      pairsWithData: withData,
      pairsTotal: (k * (k - 1)) / 2,
      topPairs: pairs.slice(0, 2),
    }
    return { j, k, breakdown }
  })

  const nonEmpty = details.filter((d) => d.k > 0)
  const totalK = nonEmpty.reduce((s, d) => s + d.k, 0)
  const meanInd = totalK > 0 ? nonEmpty.reduce((s, d) => s + d.k * d.breakdown.individual, 0) / totalK : 0
  const meanPair = totalK > 0 ? nonEmpty.reduce((s, d) => s + d.k * d.breakdown.pair, 0) / totalK : 0
  const scores = nonEmpty.map((d) => d.breakdown.score)
  const penalty = scores.length > 1 ? w.balance * (Math.max(...scores) - Math.min(...scores)) : 0

  // Without pins the line order is arbitrary, so show the strongest line first
  const ordered = p.anyPins ? details : [...details].sort((x, y) => y.breakdown.score - x.breakdown.score)

  const placed = new Set(cand.lines.flat())
  const warnings: string[] = []
  ordered.forEach((d, pos) => {
    const label = `Line ${pos + 1}`
    if (d.k === 0) warnings.push(`${label} is empty.`)
    else if (d.k < p.playersPerSide) warnings.push(`${label} has only ${d.k} players (needs ${p.playersPerSide}).`)
  })

  return {
    lines: ordered.map((d) => d.breakdown),
    benched: p.ids.filter((_, i) => !placed.has(i)),
    individual: w.individual * meanInd,
    pair: w.pair * meanPair,
    balancePenalty: penalty,
    total: w.individual * meanInd + w.pair * meanPair - penalty,
    method,
    warnings,
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function suggestLines(
  players: OptimizerPlayer[],
  model: ScoreModel,
  constraints: LineConstraints,
  weights: Weights = DEFAULT_WEIGHTS,
  options: SolveOptions = {}
): SolveResult {
  const built = buildProblem(players, model, constraints, weights)
  if ("error" in built) return { suggestions: [], warnings: [], error: built.error }
  const { p, warnings } = built

  const topN = options.topN ?? 5
  const minDiff = options.minDifference ?? 3
  const totalCap = p.caps.reduce((s, c) => s + c, 0)
  const maxT = Math.min(p.n, totalCap)

  if (p.n < totalCap) {
    warnings.push(`${p.n} players for ${totalCap} spots: ${totalCap - p.n} spot${totalCap - p.n === 1 ? "" : "s"} will be empty.`)
  } else if (p.n > totalCap) {
    warnings.push(`${p.n} players for ${totalCap} spots: ${p.n - totalCap} will be left out.`)
  }

  const rng = mulberry32(options.seed ?? 1)
  const deadline = Date.now() + (options.timeBudgetMs ?? 300)
  let cands: Cand[] = []
  let method: "exact" | "search" = "exact"
  let usedT = maxT

  // If the constraints cannot be met by everyone, place as many as possible
  for (let T = maxT; T >= Math.max(1, maxT - 4); T--) {
    let store = new Store(3000, p)
    method = "exact"
    if (!solveExact(p, T, store, options.maxExactNodes ?? 600000)) {
      store = new Store(3000, p)
      method = "search"
      solveSearch(p, T, store, rng, deadline, options.maxRestarts ?? 250)
    }
    cands = store.finish()
    if (cands.length > 0) {
      usedT = T
      break
    }
  }

  if (cands.length === 0) {
    return { suggestions: [], warnings, error: "No valid arrangement found for these constraints." }
  }
  if (usedT < maxT) {
    warnings.push(
      `Only ${usedT} of ${maxT} players could be placed within the constraints, so ${maxT - usedT} more ${maxT - usedT === 1 ? "is" : "are"} left out.`
    )
  }

  const picked: Cand[] = []
  for (const c of cands) {
    if (picked.every((s) => placementDifference(p, c, s) >= minDiff)) picked.push(c)
    if (picked.length >= topN) break
  }

  return { suggestions: picked.map((c) => buildSuggestion(p, c, method)), warnings }
}
