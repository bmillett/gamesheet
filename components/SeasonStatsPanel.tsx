"use client"

/**
 * components/SeasonStatsPanel.tsx
 *
 * Read-only season stats view. Shows season record, top-3 leader boards,
 * and a full sortable player leaderboard — finalized sheets only.
 */

import React, { useMemo, useState } from "react"
import type { GameSheetData, GameSheetPoint, GameSheetRow, RosterPlayer } from "@/types/types"
import { compareSheetsChronologically } from "@/lib/sheet-order"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface GameStats {
  sheet: GameSheetRow
  ourScore: number
  theirScore: number
  ourHolds: number
  ourBreaks: number
  theirHolds: number
  theirBreaks: number
  totalPoints: number
}

interface PlayerSeasonStats {
  playerId: string
  displayName: string
  jerseyNumber: number | null
  gender: string
  gamesPlayed: number
  pointsPlayed: number
  goals: number
  assists: number
  totalPoints: number // Goals + Assists (G+A)
  dBlocks: number
  throwaways: number
  drops: number
  plusMinus: number // (Goals + Assists + D-Blocks) - (Turns + Drops)
  /** Scored points where we started on offense while this player was on the field */
  offPoints: number
  /** Of offPoints, how many we held (scored) */
  holds: number
  /** Scored points where we started on defense while this player was on the field */
  defPoints: number
  /** Of defPoints, how many we broke (scored) */
  breaks: number
  /** Notes keyed by game label (opponent / sheet title) */
  notes: { gameLabel: string; note: string }[]
}

interface SeasonStatsPanelProps {
  teamName: string
  sheets: GameSheetRow[]
  players: RosterPlayer[]
}

// ---------------------------------------------------------------------------
// Aggregation helpers
// ---------------------------------------------------------------------------

function deriveGameStats(sheet: GameSheetRow): GameStats {
  const data: GameSheetData = sheet.sheet_data
  let ourScore = 0
  let theirScore = 0
  let ourHolds = 0
  let ourBreaks = 0
  let theirHolds = 0
  let theirBreaks = 0

  const startPoss = data.startingPossession || "offense"

  data.points.forEach((pt: GameSheetPoint, idx: number) => {
    if (pt.scorer === "us") ourScore++
    if (pt.scorer === "them") theirScore++

    let expectedPoss: "offense" | "defense" = startPoss
    if (idx > 0) {
      const prev = data.points[idx - 1]
      if (prev.scorer === "us") expectedPoss = "defense"
      else if (prev.scorer === "them") expectedPoss = "offense"
    }

    if (pt.scorer === "us") {
      if (pt.isCleanHold || (expectedPoss === "offense" && !pt.isCleanBreak)) {
        ourHolds++
      } else if (pt.isCleanBreak || expectedPoss === "defense") {
        ourBreaks++
      }
    } else if (pt.scorer === "them") {
      if (expectedPoss === "defense") {
        theirHolds++
      } else {
        theirBreaks++
      }
    }
  })

  return {
    sheet,
    ourScore,
    theirScore,
    ourHolds,
    ourBreaks,
    theirHolds,
    theirBreaks,
    totalPoints: ourScore + theirScore,
  }
}

type PointOutcome = "hold" | "broken" | "break" | "theirHold"

/**
 * Classifies a scored point by who started on offense and who scored.
 * Mirrors the hold/break logic in deriveGameStats. Returns null for unscored points.
 *  - hold:      we started on O and scored
 *  - broken:    we started on O and they scored
 *  - break:     we started on D and scored
 *  - theirHold: we started on D and they scored
 */
