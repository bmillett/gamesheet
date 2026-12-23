"use client"

/**
 * components/LineSuggestions.tsx
 *
 * "Suggest lines" view of the line chemistry panel. Recommendations only: it
 * never writes to a sheet. Results come from the pure solver in
 * lib/utils/line-optimizer.ts, using the scope, smoothing and min-points
 * settings of the panel. Computation runs on the Generate button.
 */

import React, { useMemo, useState } from "react"
import type { GameSheetRow, RosterPlayer } from "@/types/types"
import {
  CHEMISTRY_METRICS,
  computeIndividualScores,
  computeScopedPairScores,
  type IndividualMetric,
  type ScopeChoice,
} from "@/lib/utils/line-chemistry"
import { getTeamConfig } from "@/lib/utils/team-config"
import {
  DEFAULT_WEIGHTS,
  findCoreGroups,
  groupFitsRatio,
  lineSizesFromDividers,
  suggestLines,
  type CoreGroup,
  type LineConstraints,
  type ScoreModel,
  type SolveResult,
  type Weights,
} from "@/lib/utils/line-optimizer"

interface LineSuggestionsProps {
  sheets: GameSheetRow[]
  players: RosterPlayer[]
  playersPerSide: number
  /** Pairs with fewer points together than this count as 0 */
  minPoints: number
  smoothingMultiplier: number
  smoothingLabel: string
  /** Pair-chemistry scope shared with the matrix: player only, whole line or a blend */
  scope: ScopeChoice
  scopeLabel: string
  /** Share (0-1) of the whole-line lift in a blend */
  lineWeight: number
}

type Mode = "lines" | "hold" | "break"

const MODES: { id: Mode; label: string; help: string }[] = [
  { id: "lines", label: "Best 3 lines", help: "Split the available players into lines with the best overall chemistry, kept reasonably balanced." },
  { id: "hold", label: "Best hold line", help: "The line to start on offense: scored with Hold% chemistry." },
  { id: "break", label: "Best break line", help: "The line to start on defense: scored with Break% chemistry." },
]

const fmt = (v: number, digits = 1) => `${v > 0 ? "+" : ""}${v.toFixed(digits)}`
const toneClass = (v: number) =>
  Math.abs(v) < 0.05
    ? "text-muted-foreground"
    : v > 0
    ? "text-emerald-600 dark:text-emerald-400"
    : "text-rose-600 dark:text-rose-400"

const segBtn = (active: boolean) =>
  `px-2.5 py-1 rounded-md font-medium transition-colors ${
    active ? "bg-primary text-primary-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
  }`
const selectCls =
  "rounded-lg border border-border bg-card px-2 py-1 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"

interface GeneratedResult {
  key: string
  mode: Mode
  result: SolveResult
}

