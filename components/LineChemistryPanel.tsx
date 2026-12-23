"use client"

/**
 * components/LineChemistryPanel.tsx
 *
 * Pick a player and see how the team performs when each line-mate is on the
 * field with them vs. when that line-mate is off. Read-only; uses the same
 * finalized/filtered sheets as the rest of the season stats.
 *
 * Headline columns are "lift" indexes (together minus apart, per 10 points,
 * shrunk toward 0 for small samples) so pairs that have played different
 * amounts together are comparable.
 */

import React, { useMemo, useState } from "react"
import type { GameSheetRow, RosterPlayer } from "@/types/types"
import { PairMatrix, ProximityMap, type ProximityMate } from "@/components/ChemistryMaps"
import { LineSuggestions } from "@/components/LineSuggestions"
import {
  CHEMISTRY_METRICS,
  SCOPE_AGREEMENT,
  computeLineChemistry,
  computeScopedPairScores,
  scopeAgreement,
  type ChemistryMetric,
  type ScopeChoice,
  liftIndex,
  netPer10,
  outcomePer10,
  suggestSmoothing,
  INDEX_POINTS,
  SHRINKAGE_K,
  SMOOTHING_MULTIPLIER,
  type ChemistryBucket,
  type ChemistryScope,
  type SmoothingLevel,
} from "@/lib/utils/line-chemistry"

interface LineChemistryPanelProps {
  sheets: GameSheetRow[]
  players: RosterPlayer[]
  /** 4 (4v4) or 7 (7v7); used by the line suggestions */
  playersPerSide: number
  /** Player ids ordered by points played; first is the default selection */
  playerIdsByPlayingTime: string[]
}

type SmoothingChoice = "auto" | SmoothingLevel

const SMOOTHING_LABELS: Record<SmoothingLevel, string> = {
  off: "Off",
  light: "Light",
  standard: "Standard",
  heavy: "Heavy",
}

type SortField = "points" | "netLift" | "outcomeLift" | "holdLift" | "breakLift"

