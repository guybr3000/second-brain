// App settings persisted in the app_settings table under a single key ("schedules").
// The UI reads/writes these; the scheduler reads them each tick. Defaults are deep-merged
// so new fields appear automatically without a migration.
import { query } from "./db.js";
import { config } from "./config.js";

export interface DreamSettings {
  enabled: boolean;
  time: string; // "HH:MM" local time
  everyNDays: number;
  mergeThreshold: number; // cosine sim above which memories are merged
  linkThreshold: number; // cosine sim above which related-links are created
  maxRefine: number; // cap on per-run refinements
  lastRun: string | null; // ISO timestamp of the last completed run
}

export interface FreezeSettings {
  enabled: boolean;
  time: string;
  everyNDays: number;
  retentionDays: number;
  lastRun: string | null;
}

export interface ReflectSettings {
  enabled: boolean;
  time: string;
  everyNDays: number;
  batch: number; // max session_log rows mined per run
  lastRun: string | null;
}

export interface ForgetSettings {
  enabled: boolean;
  time: string;
  everyNDays: number;
  staleDays: number; // age (and idle) threshold for archiving low-value memories
  maxArchive: number; // cap archived per run
  contradictions: boolean; // also auto-supersede + archive contradicted memories
  lastRun: string | null;
}

export interface Schedules {
  dream: DreamSettings;
  freeze: FreezeSettings;
  reflect: ReflectSettings;
  forget: ForgetSettings;
}

const DEFAULTS: Schedules = {
  dream: {
    enabled: false,
    time: "03:00",
    everyNDays: 1,
    mergeThreshold: 0.9,
    linkThreshold: 0.72,
    maxRefine: 20,
    lastRun: null,
  },
  freeze: {
    enabled: false,
    time: "04:00",
    everyNDays: 1,
    retentionDays: 7,
    lastRun: null,
  },
  reflect: {
    enabled: false,
    time: "02:30",
    everyNDays: 1,
    batch: 20,
    lastRun: null,
  },
  forget: {
    enabled: false,
    time: "03:45",
    everyNDays: 7,
    staleDays: 90,
    maxArchive: 50,
    contradictions: true,
    lastRun: null,
  },
};

const KEY = "schedules";

// Shallow-per-section merge: stored values override defaults, but missing fields fall back.
function mergeDefaults(stored: Partial<Schedules> | undefined): Schedules {
  return {
    dream: { ...DEFAULTS.dream, ...(stored?.dream ?? {}) },
    freeze: { ...DEFAULTS.freeze, ...(stored?.freeze ?? {}) },
    reflect: { ...DEFAULTS.reflect, ...(stored?.reflect ?? {}) },
    forget: { ...DEFAULTS.forget, ...(stored?.forget ?? {}) },
  };
}

export async function getSettings(): Promise<Schedules> {
  const res = await query<{ value: Partial<Schedules> }>(
    `SELECT value FROM app_settings WHERE key = $1`,
    [KEY],
  );
  return mergeDefaults(res.rows[0]?.value);
}

// Patch is a deep-ish partial: { dream?: Partial<DreamSettings>, freeze?: Partial<FreezeSettings> }.
export async function updateSettings(patch: {
  dream?: Partial<DreamSettings>;
  freeze?: Partial<FreezeSettings>;
  reflect?: Partial<ReflectSettings>;
  forget?: Partial<ForgetSettings>;
}): Promise<Schedules> {
  const current = await getSettings();
  const next: Schedules = {
    dream: { ...current.dream, ...(patch.dream ?? {}) },
    freeze: { ...current.freeze, ...(patch.freeze ?? {}) },
    reflect: { ...current.reflect, ...(patch.reflect ?? {}) },
    forget: { ...current.forget, ...(patch.forget ?? {}) },
  };
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [KEY, JSON.stringify(next)],
  );
  return next;
}

// Persist just the lastRun marker for a job (used by the scheduler/CLIs).
export async function markLastRun(job: "dream" | "freeze" | "reflect" | "forget", iso: string): Promise<void> {
  await updateSettings({ [job]: { lastRun: iso } } as any);
}

// ---- Ranking weights (live-tunable from the UI; defaults come from config.ranking) ----
export interface RankingSettings {
  wImportance: number;
  wRecency: number;
  wAccess: number;
  halfLifeDays: number;
  graphBoost: number;
}

const RANKING_KEY = "ranking";

export async function getRanking(): Promise<RankingSettings> {
  const res = await query<{ value: Partial<RankingSettings> }>(
    `SELECT value FROM app_settings WHERE key = $1`,
    [RANKING_KEY],
  );
  return { ...config.ranking, ...(res.rows[0]?.value ?? {}) };
}

export async function updateRanking(patch: Partial<RankingSettings>): Promise<RankingSettings> {
  const next = { ...(await getRanking()), ...patch };
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [RANKING_KEY, JSON.stringify(next)],
  );
  return next;
}