export function LineSuggestions({
  sheets,
  players,
  playersPerSide,
  minPoints,
  smoothingMultiplier,
  smoothingLabel,
  scope,
  scopeLabel,
  lineWeight,
}: LineSuggestionsProps) {
  const config = getTeamConfig(playersPerSide)
  const layouts = config.dividerPresets.filter((l) => l.dividers.length > 0)

  const [mode, setMode] = useState<Mode>("lines")
  const [includeHidden, setIncludeHidden] = useState(false)
  const [unavailable, setUnavailable] = useState<Set<string>>(new Set())
  const [layoutIdx, setLayoutIdx] = useState(0)
  const [poolSize, setPoolSize] = useState(9)
  const [pins, setPins] = useState<Record<string, number>>({})
  const [together, setTogether] = useState<string[][]>([])
  const [apart, setApart] = useState<string[][]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [weights, setWeights] = useState<Weights>(DEFAULT_WEIGHTS)
  const [groups, setGroups] = useState<CoreGroup[] | null>(null)
  const [generated, setGenerated] = useState<GeneratedResult | null>(null)

  const candidates = useMemo(
    () => players.filter((p) => p.is_active && (includeHidden || !p.exclude_from_stats)),
    [players, includeHidden]
  )
  const [genderRatio, setGenderRatio] = useState<boolean>(
    () => candidates.length > 0 && candidates.every((p) => p.gender === "FMP" || p.gender === "MMP")
  )

  const names = useMemo(() => new Map(players.map((p) => [p.id, p.display_name])), [players])
  const genders = useMemo(() => new Map(players.map((p) => [p.id, p.gender])), [players])
  const pointsPlayed = useMemo(() => {
    const m = new Map<string, number>()
    sheets.forEach((s) =>
      s.sheet_data.points.forEach((pt) => pt.playerIds.forEach((id) => m.set(id, (m.get(id) ?? 0) + 1)))
    )
    return m
  }, [sheets])

  const available = candidates.filter((p) => !unavailable.has(p.id))
  const single = mode !== "lines"
  const layout = layouts[Math.min(layoutIdx, layouts.length - 1)]
  const lineSizes = single
    ? [playersPerSide === 4 ? 4 : poolSize]
    : lineSizesFromDividers(layout.dividers, config.totalSlots)
  const lineWord = playersPerSide === 4 ? "Line" : "Pool"
  const effectiveWeights: Weights = single ? { ...weights, balance: 0 } : weights
  const metric: IndividualMetric = mode === "lines" ? "net" : mode
  const unit = mode === "lines" ? "net per 10 pts" : "pp"

  const constraints: LineConstraints = {
    lineSizes,
    playersPerSide,
    genderRatio,
    unavailable: Array.from(unavailable),
    pins: single
      ? Object.fromEntries(Object.entries(pins).filter(([, v]) => v >= 0).map(([id]) => [id, 0]))
      : pins,
    together,
    apart,
  }

  const inputKey = JSON.stringify({
    mode,
    ids: candidates.map((p) => p.id),
    constraints,
    weights: effectiveWeights,
    minPoints,
    smoothingMultiplier,
    scope,
    lineWeight: scope === "blend" ? lineWeight : null,
    games: sheets.length,
  })
  const stale = generated !== null && generated.key !== inputKey

  const buildModel = (): ScoreModel => {
    const ids = candidates.map((p) => p.id)
    const pair = computeScopedPairScores(sheets, ids, scope, metric, smoothingMultiplier, lineWeight)
    const ind = computeIndividualScores(sheets, ids, metric, smoothingMultiplier)
    return {
      individual: new Map(Array.from(ind.entries()).map(([id, v]) => [id, v.score])),
      pair,
      minPoints,
    }
  }

  const generate = () => {
    const model = buildModel()
    const result = suggestLines(
      candidates.map((p) => ({ id: p.id, name: p.display_name, gender: p.gender })),
      model,
      constraints,
      effectiveWeights
    )
    setGenerated({ key: inputKey, mode, result })
  }

  const findGroups = () => {
    const model = buildModel()
    setGroups(
      findCoreGroups(
        available.map((p) => p.id),
        model.pair,
        {
          minPoints,
          maxSize: playersPerSide === 4 ? 3 : 4,
          allowed: (ids) => groupFitsRatio(ids, genders, playersPerSide, genderRatio),
        }
      )
    )
  }

  const toggleIn = (set: Set<string>, id: string) => {
    const next = new Set(set)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  }

  const lockGroup = (ids: string[]) => {
    if (ids.length < 2) return
    setTogether((prev) => [...prev.filter((g) => !g.some((id) => ids.includes(id))), ids])
    setSelected(new Set())
  }

  const keepApart = (ids: string[]) => {
    if (ids.length < 2) return
    setApart((prev) => [...prev, ids])
    setSelected(new Set())
  }

  const nameOf = (id: string) => names.get(id) ?? id
  const genderTag = (id: string) => {
    const g = genders.get(id)
    return g === "FMP" ? "F" : g === "MMP" ? "M" : ""
  }

  const shown = generated && generated.mode === mode ? generated : null
  const modeInfo = MODES.find((m) => m.id === mode)!

  return (
    <div className="px-4 py-3 space-y-4">
      <div className="space-y-2">
        <p className="text-[11px] text-muted-foreground">
          Suggestions from your past games, not an optimum: lines in the data reflect earlier coaching choices
          (O vs D roles, matchups, fatigue). Pair chemistry uses <span className="font-semibold">{scopeLabel}</span> scope
          with the smoothing ({smoothingLabel}) and min points ({minPoints}) set above. Nothing is saved to any sheet.
        </p>
        <details className="text-[11px]">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
            What do Player only, Whole line and Blend mean here?
          </summary>
          <div className="mt-1 space-y-1 text-muted-foreground">
            <p>
              <span className="font-semibold">Player only</span>: a pair&apos;s chemistry is how each of the two does
              when they are on the field together versus apart. It isolates the pair from everyone else.
            </p>
            <p>
              <span className="font-semibold">Whole line</span>: chemistry is how the team does while both are on the
              field together. It picks up the effect of the whole line, but also rewards pairs that simply shared the
              field with strong players. Its numbers run about 3 times larger than Player only.
            </p>
            <p>
              <span className="font-semibold">Blend</span>: an adjustable average of the two (set the whole-line share
              above). Whole-line lifts are first rescaled to Player only units, so neither scope dominates just because
              its numbers are bigger.
            </p>
            <p>
              Scope changes only the pair term. The individual term always uses each player&apos;s own net per 10 points
              (the leaderboard +/-), so strong players are credited the same way whichever scope you pick.
            </p>
          </div>
        </details>
        {playersPerSide === 7 && (
          <p className="text-[11px] text-amber-600 dark:text-amber-400">
            7v7 generation is a first version. A {lineWord.toLowerCase()} is a group you rotate from (7 play at a
            time); how the 7 are picked and rotated will be refined later.
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-1 bg-background/80 dark:bg-muted/40 p-0.5 rounded-lg border border-border text-xs">
          {MODES.map((m) => (
            <button key={m.id} type="button" onClick={() => setMode(m.id)} className={segBtn(mode === m.id)} title={m.help}>
              {m.label}
            </button>
          ))}
        </div>

        {!single && layouts.length > 1 && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            Layout
            <select value={layoutIdx} onChange={(e) => setLayoutIdx(Number(e.target.value))} className={selectCls}>
              {layouts.map((l, i) => (
                <option key={l.label} value={i}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
        )}

        {single && playersPerSide === 7 && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            Pool size
            <select value={poolSize} onChange={(e) => setPoolSize(Number(e.target.value))} className={selectCls}>
              {[7, 8, 9, 10].map((n) => (
                <option key={n} value={n}>
                  {n} (7 on the field)
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" checked={genderRatio} onChange={(e) => setGenderRatio(e.target.checked)} />
          Gender ratio {playersPerSide === 4 ? "(2 FMP / 2 MMP per line)" : "(each pool can field 4/3 and 3/4)"}
        </label>

        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" checked={includeHidden} onChange={(e) => setIncludeHidden(e.target.checked)} />
          Include players hidden from stats
        </label>
      </div>

      <p className="text-[11px] text-muted-foreground">{modeInfo.help}</p>

      {/* Players and per-player constraints */}
      <div className="rounded-lg border border-border overflow-hidden">
        <div className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground bg-muted/40">
          Players ({available.length} available of {candidates.length})
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-muted-foreground border-b border-border/60">
                <th className="px-3 py-1.5 text-left font-semibold">Player</th>
                <th className="px-3 py-1.5 text-center font-semibold">Unavailable</th>
                <th className="px-3 py-1.5 text-center font-semibold">{single ? "Must include" : `Pin to ${lineWord.toLowerCase()}`}</th>
                <th className="px-3 py-1.5 text-center font-semibold" title="Select players, then lock them as a group that stays together">
                  Group
                </th>
              </tr>
            </thead>
            <tbody>
              {candidates.map((p) => {
                const out = unavailable.has(p.id)
                const pts = pointsPlayed.get(p.id) ?? 0
                return (
                  <tr key={p.id} className={`border-b border-border/40 last:border-0 ${out ? "opacity-50" : ""}`}>
                    <td className="px-3 py-1.5 font-medium text-foreground">
                      {p.display_name}{" "}
                      <span className="text-[10px] text-muted-foreground">{genderTag(p.id)}</span>
                      {pts === 0 && <span className="ml-1.5 text-[10px] text-muted-foreground">no data</span>}
                    </td>
                    <td className="px-3 py-1.5 text-center">
                      <input
                        type="checkbox"
                        checked={out}
                        onChange={() => setUnavailable((s) => toggleIn(s, p.id))}
                        aria-label={`${p.display_name} unavailable`}
                      />
                    </td>
                    <td className="px-3 py-1.5 text-center">
                      {single ? (
                        <input
                          type="checkbox"
                          checked={(pins[p.id] ?? -1) >= 0}
                          disabled={out}
                          onChange={(e) => setPins((prev) => ({ ...prev, [p.id]: e.target.checked ? 0 : -1 }))}
                          aria-label={`${p.display_name} must be included`}
                        />
                      ) : (
                        <select
                          value={pins[p.id] ?? -1}
                          disabled={out}
                          onChange={(e) => setPins((prev) => ({ ...prev, [p.id]: Number(e.target.value) }))}
                          className={selectCls}
                          aria-label={`${p.display_name} pinned line`}
                        >
                          <option value={-1}>Any</option>
                          {lineSizes.map((_, j) => (
                            <option key={j} value={j}>
                              {lineWord} {j + 1}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-center">
                      <input
                        type="checkbox"
                        checked={selected.has(p.id)}
                        disabled={out}
                        onChange={() => setSelected((s) => toggleIn(s, p.id))}
                        aria-label={`${p.display_name} select for group`}
                      />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Core groups */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={findGroups}
            className="rounded-lg border border-border bg-card px-3 py-1 text-xs font-medium text-foreground hover:bg-muted/60"
          >
            Find core groups
          </button>
          <button
            type="button"
            disabled={selected.size < 2}
            onClick={() => lockGroup(Array.from(selected))}
            className="rounded-lg border border-border bg-card px-3 py-1 text-xs font-medium text-foreground hover:bg-muted/60 disabled:opacity-40"
          >
            Lock selected together ({selected.size})
          </button>
          <button
            type="button"
            disabled={selected.size < 2}
            onClick={() => keepApart(Array.from(selected))}
            className="rounded-lg border border-border bg-card px-3 py-1 text-xs font-medium text-foreground hover:bg-muted/60 disabled:opacity-40"
            title="No two of the selected players will be placed on the same line"
          >
            Keep selected apart ({selected.size})
          </button>
          <span className="text-[11px] text-muted-foreground">
            Core groups are small sets with obvious chemistry. Lock them and the rest is filled in around them.
          </span>
        </div>
        <details className="text-[11px]">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
            What does Keep apart do?
          </summary>
          <p className="mt-1 text-muted-foreground">
            Select two or more players and press Keep selected apart: no two of them will share a {lineWord.toLowerCase()}.
            Use it to spread your strongest players across lines (for example one star per line). It cannot be combined
            with locking the same players together or pinning them to the same {lineWord.toLowerCase()}; the
            suggestions will show an error if the rules conflict.
          </p>
        </details>

        {groups && (
          <div className="rounded-lg border border-border divide-y divide-border/50">
            {groups.length === 0 ? (
              <p className="px-3 py-2 text-[11px] text-muted-foreground">
                No groups with positive chemistry on at least {minPoints} shared points.
              </p>
            ) : (
              groups.map((g) => (
                <div key={g.playerIds.join()} className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs">
                  <span className="font-medium text-foreground">{g.playerIds.map(nameOf).join(" + ")}</span>
                  <span className={`tabular-nums font-semibold ${toneClass(g.meanLift)}`}>
                    {fmt(g.meanLift)} {unit}
                  </span>
                  <span className="text-[10px] text-muted-foreground">min {g.minTogether} pts together</span>
                  <button
                    type="button"
                    onClick={() => lockGroup(g.playerIds)}
                    className="ml-auto rounded-md border border-border px-2 py-0.5 text-[11px] hover:bg-muted/60"
                  >
                    Lock together
                  </button>
                </div>
              ))
            )}
          </div>
        )}

        {together.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {together.map((g) => (
              <span
                key={g.join()}
                className="inline-flex items-center gap-1.5 rounded-full border border-primary/40 bg-primary/10 px-2.5 py-0.5 text-[11px] text-foreground"
              >
                🔒 {g.map(nameOf).join(" + ")}
                <button
                  type="button"
                  onClick={() => setTogether((prev) => prev.filter((x) => x !== g))}
                  className="text-muted-foreground hover:text-foreground"
                  aria-label="Unlock group"
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}

        {apart.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {apart.map((g, i) => (
              <span
                key={i}
                className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-[11px] text-foreground"
              >
                ↔ Apart: {g.map(nameOf).join(" / ")}
                <button
                  type="button"
                  onClick={() => setApart((prev) => prev.filter((x) => x !== g))}
                  className="text-muted-foreground hover:text-foreground"
                  aria-label="Remove keep-apart rule"
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Weights */}
      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Advanced weights</summary>
        <details className="mt-2 text-[11px]">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">How do the weights work?</summary>
          <p className="mt-1 text-muted-foreground">
            Each line scores <span className="font-semibold">Individual × avg player quality + Pair chemistry × avg pair lift</span>.
            A set of lines scores the average of its lines minus <span className="font-semibold">Balance × (best line − worst line)</span>.{" "}
            Raise Individual to favor strong players, Pair chemistry to trust shared-point data more, and Balance to even out the lines
            (0 = maximise total only). With a full roster Individual only affects balance, since everyone is placed either way.
            Balance defaults to 1 and does not apply to hold and break lines.
          </p>
        </details>

        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
          {(
            [
              ["individual", "Individual", "How much each player's own quality counts"],
              ["pair", "Pair chemistry", "How much pair lifts count"],
              ["balance", "Balance", "Penalty for the gap between the best and worst line (3-line mode only)"],
            ] as const
          ).map(([key, label, title]) => (
            <label key={key} className="flex items-center gap-1.5 text-muted-foreground" title={title}>
              {label}
              <input
                type="number"
                min={0}
                step={0.25}
                disabled={key === "balance" && single}
                value={weights[key]}
                onChange={(e) => setWeights((w) => ({ ...w, [key]: Math.max(0, Number(e.target.value) || 0) }))}
                className="w-16 rounded-lg border border-border bg-card px-2 py-1 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
              />
            </label>
          ))}
          <button
            type="button"
            onClick={() => setWeights(DEFAULT_WEIGHTS)}
            className="rounded-md border border-border px-2 py-0.5 hover:bg-muted/60 text-muted-foreground"
          >
            Reset
          </button>
          <button
            type="button"
            onClick={() => setWeights({ ...DEFAULT_WEIGHTS, balance: 0 })}
            className="rounded-md border border-border px-2 py-0.5 hover:bg-muted/60 text-muted-foreground"
            title="Ignore balance and only maximise total chemistry"
          >
            Max total
          </button>
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={generate}
          disabled={available.length === 0}
          className="rounded-lg bg-primary px-4 py-1.5 text-xs font-semibold text-primary-foreground shadow-xs hover:opacity-90 disabled:opacity-40"
        >
          Generate suggestions
        </button>
        {stale && shown && (
          <span className="text-[11px] text-amber-600 dark:text-amber-400">Inputs changed. Generate again to refresh.</span>
        )}
      </div>

      {/* Results */}
      {shown && (
        <div className={`space-y-3 ${stale ? "opacity-60" : ""}`}>
          {shown.result.error && <p className="text-xs text-rose-600 dark:text-rose-400">{shown.result.error}</p>}
          {shown.result.warnings.map((w, i) => (
            <p key={i} className="text-[11px] text-amber-600 dark:text-amber-400">
              {w}
            </p>
          ))}
          {shown.result.suggestions.map((s, idx) => (
            <div key={idx} className="rounded-lg border border-border overflow-hidden">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2 bg-muted/40 text-xs">
                <span className="font-semibold text-foreground">#{idx + 1}</span>
                <span className={`font-bold tabular-nums ${toneClass(s.total)}`} title={`Total score (${unit})`}>
                  {fmt(s.total, 2)}
                </span>
                <span className="text-muted-foreground tabular-nums">
                  Individual {fmt(s.individual, 2)} · Pair chemistry {fmt(s.pair, 2)}
                  {!single && <> · Balance −{s.balancePenalty.toFixed(2)}</>}
                </span>
                <span className="ml-auto text-[10px] text-muted-foreground">
                  {s.method === "exact" ? "Best possible for these settings" : "Good solution (search)"}
                </span>
              </div>
              <div className="grid gap-px bg-border sm:grid-cols-2 lg:grid-cols-3">
                {s.lines.map((l, j) => (
                  <div key={j} className="bg-card px-3 py-2 space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold text-foreground">
                        {single ? (mode === "hold" ? "Hold line" : "Break line") : `${lineWord} ${j + 1}`}
                      </span>
                      <span className={`tabular-nums font-semibold ${toneClass(l.score)}`}>{fmt(l.score, 2)}</span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {l.playerIds.map((id) => (
                        <span key={id} className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-foreground">
                          {nameOf(id)}
                          <span className="ml-1 text-[10px] text-muted-foreground">{genderTag(id)}</span>
                        </span>
                      ))}
                    </div>
                    <div className="text-[10px] text-muted-foreground tabular-nums">
                      Individual {fmt(l.individual, 2)} · Pairs {fmt(l.pair, 2)} · data on {l.pairsWithData}/{l.pairsTotal} pairs
                    </div>
                    {l.topPairs.length > 0 && (
                      <div className="text-[10px] text-muted-foreground">
                        Best pairs:{" "}
                        {l.topPairs.map((pr) => `${nameOf(pr.a)} + ${nameOf(pr.b)} ${fmt(pr.lift)} (${pr.together} pts)`).join("; ")}
                      </div>
                    )}
                  </div>
                ))}
              </div>
              {(s.benched.length > 0 || s.warnings.length > 0) && (
                <div className="px-3 py-1.5 text-[11px] space-y-0.5 border-t border-border">
                  {s.benched.length > 0 && (
                    <p className="text-muted-foreground">Not placed: {s.benched.map(nameOf).join(", ")}</p>
                  )}
                  {s.warnings.map((w, i) => (
                    <p key={i} className="text-amber-600 dark:text-amber-400">
                      {w}
                    </p>
                  ))}
                </div>
              )}
            </div>
          ))}
          {shown.result.suggestions.length > 0 && (
            <p className="text-[10px] text-muted-foreground">
              Scores are in {CHEMISTRY_METRICS[mode === "lines" ? "net" : mode].label} units. Pairs without enough shared
              points count as neutral, so check the data coverage on each line.
            </p>
          )}
        </div>
      )}
    </div>
  )
}
