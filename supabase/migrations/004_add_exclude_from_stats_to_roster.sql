-- Add per-player "exclude from stats" default (e.g. subs) to roster_players
-- Run this against any existing database created from 001_initial.sql
ALTER TABLE public.roster_players ADD COLUMN IF NOT EXISTS exclude_from_stats BOOLEAN NOT NULL DEFAULT false;
