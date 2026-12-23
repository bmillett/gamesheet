/**
 * lib/utils/line-chemistry.ts
 *
 * For a chosen player, measures how the team performs on points where each
 * line-mate is also on the field ("together") vs. points where the chosen
 * player plays without that line-mate ("apart").
 *
 * Headline numbers are indexes "per 10 points" so they are comparable between
 * pairs that have played different amounts together, and are shrunk toward 0
 * when either the together or apart sample is small.
 */

import type { GameSheetPoint, GameSheetRow } from "@/types/types"
import { getPointOutcome, type PointOutcome } from "@/lib/utils/point-outcome"

/** "self" counts only the chosen player's actions; "line" counts everyone on the field. */
export type ChemistryScope = "self" | "line"

/**
 * Shrinkage strength: a lift based on m points is scaled by m / (m + K).
 * Win/lose based metrics are much noisier than action counts, so they get a larger K.
 */
export const SHRINKAGE_K = {
  net: 10,
  outcome: 25,
  hold: 25,
  break: 25,
} as const
export type ShrinkageMetric = keyof typeof SHRINKAGE_K

export type SmoothingLevel = "off" | "light" | "standard" | "heavy"
/** Multiplier applied to each metric's base K */
export const SMOOTHING_MULTIPLIER: Record<SmoothingLevel, number> = {
  off: 0,
  light: 0.5,
  standard: 1,
  heavy: 2,
}

/** Suggests a smoothing level from how many games are included: less data, more skepticism */
export function suggestSmoothing(gameCount: number): SmoothingLevel {
  if (gameCount < 4) return "heavy"
  if (gameCount < 10) return "standard"
  return "light"
}
/** Indexes are expressed per this many points (roughly a game's worth). */
export const INDEX_POINTS = 10

export interface ChemistryBucket {
  points: number
  /** Goals + assists + D-blocks */
  pos: number
  /** Throwaways + drops */
  neg: number
  /** Scored points that started on offense, and how many we held */
  offPoints: number
  holds: number
  /** Scored points that started on defense, and how many we broke */
  defPoints: number
  breaks: number
  /** Scored points (offPoints + defPoints), wins among them, and wins expected from team season rates */
  scored: number
  wins: number
  expectedWins: number
}

export interface LineMateChemistry {
  playerId: string
  together: ChemistryBucket
  apart: ChemistryBucket
}

export interface LineChemistryResult {
  total: ChemistryBucket
  mates: LineMateChemistry[]
}

function emptyBucket(): ChemistryBucket {
  return {
    points: 0, pos: 0, neg: 0,
    offPoints: 0, holds: 0, defPoints: 0, breaks: 0,
    scored: 0, wins: 0, expectedWins: 0,
  }
}

function subtract(a: ChemistryBucket, b: ChemistryBucket): ChemistryBucket {
  return {
    points: a.points - b.points,
    pos: a.pos - b.pos,
    neg: a.neg - b.neg,
    offPoints: a.offPoints - b.offPoints,
    holds: a.holds - b.holds,
    defPoints: a.defPoints - b.defPoints,
    breaks: a.breaks - b.breaks,
    scored: a.scored - b.scored,
    wins: a.wins - b.wins,
    expectedWins: a.expectedWins - b.expectedWins,
  }
}

function playerActions(pt: GameSheetPoint, pid: string): { pos: number; neg: number } {
  const ps = pt.playerStats?.[pid]
  const pos =
    (pt.scorer === "us" && pt.goalScorerId === pid ? 1 : 0) +
    (pt.assistPlayerId === pid ? 1 : 0) +
    (ps?.dBlocks || 0)
  const neg = (ps?.throwaways || 0) + (ps?.drops || 0)
  return { pos, neg }
}

export interface TeamRates {
  hold: number
  break: number
}

/** Team-wide hold% (offense starts) and break% (defense starts) across the given sheets */
export function computeTeamRates(sheets: GameSheetRow[]): TeamRates {
  let off = 0, holds = 0, def = 0, breaks = 0
  sheets.forEach((s) =>
    s.sheet_data.points.forEach((_, idx) => {
      const o = getPointOutcome(s.sheet_data, idx)
      if (o === "hold" || o === "broken") { off++; if (o === "hold") holds++ }
      else if (o === "break" || o === "theirHold") { def++; if (o === "break") breaks++ }
    })
  )
  return { hold: off > 0 ? holds / off : 0, break: def > 0 ? breaks / def : 0 }
}

