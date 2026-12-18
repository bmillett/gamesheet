import type { GameSheetData } from "@/types/types"

/** Minimal shape needed to order sheets chronologically. */
export interface OrderableSheet {
  id: string
  game_date?: string | null
  created_at?: string
  sheet_data: GameSheetData
}

/** Sheets that were just created client-side have no created_at yet; treat them as newest. */
const NEWEST = Number.MAX_SAFE_INTEGER

/** Extracts a trailing game number from a title, e.g. "Week 3 Game 2" / "Gm2" / "G 2" -> 2 */
function parseTitleGameNumber(title: string | undefined): number | null {
  const m = title?.trim().match(/\b(?:game|gm|g)\s*#?\s*(\d+)\s*$/i)
  return m ? parseInt(m[1], 10) : null
}

/** Calendar-day sort key for a sheet (game_date, else the day it was created). */
function sheetDayKey(s: OrderableSheet): number {
  if (s.game_date) return new Date(s.game_date).getTime() // YYYY-MM-DD -> UTC midnight
  if (!s.created_at) return NEWEST
  // No game date: use the calendar day of creation so same-day sheets still tie
  const c = new Date(s.created_at)
  return Date.UTC(c.getFullYear(), c.getMonth(), c.getDate())
}

/**
 * Chronological comparator (oldest first). game_date has no time of day, so same-day games are
 * tie-broken by: explicit gameNumber, trailing number in the title, created_at, then id.
 * (updated_at is intentionally not used — it changes on every edit.)
 */
export function compareSheetsChronologically(a: OrderableSheet, b: OrderableSheet): number {
  const ta = sheetDayKey(a)
  const tb = sheetDayKey(b)
  if (ta !== tb) return ta - tb

  const na = a.sheet_data.gameNumber
  const nb = b.sheet_data.gameNumber
  if (na != null && nb != null && na !== nb) return na - nb

  const tna = parseTitleGameNumber(a.sheet_data.customTitle)
  const tnb = parseTitleGameNumber(b.sheet_data.customTitle)
  if (tna != null && tnb != null && tna !== tnb) return tna - tnb

  const ca = a.created_at ? new Date(a.created_at).getTime() : NEWEST
  const cb = b.created_at ? new Date(b.created_at).getTime() : NEWEST
  if (ca !== cb) return ca < cb ? -1 : 1

  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}
