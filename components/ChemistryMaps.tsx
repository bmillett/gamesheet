"use client"

/**
 * components/ChemistryMaps.tsx
 *
 * Two visual views of line chemistry:
 *  - ProximityMap: for one selected player, line-mates orbit them; closer = better chemistry.
 *  - PairMatrix: every pair on the roster as a heat map.
 *
 * Both render the same "lift" values as the table (together minus apart, per
 * 10 points / percentage points, smoothed), so numbers agree across views.
 */

import React, { useMemo, useState } from "react"
import {
  CHEMISTRY_METRICS,
  SCOPE_AGREEMENT,
  scopeAgreement,
  type ChemistryMetric,
  type PairScore,
  type ScopedPairScore,
} from "@/lib/utils/line-chemistry"

const fmtSigned = (v: number | null, digits: number, unit = "") =>
  v == null ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(digits)}${unit}`

/** Opacity from sample size: thin samples are faint, ~30+ points is close to solid */
const sampleOpacity = (points: number) => 0.35 + 0.65 * (points / (points + 10))

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

const GENDER_ORDER = ["FMP", "MMP"]
const genderRank = (g: string) => {
  const i = GENDER_ORDER.indexOf(g)
  return i === -1 ? GENDER_ORDER.length : i
}

// ---------------------------------------------------------------------------
// Proximity map
// ---------------------------------------------------------------------------

export interface ProximityMate {
  id: string
  name: string
  gender: string
  lift: number | null
  together: number
  apart: number
}

interface ProximityMapProps {
  selectedName: string
  mates: ProximityMate[]
  metric: ChemistryMetric
}

export function ProximityMap({ selectedName, mates, metric }: ProximityMapProps) {
  const cfg = CHEMISTRY_METRICS[metric]

  const layout = useMemo(() => {
    const W = 560
    const H = 480
    const cx = W / 2
    const cy = H / 2
    const rMin = 70
    const rMax = 170

    const maxAbs = Math.max(0.0001, ...mates.map((m) => Math.abs(m.lift ?? 0)))
    const maxTogether = Math.max(1, ...mates.map((m) => m.together))

    // Group by gender around the circle; best chemistry first within a group
    const ordered = [...mates].sort(
      (a, b) =>
        genderRank(a.gender) - genderRank(b.gender) ||
        (b.lift ?? -Infinity) - (a.lift ?? -Infinity)
    )

    const nodes = ordered.map((m, i) => {
      const angle = -Math.PI / 2 + (i / ordered.length) * Math.PI * 2
      // Zero lift sits mid-way; best at rMin, worst at rMax. No data parks at the rim.
      const norm = m.lift == null ? 0 : 0.5 + 0.5 * (m.lift / maxAbs)
      const dist = m.lift == null ? rMax : rMax - norm * (rMax - rMin)
      const radius = 6 + 14 * Math.sqrt(m.together / maxTogether)
      return {
        ...m,
        x: cx + Math.cos(angle) * dist,
        y: cy + Math.sin(angle) * dist,
        cos: Math.cos(angle),
        sin: Math.sin(angle),
        radius,
      }
    })

    return { W, H, cx, cy, rMin, rMax, rMid: (rMin + rMax) / 2, nodes }
  }, [mates])

  if (mates.length === 0) {
    return <p className="px-4 py-4 text-xs text-muted-foreground">No line-mates meet the minimum points to plot.</p>
  }

  const { W, H, cx, cy, rMin, rMax, rMid, nodes } = layout

  return (
    <div className="px-2 py-3">
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[420px] max-w-[640px] mx-auto h-auto select-none">
          {/* Reference rings */}
          <circle cx={cx} cy={cy} r={rMin} className="stroke-border/50 fill-none" strokeDasharray="3,3" />
          <circle cx={cx} cy={cy} r={rMid} className="stroke-border/70 fill-none" strokeDasharray="5,4" />
          <circle cx={cx} cy={cy} r={rMax} className="stroke-border/50 fill-none" strokeDasharray="3,3" />
          <text x={cx + rMid + 4} y={cy - 3} className="fill-muted-foreground text-[8px]">no effect</text>
          <text x={cx + rMin + 4} y={cy - 3} className="fill-emerald-600 dark:fill-emerald-400 text-[8px]">better</text>
          <text x={cx + rMax - 24} y={cy - 3} className="fill-rose-600 dark:fill-rose-400 text-[8px]">worse</text>

          {/* Spokes */}
          {nodes.map((n) => (
            <line
              key={`spoke-${n.id}`}
              x1={cx}
              y1={cy}
              x2={n.x}
              y2={n.y}
              className="stroke-border/30"
              strokeWidth={1}
            />
          ))}

          {/* Line-mates */}
          {nodes.map((n) => {
            const positive = n.lift != null && n.lift > 0
            const negative = n.lift != null && n.lift < 0
            const fill = positive
              ? "fill-emerald-500"
              : negative
              ? "fill-rose-500"
              : "fill-muted-foreground"
            const anchor = n.cos > 0.3 ? "start" : n.cos < -0.3 ? "end" : "middle"
            const lx = n.x + n.cos * (n.radius + 4)
            const ly = n.y + n.sin * (n.radius + 4) + (Math.abs(n.cos) <= 0.3 ? (n.sin > 0 ? 10 : -4) : 3)
            return (
              <g key={n.id}>
                <title>
                  {`${n.name}${n.gender ? ` (${n.gender})` : ""}: ${cfg.label} ${fmtSigned(n.lift, cfg.digits, cfg.unit)}; ${n.together} pts together, ${n.apart} apart`}
                </title>
                <circle
                  cx={n.x}
                  cy={n.y}
                  r={n.radius}
                  className={`${fill} stroke-background`}
                  strokeWidth={1.5}
                  fillOpacity={n.lift == null ? 0.25 : sampleOpacity(n.together)}
                />
                <text x={lx} y={ly} textAnchor={anchor} className="fill-foreground text-[9px] font-semibold">
                  {truncate(n.name, 11)}
                  <tspan className="fill-muted-foreground font-normal"> {fmtSigned(n.lift, cfg.digits)}</tspan>
                </text>
              </g>
            )
          })}

          {/* Selected player */}
          <circle cx={cx} cy={cy} r={26} className="fill-primary stroke-background" strokeWidth={2} />
          <text x={cx} y={cy + 3} textAnchor="middle" className="fill-primary-foreground text-[9px] font-bold">
            {truncate(selectedName, 8)}
          </text>
        </svg>
      </div>
      <p className="px-2 text-[11px] text-muted-foreground">
        {cfg.label}, together vs. apart. Closer to the center is better; the dashed middle ring is no effect.
        Circle size is points together; faint circles are small samples; grey circles have no comparison data.
        Players are grouped around the circle by gender (FMP, then MMP), best chemistry first in each group.
      </p>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Pair matrix
// ---------------------------------------------------------------------------

interface PairMatrixProps {
  playerIds: string[]
  names: Map<string, string>
  scores: Map<string, Map<string, ScopedPairScore>>
  metric: ChemistryMetric
  minPoints: number
  selectedId: string
  onSelect: (id: string) => void
  /** Which scope the cell numbers show, e.g. "Player only" or "Blend (50% whole line)" */
  scopeLabel: string
}

export function PairMatrix({
  playerIds,
  names,
  scores,
  metric,
  minPoints,
  selectedId,
  onSelect,
  scopeLabel,
}: PairMatrixProps) {
  const cfg = CHEMISTRY_METRICS[metric]
  // Tapping a cell shows both scopes underneath (hover titles do not work on touch screens)
  const [inspected, setInspected] = useState<{ a: string; b: string } | null>(null)
  const nameOf = (id: string) => names.get(id) ?? id

  const detailText = (a: string, b: string): string => {
    const s = scores.get(a)?.get(b)
    if (!s) return `${nameOf(a)} + ${nameOf(b)}: no data`
    const agree = scopeAgreement(s.self, s.line)
    const enough = s.lift != null && s.together >= minPoints
    return (
      `${nameOf(a)} + ${nameOf(b)}: shown ${fmtSigned(s.lift, cfg.digits, cfg.unit)} (${scopeLabel}). ` +
      `Player only ${fmtSigned(s.self, cfg.digits, cfg.unit)}, whole line ${fmtSigned(s.line, cfg.digits, cfg.unit)}` +
      `${agree ? ` — ${SCOPE_AGREEMENT[agree].label}: ${SCOPE_AGREEMENT[agree].title}` : ""}. ` +
      `${s.together} pts together${enough ? "" : ` (below ${minPoints} minimum, not counted)`}.`
    )
  }

  const maxAbs = useMemo(() => {
    let max = 0.0001
    scores.forEach((row) =>
      row.forEach((s) => {
        if (s.lift != null && s.together >= minPoints) max = Math.max(max, Math.abs(s.lift))
      })
    )
    return max
  }, [scores, minPoints])

  const cellStyle = (s: ScopedPairScore | undefined): React.CSSProperties => {
    if (!s || s.lift == null || s.together < minPoints) return {}
    const strength = 0.12 + 0.6 * (Math.abs(s.lift) / maxAbs)
    const alpha = strength * sampleOpacity(s.together)
    return {
      backgroundColor: s.lift >= 0 ? `rgba(16, 185, 129, ${alpha})` : `rgba(244, 63, 94, ${alpha})`,
    }
  }

  if (playerIds.length < 2) {
    return <p className="px-4 py-4 text-xs text-muted-foreground">Need at least two players to compare.</p>
  }

  return (
    <div className="px-2 py-3">
      <div className="overflow-x-auto">
        <table className="text-[10px] border-separate border-spacing-0.5 mx-auto">
          <thead>
            <tr>
              <th />
              {playerIds.map((id) => (
                <th
                  key={id}
                  onClick={() => onSelect(id)}
                  title={names.get(id) ?? id}
                  className={`px-0.5 py-1 font-semibold cursor-pointer align-bottom ${
                    id === selectedId ? "text-primary" : "text-muted-foreground"
                  }`}
                  style={{ writingMode: "vertical-rl", transform: "rotate(180deg)" }}
                >
                  {truncate(names.get(id) ?? id, 10)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {playerIds.map((rowId) => (
              <tr key={rowId}>
                <th
                  onClick={() => onSelect(rowId)}
                  title={names.get(rowId) ?? rowId}
                  className={`pr-2 text-right font-semibold whitespace-nowrap cursor-pointer ${
                    rowId === selectedId ? "text-primary" : "text-muted-foreground"
                  }`}
                >
                  {truncate(names.get(rowId) ?? rowId, 12)}
                </th>
                {playerIds.map((colId) => {
                  if (rowId === colId) {
                    return <td key={colId} className="w-9 h-7 bg-muted/40 rounded-sm" />
                  }
                  const s = scores.get(rowId)?.get(colId)
                  const enough = !!s && s.lift != null && s.together >= minPoints
                  return (
                    <td
                      key={colId}
                      style={cellStyle(s)}
                      title={detailText(rowId, colId)}
                      onClick={() => setInspected({ a: rowId, b: colId })}
                      className={`w-9 h-7 text-center tabular-nums rounded-sm cursor-pointer ${
                        enough ? "text-foreground font-semibold" : "text-muted-foreground/40 bg-muted/10"
                      } ${
                        inspected && inspected.a === rowId && inspected.b === colId ? "ring-2 ring-primary" : ""
                      }`}
                    >
                      {enough ? fmtSigned(s!.lift, cfg.digits) : "·"}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="px-2 mt-2 text-[11px] min-h-8 text-foreground">
        {inspected
          ? detailText(inspected.a, inspected.b)
          : "Tap or hover a cell to compare Player only vs Whole line for that pair."}
      </p>
      <p className="px-2 mt-1 text-[11px] text-muted-foreground">
        {cfg.label} for each pair (both players' views averaged), using {scopeLabel}. Green is better together, red is
        worse; faint cells are small samples; “·” means fewer than {minPoints} points together or no comparison data.
        Click a name to select that player in the map and table.
      </p>
    </div>
  )
}