function addPoint(
  bucket: ChemistryBucket,
  actions: { pos: number; neg: number },
  outcome: PointOutcome | null,
  rates: TeamRates
) {
  bucket.points++
  bucket.pos += actions.pos
  bucket.neg += actions.neg
  if (outcome === "hold" || outcome === "broken") {
    bucket.offPoints++
    bucket.scored++
    bucket.expectedWins += rates.hold
    if (outcome === "hold") { bucket.holds++; bucket.wins++ }
  } else if (outcome === "break" || outcome === "theirHold") {
    bucket.defPoints++
    bucket.scored++
    bucket.expectedWins += rates.break
    if (outcome === "break") { bucket.breaks++; bucket.wins++ }
  }
}

export function computeLineChemistry(
  sheets: GameSheetRow[],
  playerId: string,
  scope: ChemistryScope
): LineChemistryResult {
  const rates = computeTeamRates(sheets)
  const total = emptyBucket()
  const togetherByMate = new Map<string, ChemistryBucket>()

  sheets.forEach((sheet) => {
    const data = sheet.sheet_data
    data.points.forEach((pt, idx) => {
      if (!pt.playerIds.includes(playerId)) return

      const outcome = getPointOutcome(data, idx)
      const actions =
        scope === "self"
          ? playerActions(pt, playerId)
          : pt.playerIds.reduce(
              (acc, pid) => {
                const a = playerActions(pt, pid)
                return { pos: acc.pos + a.pos, neg: acc.neg + a.neg }
              },
              { pos: 0, neg: 0 }
            )

      addPoint(total, actions, outcome, rates)

      pt.playerIds.forEach((mateId) => {
        if (mateId === playerId) return
        let bucket = togetherByMate.get(mateId)
        if (!bucket) {
          bucket = emptyBucket()
          togetherByMate.set(mateId, bucket)
        }
        addPoint(bucket, actions, outcome, rates)
      })
    })
  })

  const mates = Array.from(togetherByMate.entries()).map(([mateId, together]) => ({
    playerId: mateId,
    together,
    apart: subtract(total, together),
  }))

  return { total, mates }
}

// ---------------------------------------------------------------------------
// Index helpers
// ---------------------------------------------------------------------------

/** (good − bad) per INDEX_POINTS points, or null with no points */
export function netPer10(b: ChemistryBucket): number | null {
  return b.points > 0 ? ((b.pos - b.neg) / b.points) * INDEX_POINTS : null
}

/** Scored points won above what the team's season hold/break rates predict, per INDEX_POINTS scored points */
export function outcomePer10(b: ChemistryBucket): number | null {
  return b.scored > 0 ? ((b.wins - b.expectedWins) / b.scored) * INDEX_POINTS : null
}

/** Shrinks a lift toward 0 based on the smaller of the two samples. k = 0 returns the raw lift. */
export function shrinkLift(lift: number | null, nTogether: number, nApart: number, k: number): number | null {
  if (lift == null) return null
  const m = Math.min(nTogether, nApart)
  return m + k > 0 ? lift * (m / (m + k)) : lift
}

/** Together-minus-apart lift for a metric, shrunk for sample size. Null when either side has no data. */
export function liftIndex(
  metric: (b: ChemistryBucket) => number | null,
  denom: (b: ChemistryBucket) => number,
  together: ChemistryBucket,
  apart: ChemistryBucket,
  k: number
): number | null {
  const t = metric(together)
  const a = metric(apart)
  if (t == null || a == null) return null
  return shrinkLift(t - a, denom(together), denom(apart), k)
}

// ---------------------------------------------------------------------------
// Pair scores (used by the proximity map and pair matrix)
// ---------------------------------------------------------------------------

export type ChemistryMetric = "net" | "outcome" | "hold" | "break"

const rate = (num: number, den: number): number | null => (den > 0 ? (num / den) * 100 : null)

export const CHEMISTRY_METRICS: Record<
  ChemistryMetric,
  {
    label: string
    /** Unit appended to a displayed lift, e.g. " pp" */
    unit: string
    digits: number
    lift: (together: ChemistryBucket, apart: ChemistryBucket, smoothingMultiplier: number) => number | null
  }
