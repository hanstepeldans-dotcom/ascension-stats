/**
 * Fanvue background sync scheduler.
 *
 * Mirrors the Infloww scheduler: every FANVUE_SYNC_INTERVAL_MS (default 5 min)
 * it syncs the last few days — and once a day the whole month — for each Fanvue provider
 * connection, so the dashboard stays current without anyone clicking "Sync".
 *
 * Notes:
 *   • Non-overlapping: a tick is skipped if the previous run is still going.
 *   • No-op when no Fanvue connection is CONNECTED.
 *   • On a Render instance that idles/spins down, the interval dies with it —
 *     use a paid instance or an external cron hitting POST /api/fanvue/sync.
 */

import { prisma } from "@/lib/db";
import { runFanvueSync, type RunFanvueSyncResult } from "./run-sync";
import { getFreshFanvueAccessToken, markFanvueError } from "./token";

const PROVIDER = "FANVUE";
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;

/** True only for auth failures that genuinely need a reconnect (bad refresh token). */
function isAuthError(msg: string): boolean {
  const m = msg.toLowerCase();
  return (
    m.includes("invalid_grant") ||
    m.includes("invalid_client") ||
    m.includes("no fanvue refresh token") ||
    m.includes("reconnect") ||
    m.includes("token refresh failed")
  );
}
const MIN_INTERVAL_MS = 60 * 1000;
// The whole month takes hundreds of requests, which does not fit Fanvue's 200/min
// limit every 5 minutes. So normal runs only pull recent days, and a full month
// pull runs once a day to pick up anything missed during an outage.
const FULL_SYNC_EVERY_MS = 24 * 60 * 60 * 1000;
const FULL_SYNC_RETRY_MS = 60 * 60 * 1000;

export type FanvueSyncStatus = {
  running: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastOk: boolean | null;
  lastError: string | null;
  connectionsSynced: number;
  /** Creators whose fetch failed in the last run — their numbers are stale. */
  creatorsFailed: number;
  lastPeriod: "recent" | "month" | null;
  runCount: number;
  intervalMs: number;
};

const g = globalThis as unknown as {
  __fanvueScheduler?: {
    timer: ReturnType<typeof setInterval> | null;
    nextFullSyncAt: number;
    status: FanvueSyncStatus;
  };
};

function getIntervalMs(): number {
  const raw = parseInt(process.env.FANVUE_SYNC_INTERVAL_MS ?? "", 10);
  if (Number.isFinite(raw) && raw >= MIN_INTERVAL_MS) return raw;
  return DEFAULT_INTERVAL_MS;
}

function state() {
  if (!g.__fanvueScheduler) {
    g.__fanvueScheduler = {
      timer: null,
      nextFullSyncAt: 0,
      status: {
        running: false,
        lastStartedAt: null,
        lastFinishedAt: null,
        lastOk: null,
        lastError: null,
        connectionsSynced: 0,
        creatorsFailed: 0,
        lastPeriod: null,
        runCount: 0,
        intervalMs: getIntervalMs(),
      },
    };
  }
  return g.__fanvueScheduler;
}

export function getFanvueSyncStatus(): FanvueSyncStatus {
  return { ...state().status, intervalMs: getIntervalMs() };
}

/**
 * Sync every CONNECTED Fanvue connection now. Non-overlapping: returns null if a
 * run is already in progress.
 */
export async function runFanvueSyncNow(): Promise<RunFanvueSyncResult[] | null> {
  const s = state();
  // Stuck-run guard: take over a run that's been "running" too long (it hung),
  // rather than skipping every future run forever.
  const MAX_RUN_MS = 30 * 60 * 1000;
  if (s.status.running) {
    const started = s.status.lastStartedAt ? Date.parse(s.status.lastStartedAt) : 0;
    if (started && Date.now() - started < MAX_RUN_MS) return null;
    console.warn("[fanvue-scheduler] previous run appears stuck — taking over");
  }

  s.status.running = true;
  s.status.lastStartedAt = new Date().toISOString();
  s.status.lastError = null;
  // First run after boot is always "recent" so today's numbers are right quickly.
  const period = s.status.runCount > 0 && Date.now() >= s.nextFullSyncAt ? "month" : "recent";
  s.status.lastPeriod = period;
  let creatorsFailed = 0;
  try {
    // Retry ANY connection that still has a refresh token — including ones left in
    // ERROR by a transient failure. A refresh token means we can recover on our own,
    // so a one-off Fanvue 503/429 must not permanently disable auto-sync.
    const connections = await prisma.providerConnection.findMany({
      where: { provider: PROVIDER, NOT: { refreshToken: null } },
      select: { id: true, userId: true },
    });

    const results: RunFanvueSyncResult[] = [];
    let synced = 0;
    for (const conn of connections) {
      try {
        // Fanvue tokens expire after ~1h — always refresh before syncing.
        // getFreshFanvueAccessToken sets status back to CONNECTED on success.
        const accessToken = await getFreshFanvueAccessToken(conn.id);
        const result = await runFanvueSync(conn.userId, accessToken, period);
        results.push(result);
        synced++;
        if (result.creatorsFailedToFetch > 0) {
          // Failed creators keep their old rows, so the totals are too low: report it.
          creatorsFailed += result.creatorsFailedToFetch;
          s.status.lastError = `${result.creatorsFailedToFetch} of ${result.creatorsUpserted} creators failed to sync`;
        }
      } catch (err) {
        s.status.lastError = err instanceof Error ? err.message : String(err);
        console.error(`[fanvue-scheduler] sync failed for user ${conn.userId}:`, s.status.lastError);
        // Only flag ERROR when the REFRESH itself failed (auth → needs reconnect).
        // Transient downstream errors (503/429/network) are just logged and retried
        // next cycle, so they never freeze the dashboard.
        if (isAuthError(s.status.lastError)) {
          await markFanvueError(conn.userId, s.status.lastError);
        }
      }
    }
    s.status.connectionsSynced = synced;
    s.status.creatorsFailed = creatorsFailed;
    s.status.lastOk = s.status.lastError === null;
    if (period === "month") {
      s.nextFullSyncAt = Date.now() + (s.status.lastOk ? FULL_SYNC_EVERY_MS : FULL_SYNC_RETRY_MS);
    }
    return results;
  } catch (err) {
    s.status.lastOk = false;
    s.status.lastError = err instanceof Error ? err.message : String(err);
    console.error("[fanvue-scheduler] run failed:", s.status.lastError);
    return null;
  } finally {
    s.status.running = false;
    s.status.lastFinishedAt = new Date().toISOString();
    s.status.runCount += 1;
  }
}

/** Start the recurring Fanvue sync. Idempotent — safe to call once on boot. */
export function startFanvueScheduler(): void {
  const s = state();
  if (s.timer) return;

  const intervalMs = getIntervalMs();
  console.log(`[fanvue-scheduler] starting — every ${Math.round(intervalMs / 1000)}s`);

  // First run shortly after boot (offset from the Infloww kick so they don't collide).
  setTimeout(() => {
    void runFanvueSyncNow();
  }, 20_000);

  s.timer = setInterval(() => {
    void runFanvueSyncNow();
  }, intervalMs);

  if (typeof s.timer.unref === "function") s.timer.unref();
}