const pct = (num: number, den: number): number | null => (den > 0 ? (num / den) * 100 : null)
const fmtPct = (v: number | null) => (v == null ? "—" : `${Math.round(v)}%`)
const fmtSigned = (v: number | null, digits = 1) =>
  v == null ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(digits)}`
const tone = (v: number | null) =>
  v == null || Math.abs(v) < 0.05
    ? "text-muted-foreground"
    : v > 0
    ? "text-emerald-600 dark:text-emerald-400"
    : "text-rose-600 dark:text-rose-400"

const holdRate = (b: ChemistryBucket) => pct(b.holds, b.offPoints)
const breakRate = (b: ChemistryBucket) => pct(b.breaks, b.defPoints)

/** Lift cell with the raw together/apart numbers underneath */
function LiftCell({
  lift,
  digits = 1,
  suffix = "",
  detail,
  title,
}: {
  lift: number | null
  digits?: number
  suffix?: string
  detail: string
  title: string
}) {
  return (
    <td className="px-3 py-2 text-center tabular-nums" title={title}>
      <div className={`font-semibold ${tone(lift)}`}>
        {fmtSigned(lift, digits)}
        {lift != null ? suffix : ""}
      </div>
      <div className="text-[10px] text-muted-foreground">{detail}</div>
    </td>
  )
}

export function LineChemistryPanel({ sheets, players, playersPerSide, playerIdsByPlayingTime }: LineChemistryPanelProps) {
  const [playerId, setPlayerId] = useState<string>(playerIdsByPlayingTime[0] ?? "")
  const [scope, setScope] = useState<ScopeChoice>("line")
  /** Share of whole-line in the Blend scope (0 = player only, 1 = whole line) */
  const [lineWeight, setLineWeight] = useState<number>(0.5)
  const [minPoints, setMinPoints] = useState<number>(5)
  const [sortField, setSortField] = useState<SortField>("netLift")
  const [smoothingChoice, setSmoothingChoice] = useState<SmoothingChoice>("auto")
  const [view, setView] = useState<"table" | "map" | "matrix" | "suggest">("matrix")
  const [metric, setMetric] = useState<ChemistryMetric>("net")

  // Auto picks a level from the number of included games
  const suggested = suggestSmoothing(sheets.length)
  const smoothing: SmoothingLevel = smoothingChoice === "auto" ? suggested : smoothingChoice
  const mult = SMOOTHING_MULTIPLIER[smoothing]

  // Blend is only defined for pair scores (matrix and suggestions); other views fall back to Player only
  const blendAllowed = view === "matrix" || view === "suggest"
  const viewScope: ScopeChoice = scope === "blend" && !blendAllowed ? "self" : scope
  const baseScope: ChemistryScope = viewScope === "blend" ? "self" : viewScope
  const scopeLabel =
    viewScope === "self"
      ? "Player only"
      : viewScope === "line"
      ? "Whole line"
      : `Blend (${Math.round(lineWeight * 100)}% whole line)`

  // Names: current roster first, then fall back to names recorded on sheets
  const names = useMemo(() => {
    const m = new Map<string, string>()
    sheets.forEach((s) =>
      s.sheet_data.players.forEach((p) => {
        if (p?.playerId) m.set(p.playerId, p.displayName)
      })
    )
    players.forEach((p) => m.set(p.id, p.display_name))
    return m
  }, [sheets, players])

  const selectedId = playerIdsByPlayingTime.includes(playerId)
    ? playerId
    : playerIdsByPlayingTime[0] ?? ""

  // Only players in playerIdsByPlayingTime are shown, so hidden players are skipped as line-mates too
  const visibleIds = useMemo(() => new Set(playerIdsByPlayingTime), [playerIdsByPlayingTime])

  const result = useMemo(() => {
    if (!selectedId) return null
    const r = computeLineChemistry(sheets, selectedId, baseScope)
    return { ...r, mates: r.mates.filter((m) => visibleIds.has(m.playerId)) }
  }, [sheets, selectedId, baseScope, visibleIds])

  // Table view also shows both scopes side by side
  const bothScopes = useMemo(() => {
    if (view !== "table" || !selectedId) return null
    const byMate = (s: ChemistryScope) =>
      new Map(computeLineChemistry(sheets, selectedId, s).mates.map((m) => [m.playerId, m]))
    return { self: byMate("self"), line: byMate("line") }
  }, [view, sheets, selectedId])

  const rows = useMemo(() => {
    if (!result) return []
    return result.mates
      .filter((m) => m.together.points >= minPoints)
      .map((m) => {
        const netIn = (mate: { together: ChemistryBucket; apart: ChemistryBucket } | undefined) =>
          mate ? liftIndex(netPer10, (b) => b.points, mate.together, mate.apart, SHRINKAGE_K.net * mult) : null
        const netSelf = netIn(bothScopes?.self.get(m.playerId))
        const netLine = netIn(bothScopes?.line.get(m.playerId))
        return { ...m, netSelf, netLine, agreement: scopeAgreement(netSelf, netLine) }
      })
      .map((m) => ({
        ...m,
        netLift: liftIndex(netPer10, (b) => b.points, m.together, m.apart, SHRINKAGE_K.net * mult),
        outcomeLift: liftIndex(outcomePer10, (b) => b.scored, m.together, m.apart, SHRINKAGE_K.outcome * mult),
        // Hold/break lift is in percentage points
        holdLift: liftIndex(holdRate, (b) => b.offPoints, m.together, m.apart, SHRINKAGE_K.hold * mult),
        breakLift: liftIndex(breakRate, (b) => b.defPoints, m.together, m.apart, SHRINKAGE_K.break * mult),
      }))
      .sort((a, b) => {
        const val = (r: typeof a): number => {
          switch (sortField) {
            case "points": return r.together.points
            case "netLift": return r.netLift ?? -Infinity
            case "outcomeLift": return r.outcomeLift ?? -Infinity
            case "holdLift": return r.holdLift ?? -Infinity
            case "breakLift": return r.breakLift ?? -Infinity
          }
        }
        const va = val(a)
        const vb = val(b)
        // Avoid -Infinity - -Infinity = NaN
        const cmp = va === vb ? 0 : vb > va ? 1 : -1
        return cmp || b.together.points - a.together.points
      })
  }, [result, minPoints, sortField, mult, bothScopes])

  const mapMates = useMemo<ProximityMate[]>(() => {
    if (!result || view !== "map") return []
    const genders = new Map(players.map((p) => [p.id, p.gender]))
    return result.mates
      .filter((m) => m.together.points >= minPoints)
      .map((m) => ({
        id: m.playerId,
        name: names.get(m.playerId) ?? m.playerId,
        gender: genders.get(m.playerId) ?? "",
        lift: CHEMISTRY_METRICS[metric].lift(m.together, m.apart, mult),
        together: m.together.points,
        apart: m.apart.points,
      }))
  }, [result, view, players, names, minPoints, metric, mult])

  const pairScores = useMemo(
    () =>
      view === "matrix"
        ? computeScopedPairScores(sheets, playerIdsByPlayingTime, viewScope, metric, mult, lineWeight)
        : null,
    [view, sheets, playerIdsByPlayingTime, viewScope, metric, mult, lineWeight]
  )

  if (playerIdsByPlayingTime.length === 0) return null

  const columns: { key: SortField; label: string; title: string }[] = [
    { key: "points", label: "Pts together", title: "Points both players were on the field (sample size)" },
    {
      key: "netLift",
      label: `Net lift /${INDEX_POINTS}`,
      title: `(Goals + assists + D-blocks − throwaways − drops) per ${INDEX_POINTS} points, together minus apart, shrunk for small samples`,
    },
    {
      key: "outcomeLift",
      label: `Wins above exp /${INDEX_POINTS}`,
      title: `Scored points won above what the team's season Hold%/Break% predicts, per ${INDEX_POINTS} scored points, together minus apart, shrunk for small samples`,
    },
    { key: "holdLift", label: "Hold% lift", title: "Hold% together minus apart, in percentage points, shrunk for small samples" },
    { key: "breakLift", label: "Break% lift", title: "Break% together minus apart, in percentage points, shrunk for small samples" },
  ]

  const baseline = result?.total

  return (
    <div className="rounded-xl border border-border overflow-hidden">
      <div className="flex flex-col gap-2 px-4 py-2.5 bg-muted/60 border-b border-border">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <span className="font-semibold text-sm text-foreground">🤝 Line Chemistry</span>

          <div className="flex items-center gap-1 bg-background/80 dark:bg-muted/40 p-0.5 rounded-lg border border-border text-xs">
            {([
              ["matrix", "Pair matrix"],
              ["map", "Proximity map"],
              ["table", "Table"],
              ["suggest", "Suggest lines"],
            ] as const).map(([v, label]) => (
              <button
                key={v}
                type="button"
                onClick={() => setView(v)}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  view === v
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {(view === "matrix" || view === "map") && (
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              Measure
              <select
                value={metric}
                onChange={(e) => setMetric(e.target.value as ChemistryMetric)}
                className="rounded-lg border border-border bg-card px-2 py-1 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
              >
                {(Object.keys(CHEMISTRY_METRICS) as ChemistryMetric[]).map((k) => (
                  <option key={k} value={k}>
                    {CHEMISTRY_METRICS[k].label}
                  </option>
                ))}
              </select>
            </label>
          )}

          {view !== "suggest" && (
          <select
            value={selectedId}
            onChange={(e) => setPlayerId(e.target.value)}
            className="rounded-lg border border-border bg-card px-2 py-1 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
            aria-label="Player"
          >
            {playerIdsByPlayingTime.map((id) => (
              <option key={id} value={id}>
                {names.get(id) ?? id}
              </option>
            ))}
          </select>
          )}

          <div className="flex items-center gap-1 bg-background/80 dark:bg-muted/40 p-0.5 rounded-lg border border-border text-xs">
            {(blendAllowed ? (["self", "blend", "line"] as const) : (["self", "line"] as const)).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setScope(s)}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  viewScope === s
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                title={
                  s === "line"
                    ? "Count G/A/D/turns from everyone on the field: does the line do better with this pairing? Includes a strong player's own production."
                    : s === "self"
                    ? "Count only the selected player's own G/A/D/turns: do the players themselves play better together?"
                    : "Average of Player only and Whole line, with Whole line rescaled to the same size so neither dominates"
                }
              >
                {s === "line" ? "Whole line" : s === "self" ? "Player only" : "Blend"}
              </button>
            ))}
          </div>

          {blendAllowed && viewScope === "blend" && (
            <label
              className="flex items-center gap-1.5 text-xs text-muted-foreground"
              title="How much of the Blend comes from the whole-line number (the rest is Player only)"
            >
              Whole-line share
              <input
                type="range"
                min={0}
                max={100}
                step={10}
                value={Math.round(lineWeight * 100)}
                onChange={(e) => setLineWeight(Number(e.target.value) / 100)}
              />
              <span className="tabular-nums w-8">{Math.round(lineWeight * 100)}%</span>
            </label>
          )}

          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            Min pts
            <input
              type="number"
              min={1}
              value={minPoints}
              onChange={(e) => setMinPoints(Math.max(1, Number(e.target.value) || 1))}
              className="w-14 rounded-lg border border-border bg-card px-2 py-1 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
          </label>

          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            Smoothing
            <select
              value={smoothingChoice}
              onChange={(e) => setSmoothingChoice(e.target.value as SmoothingChoice)}
              className="rounded-lg border border-border bg-card px-2 py-1 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
              title="How strongly results from small samples are pulled toward zero"
            >
              <option value="auto">Auto ({SMOOTHING_LABELS[suggested]})</option>
              {(Object.keys(SMOOTHING_LABELS) as SmoothingLevel[]).map((lvl) => (
                <option key={lvl} value={lvl}>
                  {SMOOTHING_LABELS[lvl]}
                </option>
              ))}
            </select>
          </label>
        </div>

        {view !== "suggest" && baseline && baseline.points > 0 && (
          <p className="text-[11px] text-muted-foreground">
            {names.get(selectedId) ?? selectedId} played {baseline.points} pts · baseline net/{INDEX_POINTS}{" "}
            <span className={`font-semibold ${tone(netPer10(baseline))}`}>{fmtSigned(netPer10(baseline))}</span> · Hold%{" "}
            {fmtPct(holdRate(baseline))} · Break% {fmtPct(breakRate(baseline))}. Lifts compare each line-mate
            together vs. apart, per {INDEX_POINTS} points. Positive is good.
          </p>
        )}
        {baseline && baseline.points > 0 && (
          <p className="text-[11px] text-muted-foreground">
            <span className="font-semibold">Smoothing: {SMOOTHING_LABELS[smoothing]}
              {smoothingChoice === "auto" ? ` (auto, from ${sheets.length} game${sheets.length === 1 ? "" : "s"})` : ""}.</span>{" "}
            {smoothing === "off"
              ? "Raw together-minus-apart numbers. A pair with only a few points together can look great or terrible by luck."
              : "Pulls results toward zero when two players haven't shared many points, so a few lucky points don't look like chemistry. Use Heavy early in a season or with few games; Light when you have lots of data. Switch to Off to see the raw numbers."}
          </p>
        )}
      </div>

      {view === "suggest" ? (
        <LineSuggestions
          sheets={sheets}
          players={players}
          playersPerSide={playersPerSide}
          minPoints={minPoints}
          smoothingMultiplier={mult}
          smoothingLabel={SMOOTHING_LABELS[smoothing]}
          scope={viewScope}
          scopeLabel={scopeLabel}
          lineWeight={lineWeight}
        />
      ) : view === "map" ? (
        <ProximityMap selectedName={names.get(selectedId) ?? selectedId} mates={mapMates} metric={metric} />
      ) : view === "matrix" ? (
        pairScores && (
          <PairMatrix
            playerIds={playerIdsByPlayingTime}
            names={names}
            scores={pairScores}
            metric={metric}
            minPoints={minPoints}
            selectedId={selectedId}
            onSelect={setPlayerId}
            scopeLabel={scopeLabel}
          />
        )
      ) : rows.length === 0 ? (
        <p className="px-4 py-4 text-xs text-muted-foreground">
          No line-mates with at least {minPoints} points together. Lower the minimum to see more.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-border bg-muted/30 text-muted-foreground uppercase tracking-wide select-none">
                <th className="px-3 py-2 text-left font-semibold">Line-mate</th>
                {columns.map(({ key, label, title }) => (
                  <th
                    key={key}
                    onClick={() => setSortField(key)}
                    title={title}
                    className={`px-3 py-2 text-center font-semibold cursor-pointer hover:bg-muted/60 transition-colors ${
                      sortField === key ? "text-foreground font-bold bg-muted/40" : ""
                    }`}
                  >
                    {label} {sortField === key ? "▼" : ""}
                  </th>
                ))}
                <th
                  className="px-3 py-2 text-center font-semibold"
                  title="Net lift counting only the selected player's own actions"
                >
                  Net: player only
                </th>
                <th
                  className="px-3 py-2 text-center font-semibold"
                  title="Net lift counting everyone on the field (larger scale than player only)"
                >
                  Net: whole line
                </th>
                <th
                  className="px-3 py-2 text-center font-semibold"
                  title="Whether the two scopes agree. Hover a tag for what it means."
                >
                  Scopes
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const tNet = netPer10(r.together)
                const aNet = netPer10(r.apart)
                const tOut = outcomePer10(r.together)
                const aOut = outcomePer10(r.apart)
                return (
                  <tr key={r.playerId} className={`border-b border-border/50 last:border-0 ${i % 2 ? "bg-muted/10" : ""}`}>
                    <td className="px-3 py-2 font-medium text-foreground">{names.get(r.playerId) ?? r.playerId}</td>
                    <td className="px-3 py-2 text-center tabular-nums font-bold text-foreground">
                      {r.together.points}
                      <div className="text-[10px] text-muted-foreground font-normal">{r.apart.points} apart</div>
                    </td>
                    <LiftCell
                      lift={r.netLift}
                      detail={`${fmtSigned(tNet)} vs ${fmtSigned(aNet)}`}
                      title={`Net per ${INDEX_POINTS}: together ${fmtSigned(tNet)}, apart ${fmtSigned(aNet)}. Raw difference ${
                        tNet != null && aNet != null ? fmtSigned(tNet - aNet) : "—"
                      }; shown value is shrunk for sample size.`}
                    />
                    <LiftCell
                      lift={r.outcomeLift}
                      detail={`${fmtSigned(tOut)} vs ${fmtSigned(aOut)}`}
                      title={`Wins above expected per ${INDEX_POINTS} scored points: together ${fmtSigned(tOut)} (${r.together.scored} scored), apart ${fmtSigned(aOut)} (${r.apart.scored} scored).`}
                    />
                    <LiftCell
                      lift={r.holdLift}
                      digits={0}
                      suffix=" pp"
                      detail={`${fmtPct(holdRate(r.together))} (${r.together.holds}/${r.together.offPoints}) vs ${fmtPct(holdRate(r.apart))}`}
                      title={`Hold% together ${r.together.holds}/${r.together.offPoints}; apart ${r.apart.holds}/${r.apart.offPoints}`}
                    />
                    <LiftCell
                      lift={r.breakLift}
                      digits={0}
                      suffix=" pp"
                      detail={`${fmtPct(breakRate(r.together))} (${r.together.breaks}/${r.together.defPoints}) vs ${fmtPct(breakRate(r.apart))}`}
                      title={`Break% together ${r.together.breaks}/${r.together.defPoints}; apart ${r.apart.breaks}/${r.apart.defPoints}`}
                    />
                    <LiftCell lift={r.netSelf} detail="player only" title="Net lift, selected player's own actions only" />
                    <LiftCell lift={r.netLine} detail="whole line" title="Net lift, everyone on the field" />
                    <td className="px-3 py-2 text-center text-[10px]">
                      {r.agreement ? (
                        <span
                          title={SCOPE_AGREEMENT[r.agreement].title}
                          className={`rounded-full px-2 py-0.5 font-medium ${
                            r.agreement === "both-pos"
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : r.agreement === "both-neg"
                              ? "bg-rose-500/15 text-rose-700 dark:text-rose-300"
                              : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {SCOPE_AGREEMENT[r.agreement].label}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