> = {
  net: {
    label: `Net lift /${INDEX_POINTS}`,
    unit: "",
    digits: 1,
    lift: (t, a, m) => liftIndex(netPer10, (b) => b.points, t, a, SHRINKAGE_K.net * m),
  },
  outcome: {
    label: `Wins above exp /${INDEX_POINTS}`,
    unit: "",
    digits: 1,
    lift: (t, a, m) => liftIndex(outcomePer10, (b) => b.scored, t, a, SHRINKAGE_K.outcome * m),
  },
  hold: {
    label: "Hold% lift",
    unit: " pp",
    digits: 0,
    lift: (t, a, m) =>
      liftIndex((b) => rate(b.holds, b.offPoints), (b) => b.offPoints, t, a, SHRINKAGE_K.hold * m),
  },
  break: {
    label: "Break% lift",
    unit: " pp",
    digits: 0,
    lift: (t, a, m) =>
      liftIndex((b) => rate(b.breaks, b.defPoints), (b) => b.defPoints, t, a, SHRINKAGE_K.break * m),
  },
}

export interface PairScore {
  /** Symmetric lift: average of each player's view of the pairing; null if neither has data */
  lift: number | null
  /** Points both players were on the field */
  together: number
}

/**
 * Chemistry for every pair among playerIds. Result is keyed [a][b] and is
 * symmetric ([a][b] equals [b][a]).
 */
export function computePairScores(
  sheets: GameSheetRow[],
  playerIds: string[],
  scope: ChemistryScope,
  metric: ChemistryMetric,
  smoothingMultiplier: number
): Map<string, Map<string, PairScore>> {
  const cfg = CHEMISTRY_METRICS[metric]
  // directed[a][b] = a's view of playing with b
  const directed = new Map<string, Map<string, { lift: number | null; together: number }>>()
  playerIds.forEach((a) => {
    const row = new Map<string, { lift: number | null; together: number }>()
    computeLineChemistry(sheets, a, scope).mates.forEach((m) => {
      row.set(m.playerId, {
        lift: cfg.lift(m.together, m.apart, smoothingMultiplier),
        together: m.together.points,
      })
    })
    directed.set(a, row)
  })

  const out = new Map<string, Map<string, PairScore>>()
  playerIds.forEach((a) => {
    const row = new Map<string, PairScore>()
    playerIds.forEach((b) => {
      if (a === b) return
      const ab = directed.get(a)?.get(b)
      const ba = directed.get(b)?.get(a)
      const lifts = [ab?.lift, ba?.lift].filter((v): v is number => v != null)
      row.set(b, {
        lift: lifts.length > 0 ? lifts.reduce((s, v) => s + v, 0) / lifts.length : null,
        together: ab?.together ?? ba?.together ?? 0,
      })
    })
    out.set(a, row)
  })
  return out
}

// ---------------------------------------------------------------------------
// Individual scores (used by the line suggestions)
// ---------------------------------------------------------------------------

export type IndividualMetric = "net" | "hold" | "break"

export interface IndividualScore {
  /** On-field metric minus the team baseline, shrunk toward 0 for small samples. 0 when there is no data. */
  score: number
  /** Points the player has been on the field */
  points: number
}

/**
 * A player's own quality on the same scale as the pair lifts (net per 10 points,
 * or Hold%/Break% in percentage points). Uses the player's own actions only
 * ("self" scope), compares to the baseline across playerIds (net) or the team
 * rate (hold/break), and shrinks with the same K values and smoothing as the lifts.
 */
export function computeIndividualScores(
  sheets: GameSheetRow[],
  playerIds: string[],
  metric: IndividualMetric,
  smoothingMultiplier: number
): Map<string, IndividualScore> {
  const buckets = playerIds.map((id) => ({ id, b: computeLineChemistry(sheets, id, "self").total }))

  let baseline = 0
  if (metric === "net") {
    const pts = buckets.reduce((s, x) => s + x.b.points, 0)
    const net = buckets.reduce((s, x) => s + x.b.pos - x.b.neg, 0)
    baseline = pts > 0 ? (net / pts) * INDEX_POINTS : 0
  } else {
    const rates = computeTeamRates(sheets)
    baseline = (metric === "hold" ? rates.hold : rates.break) * 100
  }

  const out = new Map<string, IndividualScore>()
  buckets.forEach(({ id, b }) => {
    let value: number | null
    let m: number
    if (metric === "net") {
      value = netPer10(b)
      m = b.points
    } else if (metric === "hold") {
      value = rate(b.holds, b.offPoints)
      m = b.offPoints
    } else {
      value = rate(b.breaks, b.defPoints)
      m = b.defPoints
    }
    const k = SHRINKAGE_K[metric] * smoothingMultiplier
    const shrink = m + k > 0 ? m / (m + k) : 1
    out.set(id, { score: value == null ? 0 : (value - baseline) * shrink, points: b.points })
  })
  return out
}