function getPointOutcome(data: GameSheetData, idx: number): PointOutcome | null {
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

function aggregatePlayerStats(
  sheets: GameSheetRow[], // should already be pre-filtered to finalized, non-excluded
  rosterPlayers: RosterPlayer[]
): PlayerSeasonStats[] {
  const statsMap = new Map<string, PlayerSeasonStats>()

  // Seed with all roster players so everyone shows even with 0 stats
  rosterPlayers.forEach((rp) => {
    statsMap.set(rp.id, {
      playerId: rp.id,
      displayName: rp.display_name,
      jerseyNumber: rp.jersey_number,
      gender: rp.gender,
      gamesPlayed: 0,
      pointsPlayed: 0,
      goals: 0,
      assists: 0,
      totalPoints: 0,
      dBlocks: 0,
      throwaways: 0,
      drops: 0,
      plusMinus: 0,
      offPoints: 0,
      holds: 0,
      defPoints: 0,
      breaks: 0,
      notes: [],
    })
  })

  sheets.forEach((sheet) => {
    const data = sheet.sheet_data

    // Build a playerId → displayName map from this sheet's player slots
    // (handles players removed from roster but recorded in old sheets)
    const sheetPlayerNames = new Map<string, string>()
    data.players.forEach((p) => {
      if (p?.playerId) sheetPlayerNames.set(p.playerId, p.displayName)
    })

    const playersInThisGame = new Set<string>()

    data.points.forEach((pt: GameSheetPoint, idx: number) => {
      const outcome = getPointOutcome(data, idx)

      pt.playerIds.forEach((pid) => {
        if (!statsMap.has(pid)) {
          // Player not in current roster — still track them
          statsMap.set(pid, {
            playerId: pid,
            displayName: sheetPlayerNames.get(pid) ?? pid,
            jerseyNumber: null,
            gender: "",
            gamesPlayed: 0,
            pointsPlayed: 0,
            goals: 0,
            assists: 0,
            totalPoints: 0,
            dBlocks: 0,
            throwaways: 0,
            drops: 0,
            plusMinus: 0,
            offPoints: 0,
            holds: 0,
            defPoints: 0,
            breaks: 0,
            notes: [],
          })
        }
        playersInThisGame.add(pid)
        const entry = statsMap.get(pid)!
        entry.pointsPlayed++

        if (outcome === "hold" || outcome === "broken") {
          entry.offPoints++
          if (outcome === "hold") entry.holds++
        } else if (outcome === "break" || outcome === "theirHold") {
          entry.defPoints++
          if (outcome === "break") entry.breaks++
        }
      })

      if (pt.scorer === "us" && pt.goalScorerId) {
        const entry = statsMap.get(pt.goalScorerId)
        if (entry) entry.goals++
      }

      if (pt.assistPlayerId) {
        const entry = statsMap.get(pt.assistPlayerId)
        if (entry) entry.assists++
      }

      if (pt.playerStats) {
        Object.entries(pt.playerStats).forEach(([pid, ps]) => {
          const entry = statsMap.get(pid)
          if (entry) {
            entry.dBlocks += ps.dBlocks
            entry.throwaways += ps.throwaways
            entry.drops += ps.drops
          }
        })
      }
    })

    // Collect per-player notes from this sheet
    if (data.playerNotes) {
      const gameLabel = sheet.sheet_data.customTitle?.trim()
        || (sheet.opponent_name?.trim() ? `vs ${sheet.opponent_name.trim()}` : null)
        || sheet.id.slice(0, 6)
      Object.entries(data.playerNotes).forEach(([pid, note]) => {
        if (!note.trim()) return
        const entry = statsMap.get(pid)
        if (entry) {
          entry.notes.push({ gameLabel, note: note.trim() })
        }
      })
    }

    // Increment games played for everyone who logged at least 1 point in this sheet
    playersInThisGame.forEach((pid) => {
      const entry = statsMap.get(pid)
      if (entry) {
        entry.gamesPlayed++
      }
    })
  })

  return Array.from(statsMap.values())
    .filter((s) => s.pointsPlayed > 0)
    .map((s) => {
      s.totalPoints = s.goals + s.assists
      s.plusMinus = s.goals + s.assists + s.dBlocks - (s.throwaways + s.drops)
      return s
    })
    .sort((a, b) => b.pointsPlayed - a.pointsPlayed || (a.jerseyNumber ?? 999) - (b.jerseyNumber ?? 999))
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type PlayerSortField = "displayName" | "gamesPlayed" | "pointsPlayed" | "plusMinus" | "totalPoints" | "goals" | "assists" | "dBlocks" | "throwaways" | "drops" | "holdPct" | "breakPct"
type SortDirection = "asc" | "desc"
type StatDisplayMode = "totals" | "perGame" | "perPoint"

function getPlayerSortValue(ps: PlayerSeasonStats, field: PlayerSortField, mode: StatDisplayMode): number {
  if (field === "displayName") return 0
  if (field === "gamesPlayed") return ps.gamesPlayed
  // Hold/break rates are already ratios; -1 sorts players with no O/D points last (desc)
  if (field === "holdPct") return ps.offPoints > 0 ? ps.holds / ps.offPoints : -1
  if (field === "breakPct") return ps.defPoints > 0 ? ps.breaks / ps.defPoints : -1
  const raw = ps[field]
  if (mode === "perGame") return ps.gamesPlayed === 0 ? 0 : raw / ps.gamesPlayed
  if (mode === "perPoint") return ps.pointsPlayed === 0 ? 0 : raw / ps.pointsPlayed
  return raw
}

interface TrendStats {
  gameLabel: string
  posActions: number
  turnovers: number
  plusMinus: number
  pointsPlayed: number
}

function getPlayerTrend(playerId: string, sheets: GameSheetRow[]) {
  // Sort sheets chronologically by date, tie-breaking same-day games
  const sortedSheets = [...sheets].sort(compareSheetsChronologically)

  // Extract this player's stats for each game
  const gameStats: TrendStats[] = sortedSheets.map((sheet) => {
    const data = sheet.sheet_data
    const gameLabel = data.customTitle?.trim()
      || (sheet.opponent_name?.trim() ? `vs ${sheet.opponent_name.trim()}` : "Game")
    
    let goals = 0
    let assists = 0
    let dBlocks = 0
    let throwaways = 0
    let drops = 0
    let pointsPlayed = 0

    // Count points played in this game
    data.points.forEach((pt) => {
      if (pt.playerIds.includes(playerId)) {
        pointsPlayed++
        if (pt.goalScorerId === playerId) goals++
        if (pt.assistPlayerId === playerId) assists++
        if (pt.playerStats && pt.playerStats[playerId]) {
          const s = pt.playerStats[playerId]
          dBlocks += s.dBlocks || 0
          throwaways += s.throwaways || 0
          drops += s.drops || 0
        }
      }
    })

    const posActions = goals + assists + dBlocks
    const turnovers = throwaways + drops
    const plusMinus = posActions - turnovers

    return {
      gameLabel,
      posActions,
      turnovers,
      plusMinus,
      pointsPlayed,
    }
  }).filter((gs) => gs.pointsPlayed > 0)

  // Calculate Trend
  let trend: "up" | "down" | "stable" = "stable"
  let trendValue = 0

  if (gameStats.length >= 2) {
    const mid = Math.floor(gameStats.length / 2)
    const firstHalf = gameStats.slice(0, mid)
    const secondHalf = gameStats.slice(mid)

    const sum1 = firstHalf.reduce((sum, s) => sum + s.plusMinus, 0)
    const pts1 = firstHalf.reduce((sum, s) => sum + s.pointsPlayed, 0)
    const avg1 = pts1 > 0 ? sum1 / pts1 : 0

    const sum2 = secondHalf.reduce((sum, s) => sum + s.plusMinus, 0)
    const pts2 = secondHalf.reduce((sum, s) => sum + s.pointsPlayed, 0)
    const avg2 = pts2 > 0 ? sum2 / pts2 : 0

    trendValue = avg2 - avg1
    if (trendValue > 0.05) {
      trend = "up"
    } else if (trendValue < -0.05) {
      trend = "down"
    }
  }

  return {
    trend,
    trendValue,
    gameStats,
  }
}

function PlayerTrendChart({ gameStats }: { gameStats: TrendStats[] }) {
  if (gameStats.length === 0) {
    return (
      <p className="text-xs text-muted-foreground italic py-4">No points played in selected games to plot trend.</p>
    )
  }

  const width = 500
  const height = 150
  const paddingX = 40
  const paddingY = 25

  // Find max value to scale Y axis (with a baseline of at least 2)
  const maxVal = Math.max(
    ...gameStats.map((s) => s.posActions),
    ...gameStats.map((s) => s.turnovers),
    2
  )

  // Map each stats point to coordinate space
  const points = gameStats.map((s, i) => {
    const x = gameStats.length > 1
      ? paddingX + (i / (gameStats.length - 1)) * (width - paddingX * 2)
      : width / 2

    const yPos = height - paddingY - (s.posActions / maxVal) * (height - paddingY * 2)
    const yNeg = height - paddingY - (s.turnovers / maxVal) * (height - paddingY * 2)

    return {
      x,
      yPos,
      yNeg,
      label: s.gameLabel,
      posVal: s.posActions,
      negVal: s.turnovers,
    }
  })

  // Build SVG path strings
  let posPath = ""
  let negPath = ""

  if (points.length > 1) {
    posPath = `M ${points[0].x} ${points[0].yPos} ` + points.slice(1).map(p => `L ${p.x} ${p.yPos}`).join(" ")
    negPath = `M ${points[0].x} ${points[0].yNeg} ` + points.slice(1).map(p => `L ${p.x} ${p.yNeg}`).join(" ")
  }

  return (
    <div className="bg-card dark:bg-muted/10 rounded-xl p-3 border border-border/50 max-w-2xl">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
        <p className="text-xs font-bold text-foreground flex items-center gap-1">
          <span>📈 Performance Trajectory</span>
          <span className="text-[10px] text-muted-foreground font-normal">({gameStats.length} games played)</span>
        </p>
        <div className="flex items-center gap-3 text-[10px]">
          <span className="flex items-center gap-1 font-semibold text-emerald-600 dark:text-emerald-400">
            <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block" /> Good Stats (G+A+D)
          </span>
          <span className="flex items-center gap-1 font-semibold text-rose-600 dark:text-rose-400">
            <span className="w-2 h-2 rounded-full bg-rose-500 inline-block" /> Turnovers (T+D)
          </span>
        </div>
      </div>

      <div className="relative overflow-x-auto">
        <svg viewBox={`0 0 ${width} ${height}`} className="w-full min-w-[450px] h-[150px] select-none">
          {/* Grid lines */}
          {[0, 0.5, 1].map((ratio, idx) => {
            const y = paddingY + ratio * (height - paddingY * 2)
            const val = Math.round((1 - ratio) * maxVal)
            return (
              <g key={idx}>
                <line x1={paddingX} y1={y} x2={width - paddingX} y2={y} className="stroke-border/40" strokeDasharray="3,3" strokeWidth={1} />
                <text x={paddingX - 8} y={y + 4} className="fill-muted-foreground font-semibold tabular-nums text-[9px]" textAnchor="end">{val}</text>
              </g>
            )
          })}

          {/* SVG Paths */}
          {points.length > 1 && (
            <>
              <path d={posPath} className="stroke-emerald-500 fill-none" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
              <path d={negPath} className="stroke-rose-500 fill-none" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" strokeDasharray="2,2" />
            </>
          )}

          {/* Points & Labels */}
          {points.map((p, idx) => (
            <g key={idx}>
              <line x1={p.x} y1={paddingY} x2={p.x} y2={height - paddingY} className="stroke-border/20" strokeWidth={1} />
              <circle cx={p.x} cy={p.yPos} r={4} className="fill-emerald-500 stroke-background" strokeWidth={1.5} />
              <text x={p.x} y={p.yPos - 8} className="fill-emerald-600 dark:fill-emerald-400 font-bold tabular-nums text-[9px]" textAnchor="middle">{p.posVal}</text>

              <circle cx={p.x} cy={p.yNeg} r={4} className="fill-rose-500 stroke-background" strokeWidth={1.5} />
              <text x={p.x} y={p.yNeg + 13} className="fill-rose-600 dark:fill-rose-400 font-bold tabular-nums text-[9px]" textAnchor="middle">{p.negVal}</text>

              <text x={p.x} y={height - 8} className="fill-muted-foreground text-[8px] font-semibold" textAnchor="middle">
                {p.label.length > 12 ? p.label.slice(0, 10) + ".." : p.label}
              </text>
            </g>
          ))}
        </svg>
      </div>
    </div>
  )
}

export function SeasonStatsPanel({ teamName, sheets, players }: SeasonStatsPanelProps) {
  // All finalized sheets (isArchived). Non-finalized are excluded entirely from stats.
  const finalizedSheets = useMemo(
    () => sheets.filter((s) => s.sheet_data.isArchived),
    [sheets]
  )

  // Find all unique competition/league/tournament names across finalized sheets
  const uniqueTournaments = useMemo(() => {
    const set = new Set<string>()
    finalizedSheets.forEach((s) => {
      if (s.tournament_name?.trim()) {
        set.add(s.tournament_name.trim())
      }
    })
    return Array.from(set).sort()
  }, [finalizedSheets])

  const [selectedTournament, setSelectedTournament] = useState<string>("all")
  const [startDate, setStartDate] = useState<string>("")
  const [endDate, setEndDate] = useState<string>("")
  const [excludedSheetIds, setExcludedSheetIds] = useState<Record<string, boolean>>({})
  const [showGameFilter, setShowGameFilter] = useState<boolean>(false)

  // Filter finalized sheets that count toward stats (excludeFromStats === false/undefined, match event, not excluded, in date range)
  const includedSheets = useMemo(() => {
    return finalizedSheets.filter((s) => {
      if (s.sheet_data.excludeFromStats) return false

      // Competition/League/Tournament filter
      if (selectedTournament !== "all") {
        const matches = s.tournament_name?.trim().toLowerCase() === selectedTournament.trim().toLowerCase()
        if (!matches) return false
      }

      // Checkboxes filter
      if (excludedSheetIds[s.id]) return false

      // Date range filter
      const gameTime = s.game_date ? new Date(s.game_date).getTime() : new Date(s.created_at).getTime()
      if (startDate && gameTime < new Date(startDate).getTime()) return false
      if (endDate && gameTime > new Date(endDate).getTime()) return false

      return true
    })
  }, [finalizedSheets, selectedTournament, excludedSheetIds, startDate, endDate])

  // Get finalized sheets matching the selected competition and date range (for checkbox selection panel)
  const visibleCheckboxSheets = useMemo(() => {
    return finalizedSheets.filter((s) => {
      if (s.sheet_data.excludeFromStats) return false
      if (selectedTournament !== "all") {
        const matches = s.tournament_name?.trim().toLowerCase() === selectedTournament.trim().toLowerCase()
        if (!matches) return false
      }
      const gameTime = s.game_date ? new Date(s.game_date).getTime() : new Date(s.created_at).getTime()
      if (startDate && gameTime < new Date(startDate).getTime()) return false
      if (endDate && gameTime > new Date(endDate).getTime()) return false
      return true
    })
  }, [finalizedSheets, selectedTournament, startDate, endDate])

  const selectedVisibleCount = useMemo(() => {
    return visibleCheckboxSheets.filter((s) => !excludedSheetIds[s.id]).length
  }, [visibleCheckboxSheets, excludedSheetIds])

  const toggleSheetExclusion = (sheetId: string) => {
    setExcludedSheetIds((prev) => ({
      ...prev,
      [sheetId]: !prev[sheetId],
    }))
  }

  const handleSelectAllVisible = () => {
    setExcludedSheetIds((prev) => {
      const next = { ...prev }
      visibleCheckboxSheets.forEach((s) => {
        next[s.id] = false // false means not excluded (i.e. checked)
      })
      return next
    })
  }

  const handleDeselectAllVisible = () => {
    setExcludedSheetIds((prev) => {
      const next = { ...prev }
      visibleCheckboxSheets.forEach((s) => {
        next[s.id] = true // true means excluded (i.e. unchecked)
      })
      return next
    })
  }

  const includedGameStats = useMemo(() => {
    if (includedSheets.length === 0) return []
    return includedSheets.map(deriveGameStats)
  }, [includedSheets])

  const playerStats = useMemo(() => {
    return aggregatePlayerStats(includedSheets, players)
  }, [includedSheets, players])

  const [expandedPlayerId, setExpandedPlayerId] = useState<string | null>(null)
  const [statMode, setStatMode] = useState<StatDisplayMode>("totals")
  const [sortField, setSortField] = useState<PlayerSortField>("pointsPlayed")
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc")

  const isPerGame = statMode === "perGame"
  const isPerPoint = statMode === "perPoint"

  const handleSort = (field: PlayerSortField) => {
    if (sortField === field) {
      setSortDirection((prev) => (prev === "asc" ? "desc" : "asc"))
    } else {
      setSortField(field)
      setSortDirection(field === "displayName" ? "asc" : "desc")
    }
  }

  const sortedPlayerStats = useMemo(() => {
    return [...playerStats].sort((a, b) => {
      let cmp = 0
      if (sortField === "displayName") {
        cmp = a.displayName.localeCompare(b.displayName)
      } else {
        const valA = getPlayerSortValue(a, sortField, statMode)
        const valB = getPlayerSortValue(b, sortField, statMode)
        cmp = valA - valB
      }

      if (cmp === 0) {
        // Secondary sort: points played desc, then name asc
        cmp = b.pointsPlayed - a.pointsPlayed || a.displayName.localeCompare(b.displayName)
      }

      return sortDirection === "asc" ? cmp : -cmp
    })
  }, [playerStats, sortField, sortDirection, statMode])

  // Season record & totals — from included game stats
  const seasonWins = includedGameStats.filter((gs) => gs.ourScore > gs.theirScore).length
  const seasonLosses = includedGameStats.filter((gs) => gs.theirScore > gs.ourScore).length
  const seasonTies = includedGameStats.filter((gs) => gs.ourScore === gs.theirScore && gs.totalPoints > 0).length
  const seasonOurScore = includedGameStats.reduce((s, g) => s + g.ourScore, 0)
  const seasonTheirScore = includedGameStats.reduce((s, g) => s + g.theirScore, 0)
  const seasonHolds = includedGameStats.reduce((s, g) => s + g.ourHolds, 0)
  const seasonBreaks = includedGameStats.reduce((s, g) => s + g.ourBreaks, 0)
  const seasonOurOffPts = includedGameStats.reduce((s, g) => s + g.ourHolds + g.theirBreaks, 0)
  const seasonOurDefPts = includedGameStats.reduce((s, g) => s + g.ourBreaks + g.theirHolds, 0)
  const holdPct = seasonOurOffPts > 0 ? Math.round((seasonHolds / seasonOurOffPts) * 100) : null
  const breakPct = seasonOurDefPts > 0 ? Math.round((seasonBreaks / seasonOurDefPts) * 100) : null

  // Top-3 leader boards derived from player stats
  const top3Points = useMemo(
    () => [...playerStats].sort((a, b) => b.totalPoints - a.totalPoints || b.goals - a.goals).slice(0, 3),
    [playerStats]
  )
  const top3DBlocks = useMemo(
    () => [...playerStats].sort((a, b) => b.dBlocks - a.dBlocks).slice(0, 3).filter((p) => p.dBlocks > 0),
    [playerStats]
  )
  const top3Turns = useMemo(
    () => [...playerStats]
      .sort((a, b) => (b.throwaways + b.drops) - (a.throwaways + a.drops))
      .slice(0, 3)
      .filter((p) => p.throwaways + p.drops > 0),
    [playerStats]
  )

  if (sheets.length === 0) {
    return (
      <div className="py-12 text-center text-muted-foreground text-sm">
        No game sheets yet. Head to{" "}
        <a href="/sheet" className="underline text-primary">Sheets</a> to create your first game.
      </div>
    )
  }

  if (finalizedSheets.length === 0) {
    return (
      <div className="py-12 text-center text-muted-foreground text-sm">
        No finalized games yet. Finalize a game sheet to see stats here.
      </div>
    )
  }

  return (
    <div className="space-y-6 pb-8">
      {/* Page title */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <div>
            <h1 className="text-xl font-bold text-foreground">📈 Season Stats</h1>
            <p className="text-xs text-muted-foreground mt-0.5">{teamName} — finalized games</p>
          </div>
          {includedGameStats.length > 0 && (
            <div className="text-right">
              <div className="text-2xl font-extrabold text-foreground tabular-nums">
                {seasonWins}–{seasonLosses}{seasonTies > 0 ? `–${seasonTies}` : ""}
              </div>
              <div className="text-xs text-muted-foreground">W–L record</div>
            </div>
          )}
        </div>
        {/* Season summary strip */}
        {includedGameStats.length > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-border rounded-xl overflow-hidden border border-border">
            {[
              { label: "Points For–Against", value: `${seasonOurScore}–${seasonTheirScore}` },
              { label: "Games played", value: `${includedGameStats.length}` },
              { label: `Hold% (${seasonHolds}/${seasonOurOffPts})`, value: holdPct != null ? `${holdPct}%` : "—" },
              { label: `Break% (${seasonBreaks}/${seasonOurDefPts})`, value: breakPct != null ? `${breakPct}%` : "—" },
            ].map(({ label, value }) => (
              <div key={label} className="bg-card px-3 py-2.5 text-center">
                <div className="text-base font-extrabold tabular-nums text-foreground">{value}</div>
                <div className="text-[11px] text-muted-foreground mt-0.5 leading-tight">{label}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Filters Section */}
      <div className="bg-card rounded-xl border border-border p-4 space-y-4 shadow-xs">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide flex items-center gap-1">🏆 Competition / League</label>
            <select
              value={selectedTournament}
              onChange={(e) => {
                setSelectedTournament(e.target.value)
                setShowGameFilter(true)
              }}
              className="w-full rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary"
            >
              <option value="all">🌐 All Competitions & Leagues</option>
              {uniqueTournaments.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide flex items-center gap-1">📅 Start Date</label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => {
                setStartDate(e.target.value)
                setShowGameFilter(true)
              }}
              className="w-full rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary"
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide flex items-center gap-1">📅 End Date</label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => {
                setEndDate(e.target.value)
                setShowGameFilter(true)
              }}
              className="w-full rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary"
            />
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-border/40 pt-3">
          <button
            type="button"
            onClick={() => {
              setStartDate("")
              setEndDate("")
              setSelectedTournament("all")
              setExcludedSheetIds({})
            }}
            className="text-xs font-bold text-muted-foreground hover:text-foreground hover:underline transition-all"
          >
            Reset All Filters
          </button>

          <button
            type="button"
            onClick={() => setShowGameFilter((v) => !v)}
            className="px-4 py-2 text-xs font-semibold rounded-lg border border-border bg-card hover:bg-accent text-foreground transition-all flex items-center gap-2 shadow-xs"
          >
            <span>📋 Game Selection ({selectedVisibleCount}/{visibleCheckboxSheets.length})</span>
            <span className="text-[10px]">{showGameFilter ? "▲" : "▼"}</span>
          </button>
        </div>

        {/* Expandable game selection checklist */}
        {showGameFilter && visibleCheckboxSheets.length > 0 && (
          <div className="pt-3 border-t border-border/50 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                Select specific games to include:
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSelectAllVisible}
                  className="text-xs font-semibold text-primary hover:underline"
                >
                  Select All
                </button>
                <span className="text-muted-foreground/30 text-xs">|</span>
                <button
                  type="button"
                  onClick={handleDeselectAllVisible}
                  className="text-xs font-semibold text-primary hover:underline"
                >
                  Clear All
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2 max-h-[180px] overflow-y-auto pr-1">
              {visibleCheckboxSheets.map((s) => {
                const label = s.opponent_name ? `vs ${s.opponent_name}` : "Blank Game"
                const dateStr = s.game_date
                  ? new Date(s.game_date).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" })
                  : s.created_at
                  ? new Date(s.created_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })
                  : ""
                const eventLabel = s.tournament_name ? `[${s.tournament_name}]` : ""
                return (
                  <label
                    key={s.id}
                    className="flex items-center gap-2.5 p-2 rounded-lg border border-border/60 hover:bg-accent/40 cursor-pointer select-none transition-all text-xs text-foreground"
                  >
                    <input
                      type="checkbox"
                      checked={!excludedSheetIds[s.id]}
                      onChange={() => toggleSheetExclusion(s.id)}
                      className="rounded border-border text-primary focus:ring-primary/40 focus:ring-2 w-4 h-4 shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="font-bold truncate">{label}</p>
                      <p className="text-[10px] text-muted-foreground truncate font-medium">
                        {dateStr} {eventLabel}
                      </p>
                    </div>
                  </label>
                )
              })}
            </div>
          </div>
        )}
      </div>

      {includedSheets.length === 0 ? (
        <div className="py-12 text-center rounded-xl border border-dashed border-border bg-card">
          <p className="text-base font-semibold text-foreground">All games deselected</p>
          <p className="text-xs text-muted-foreground mt-1 max-w-sm mx-auto">
            You have filtered out all games. Please select at least one game or choose another competition to see statistics.
          </p>
        </div>
      ) : (
        <>
          {/* Top-3 leader boards */}
          {playerStats.length > 0 && (
            <div className="grid grid-cols-3 gap-3">
              {/* Points leaders (G+A) */}
              <div className="rounded-xl border border-border overflow-hidden">
                <div className="px-3 py-2 bg-muted/60 border-b border-border">
                  <span className="font-semibold text-xs text-foreground uppercase tracking-wide">🏆 Points (G+A)</span>
                </div>
                <div className="divide-y divide-border/50">
                  {top3Points.length === 0 ? (
                    <p className="px-3 py-3 text-xs text-muted-foreground">No data yet</p>
                  ) : top3Points.map((ps, i) => (
                    <div key={ps.playerId} className="flex items-center justify-between px-3 py-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-bold text-muted-foreground w-4 shrink-0">{i + 1}</span>
                        <span className="text-xs font-medium text-foreground truncate">{ps.displayName}</span>
                      </div>
                      <span className="text-sm font-extrabold tabular-nums text-foreground ml-2 shrink-0">{ps.totalPoints}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* D-Block leaders */}
              <div className="rounded-xl border border-border overflow-hidden">
                <div className="px-3 py-2 bg-muted/60 border-b border-border">
                  <span className="font-semibold text-xs text-foreground uppercase tracking-wide">🛡 D-Blocks</span>
                </div>
                <div className="divide-y divide-border/50">
                  {top3DBlocks.length === 0 ? (
                    <p className="px-3 py-3 text-xs text-muted-foreground">No data yet</p>
                  ) : top3DBlocks.map((ps, i) => (
                    <div key={ps.playerId} className="flex items-center justify-between px-3 py-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-bold text-muted-foreground w-4 shrink-0">{i + 1}</span>
                        <span className="text-xs font-medium text-foreground truncate">{ps.displayName}</span>
                      </div>
                      <span className="text-sm font-extrabold tabular-nums text-foreground ml-2 shrink-0">{ps.dBlocks}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Turns leaders (throwaways + drops) */}
              <div className="rounded-xl border border-border overflow-hidden">
                <div className="px-3 py-2 bg-muted/60 border-b border-border">
                  <span className="font-semibold text-xs text-foreground uppercase tracking-wide">💸 Turns</span>
                </div>
                <div className="divide-y divide-border/50">
                  {top3Turns.length === 0 ? (
                    <p className="px-3 py-3 text-xs text-muted-foreground">No data yet</p>
                  ) : top3Turns.map((ps, i) => (
                    <div key={ps.playerId} className="flex items-center justify-between px-3 py-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-bold text-muted-foreground w-4 shrink-0">{i + 1}</span>
                        <span className="text-xs font-medium text-foreground truncate">{ps.displayName}</span>
                      </div>
                      <span className="text-sm font-extrabold tabular-nums text-foreground ml-2 shrink-0">{ps.throwaways + ps.drops}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Player leaderboard */}
          {playerStats.length > 0 && (
        <div className="rounded-xl border border-border overflow-hidden">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between px-4 py-2.5 bg-muted/60 border-b border-border gap-2">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-sm text-foreground">Player Leaderboard</span>
              <span className="text-xs text-muted-foreground hidden sm:inline">finalized games only</span>
            </div>

            {/* Totals / Per Game / Per Point toggle */}
            <div className="flex items-center gap-1 bg-background/80 dark:bg-muted/40 p-0.5 rounded-lg border border-border text-xs self-start sm:self-auto">
              {(["totals", "perGame", "perPoint"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setStatMode(mode)}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                    statMode === mode
                      ? "bg-primary text-primary-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {mode === "totals" ? "Totals" : mode === "perGame" ? "Per Game" : "Per Point"}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border bg-muted/30 text-muted-foreground uppercase tracking-wide select-none">
                  {([
                    { key: "displayName" as const, label: "Player", align: "text-left" },
                    { key: "gamesPlayed" as const, label: "GP", align: "text-center" },
                    { key: "pointsPlayed" as const, label: isPerGame ? "Pts/G" : "Pts", align: "text-center" },
                    { key: "plusMinus" as const, label: isPerGame ? "+/-/G" : isPerPoint ? "+/-/Pt" : "+/-", align: "text-center" },
                    { key: "totalPoints" as const, label: isPerGame ? "G+A/G" : isPerPoint ? "G+A/Pt" : "G+A", align: "text-center" },
                    { key: "goals" as const, label: isPerGame ? "Goals/G" : isPerPoint ? "Goals/Pt" : "Goals", align: "text-center" },
                    { key: "assists" as const, label: isPerGame ? "Assists/G" : isPerPoint ? "Assists/Pt" : "Assists", align: "text-center" },
                    { key: "dBlocks" as const, label: isPerGame ? "Blocks/G" : isPerPoint ? "Blocks/Pt" : "Blocks", align: "text-center" },
                    { key: "throwaways" as const, label: isPerGame ? "T-Aways/G" : isPerPoint ? "T-Aways/Pt" : "T-Aways", align: "text-center" },
                    { key: "drops" as const, label: isPerGame ? "Drops/G" : isPerPoint ? "Drops/Pt" : "Drops", align: "text-center" },
                  ]).map(({ key, label, align }) => {
                    const isActive = sortField === key
                    return (
                      <th
                        key={key}
                        onClick={() => handleSort(key)}
                        className={`px-3 py-2 ${align} font-semibold cursor-pointer hover:bg-muted/60 transition-colors ${
                          isActive ? "text-foreground font-bold bg-muted/40" : ""
                        }`}
                        title={`Sort by ${label} (${isActive && sortDirection === "asc" ? "descending" : "ascending"})`}
                      >
                        <span className="inline-flex items-center gap-1">
                          {label}
                          <span className={`text-[10px] ${isActive ? "text-primary opacity-100" : "opacity-30"}`}>
                            {isActive ? (sortDirection === "asc" ? "▲" : "▼") : "⇅"}
                          </span>
                        </span>
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {sortedPlayerStats.map((ps, i) => {
                  const isExpanded = expandedPlayerId === ps.playerId
                  const rowBg = i % 2 === 0 ? "" : "bg-muted/10"
                  const gp = ps.gamesPlayed || 1
                  const pp = ps.pointsPlayed || 1

                  // Value formatters
                  const fmt = (n: number) =>
                    isPerGame ? (n / gp).toFixed(2) : isPerPoint ? (n / pp).toFixed(2) : String(n || "—")
                  const ptsVal = isPerGame ? (ps.pointsPlayed / gp).toFixed(1) : ps.pointsPlayed
                  const pmRaw = isPerGame ? ps.plusMinus / gp : isPerPoint ? ps.plusMinus / pp : ps.plusMinus
                  const pmDecimals = (isPerGame || isPerPoint) ? 2 : 0
                  const pmFormatted = pmRaw > 0
                    ? `+${pmRaw.toFixed(pmDecimals)}`
                    : pmRaw < 0
                    ? pmRaw.toFixed(pmDecimals)
                    : (isPerGame || isPerPoint) ? "0.00" : "0"
                  const gPlusAVal = fmt(ps.totalPoints)
                  const goalsVal = fmt(ps.goals)
                  const assistsVal = fmt(ps.assists)
                  const dBlocksVal = fmt(ps.dBlocks)
                  const turnsVal = fmt(ps.throwaways)
                  const dropsVal = fmt(ps.drops)

                  const { trend, trendValue, gameStats } = getPlayerTrend(ps.playerId, includedSheets)

                  return (
                    <React.Fragment key={ps.playerId}>
                      <tr className={`border-b border-border/50 ${isExpanded ? "" : "last:border-0"} ${rowBg}`}>
                        <td className="px-3 py-2 font-medium text-foreground">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <button
                              type="button"
                              onClick={() => setExpandedPlayerId(isExpanded ? null : ps.playerId)}
                              className="hover:underline font-bold text-left focus:outline-none flex items-center gap-1 text-foreground cursor-pointer"
                            >
                              <span className="text-muted-foreground/60 text-[9px] w-3 shrink-0">
                                {isExpanded ? "▼" : "▶"}
                              </span>
                              <span className="tabular-nums text-muted-foreground font-medium shrink-0 mr-1">
                                {ps.jerseyNumber != null ? `#${ps.jerseyNumber}` : ""}
                              </span>
                              <span className="truncate">{ps.displayName}</span>
                            </button>
                            {ps.gender && (
                              <span className="text-[10px] text-muted-foreground">({ps.gender})</span>
                            )}
                            {trend === "up" ? (
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 inline-flex items-center gap-0.5 shrink-0"
                                title={`Trending UP (+${trendValue.toFixed(2)} +/- per point between halves of their games)`}
                              >
                                ↗
                              </span>
                            ) : trend === "down" ? (
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-rose-100 text-rose-800 dark:bg-rose-950/40 dark:text-rose-300 inline-flex items-center gap-0.5 shrink-0"
                                title={`Trending DOWN (${trendValue.toFixed(2)} +/- per point between halves of their games)`}
                              >
                                ↘
                              </span>
                            ) : (
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-muted text-muted-foreground inline-flex items-center gap-0.5 shrink-0"
                                title="Stable Form"
                              >
                                →
                              </span>
                            )}
                            {ps.notes.length > 0 && (
                              <span className="text-[10px] text-violet-600 dark:text-violet-400 font-semibold shrink-0" title={`${ps.notes.length} coaching notes`}>
                                📝 {ps.notes.length}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-center tabular-nums text-muted-foreground font-medium">{ps.gamesPlayed}</td>
                        <td className="px-3 py-2 text-center font-bold tabular-nums text-foreground">{ptsVal}</td>
                        <td className="px-3 py-2 text-center tabular-nums font-semibold">
                          {pmRaw > 0 ? (
                            <span className="text-emerald-600 dark:text-emerald-400">{pmFormatted}</span>
                          ) : pmRaw < 0 ? (
                            <span className="text-rose-600 dark:text-rose-400">{pmFormatted}</span>
                          ) : (
                            <span className="text-muted-foreground">{isPerGame ? "0.0" : "0"}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-center tabular-nums font-semibold text-foreground">
                          {gPlusAVal}
                        </td>
                        <td className="px-3 py-2 text-center tabular-nums text-foreground">{goalsVal}</td>
                        <td className="px-3 py-2 text-center tabular-nums text-foreground">{assistsVal}</td>
                        <td className="px-3 py-2 text-center tabular-nums text-foreground">{dBlocksVal}</td>
                        <td className="px-3 py-2 text-center tabular-nums text-foreground">{turnsVal}</td>
                        <td className="px-3 py-2 text-center tabular-nums text-foreground">{dropsVal}</td>
                        <td
                          className="px-3 py-2 text-center tabular-nums text-foreground"
                          title={`Held ${ps.holds} of ${ps.offPoints} scored points that started on offense while on the field`}
                        >
                          {ps.offPoints > 0 ? (
                            <>
                              {Math.round((ps.holds / ps.offPoints) * 100)}%
                              <span className="text-[10px] text-muted-foreground ml-1">({ps.holds}/{ps.offPoints})</span>
                            </>
                          ) : "—"}
                        </td>
                        <td
                          className="px-3 py-2 text-center tabular-nums text-foreground"
                          title={`Broke ${ps.breaks} of ${ps.defPoints} scored points that started on defense while on the field`}
                        >
                          {ps.defPoints > 0 ? (
                            <>
                              {Math.round((ps.breaks / ps.defPoints) * 100)}%
                              <span className="text-[10px] text-muted-foreground ml-1">({ps.breaks}/{ps.defPoints})</span>
                            </>
                          ) : "—"}
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr className={`border-b border-border/50 last:border-0 ${rowBg}`}>
                          <td colSpan={12} className="px-4 py-3 bg-muted/20 dark:bg-muted/5">
                            <div className="flex flex-col md:flex-row gap-4 items-stretch justify-between">
                              {/* Left column: Trend Line chart */}
                              <div className="flex-1 min-w-0">
                                <PlayerTrendChart gameStats={gameStats} />
                              </div>

                              {/* Right column: Coaching notes */}
                              {ps.notes.length > 0 && (
                                <div className="md:w-72 shrink-0 border-t md:border-t-0 md:border-l border-border/50 pt-3 md:pt-0 md:pl-4 space-y-2">
                                  <p className="text-xs font-bold text-violet-600 dark:text-violet-400 flex items-center gap-1">
                                    <span>📝 Coaching Notes ({ps.notes.length})</span>
                                  </p>
                                  <div className="space-y-2 max-h-[140px] overflow-y-auto pr-1">
                                    {ps.notes.map(({ gameLabel, note }, ni) => (
                                      <div key={ni} className="text-xs bg-violet-500/5 p-2 rounded-lg border border-violet-500/10">
                                        <p className="font-bold text-[10px] text-violet-600 dark:text-violet-400 uppercase tracking-wider mb-0.5">{gameLabel}</p>
                                        <p className="text-foreground whitespace-pre-wrap leading-relaxed">{note}</p>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
        </>
      )}
    </div>
  )
}
