// In-app scheduler: a 60s tick that runs Dreaming and Brain-Freeze when their configured
// local time is reached. Started by the API server after it begins listening. All schedule
// config comes from the app_settings table (edited in the UI), so no restart is needed to
// change times. Each job updates its own lastRun, so a job fires at most once per scheduled day.
import { getSettings, markLastRun } from "./settings.js";
import { dream } from "./dream.js";
import { reflect } from "./reflect.js";
import { forget } from "./forget.js";
import { freeze, pruneSnapshots } from "./freeze.js";

const TICK_MS = 60_000;

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

// Is a job due to run now, given its time-of-day, cadence, and last run?
export function isDue(time: string, everyNDays: number, lastRun: string | null, now = new Date()): boolean {
  const [hh, mm] = time.split(":").map(Number);
  if (Number.isNaN(hh) || Number.isNaN(mm)) return false;
  const scheduledToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  if (now < scheduledToday) return false; // not yet time today

  if (lastRun) {
    const last = new Date(lastRun);
    if (last >= scheduledToday) return false; // already ran on/after today's slot
    const daysSince = Math.floor((startOfDay(now) - startOfDay(last)) / 86_400_000);
    if (daysSince < Math.max(1, everyNDays)) return false; // cadence not elapsed
  }
  return true;
}

let busy = false;

async function tick(): Promise<void> {
  if (busy) return; // never overlap a long dream with the next tick
  busy = true;
  try {
    const s = await getSettings();
    const now = new Date();

    if (s.freeze.enabled && isDue(s.freeze.time, s.freeze.everyNDays, s.freeze.lastRun, now)) {
      try {
        await freeze("scheduled");
        await pruneSnapshots(s.freeze.retentionDays);
        await markLastRun("freeze", new Date().toISOString());
        console.error("[scheduler] freeze completed");
      } catch (e) {
        console.error("[scheduler] freeze failed:", (e as Error).message);
      }
    }

    if (s.dream.enabled && isDue(s.dream.time, s.dream.everyNDays, s.dream.lastRun, now)) {
      try {
        const report = await dream(); // dream() sets its own lastRun on success
        console.error("[scheduler] dream completed:", JSON.stringify(report));
      } catch (e) {
        console.error("[scheduler] dream failed:", (e as Error).message);
      }
    }

    if (s.reflect.enabled && isDue(s.reflect.time, s.reflect.everyNDays, s.reflect.lastRun, now)) {
      try {
        const report = await reflect(); // reflect() sets its own lastRun on success
        console.error("[scheduler] reflect completed:", JSON.stringify(report));
      } catch (e) {
        console.error("[scheduler] reflect failed:", (e as Error).message);
      }
    }

    if (s.forget.enabled && isDue(s.forget.time, s.forget.everyNDays, s.forget.lastRun, now)) {
      try {
        const report = await forget(); // forget() sets its own lastRun on success
        console.error("[scheduler] forget completed:", JSON.stringify(report));
      } catch (e) {
        console.error("[scheduler] forget failed:", (e as Error).message);
      }
    }
  } catch (e) {
    console.error("[scheduler] tick error:", (e as Error).message);
  } finally {
    busy = false;
  }
}

export function startScheduler(): NodeJS.Timeout {
  console.error("[scheduler] started (60s tick)");
  // Run one tick shortly after startup, then on the interval.
  setTimeout(() => void tick(), 5_000);
  const handle = setInterval(() => void tick(), TICK_MS);
  handle.unref?.(); // don't keep the process alive solely for the timer
  return handle;
}