// ---------------------------------------------------------------------------
// Scope comparison and blending (pair matrix and line suggestions)
// ---------------------------------------------------------------------------

/** "blend" mixes player-only and whole-line pair lifts after putting them on the same scale */
export type ScopeChoice = ChemistryScope | "blend"

export interface ScopedPairScore extends PairScore {
  /** Player-only lift (raw, shrunk for sample size) */
  self: number | null
  /** Whole-line lift (raw, shrunk for sample size; larger scale than self) */
  line: number | null
}

export type ScopeAgreement = "both-pos" | "both-neg" | "self-only" | "line-only" | "mixed"

export const SCOPE_AGREEMENT: Record<ScopeAgreement, { label: string; title: string }> = {
  "both-pos": { label: "Agree +", title: "Both scopes say the pair is better together: the most trustworthy kind of chemistry" },
  "both-neg": { label: "Agree −", title: "Both scopes say the pair is worse together" },
  "self-only": {
    label: "Player only +",
    title: "Each player's own numbers improve together, but the line as a whole does not",
  },
  "line-only": {
    label: "Line only +",
    title: "The line does better together, but not the players' own numbers: usually one of them is simply a strong producer",
  },
  mixed: { label: "Mixed", title: "One scope is slightly negative and the other flat" },
}

/** How the player-only and whole-line lifts for a pair relate; null when either is missing */
export function scopeAgreement(self: number | null, line: number | null): ScopeAgreement | null {
  if (self == null || line == null) return null
  if (self > 0 && line > 0) return "both-pos"
  if (self < 0 && line < 0) return "both-neg"
  if (self > 0 && line <= 0) return "self-only"
  if (line > 0 && self <= 0) return "line-only"
  return "mixed"
}

/**
 * Pair scores for every pair among playerIds under the chosen scope.
 * "blend" = (1 - lineWeight) * playerOnly + lineWeight * wholeLine * s, where s rescales whole-line
 * lifts into player-only units (ratio of mean absolute lifts), so the two are comparable and the
 * result stays on the same scale as the individual term. Both raw lifts are always returned.
 */
export function computeScopedPairScores(
  sheets: GameSheetRow[],
  playerIds: string[],
  scope: ScopeChoice,
  metric: ChemistryMetric,
  smoothingMultiplier: number,
  lineWeight = 0.5
): Map<string, Map<string, ScopedPairScore>> {
  const selfScores = computePairScores(sheets, playerIds, "self", metric, smoothingMultiplier)
  const lineScores = computePairScores(sheets, playerIds, "line", metric, smoothingMultiplier)

  let sumSelf = 0
  let sumLine = 0
  playerIds.forEach((a, i) =>
    playerIds.slice(i + 1).forEach((b) => {
      const s = selfScores.get(a)?.get(b)?.lift
      const l = lineScores.get(a)?.get(b)?.lift
      if (s != null && l != null) {
        sumSelf += Math.abs(s)
        sumLine += Math.abs(l)
      }
    })
  )
  const scale = sumLine > 0 && sumSelf > 0 ? sumSelf / sumLine : 1
  const w = Math.min(1, Math.max(0, lineWeight))

  const out = new Map<string, Map<string, ScopedPairScore>>()
  playerIds.forEach((a) => {
    const row = new Map<string, ScopedPairScore>()
    playerIds.forEach((b) => {
      if (a === b) return
      const s = selfScores.get(a)?.get(b)
      const l = lineScores.get(a)?.get(b)
      const self = s?.lift ?? null
      const line = l?.lift ?? null
      let lift: number | null
      if (scope === "self") lift = self
      else if (scope === "line") lift = line
      else if (self != null && line != null) lift = (1 - w) * self + w * line * scale
      else if (self != null) lift = self
      else lift = line != null ? line * scale : null
      row.set(b, { lift, self, line, together: Math.max(s?.together ?? 0, l?.together ?? 0) })
    })
    out.set(a, row)
  })
  return out
}
