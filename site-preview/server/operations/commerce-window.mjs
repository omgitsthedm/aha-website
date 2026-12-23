import { allowIdle, completedIdleJobs, logIdleDiagnostic } from "./idle-window.mjs";
import { commerceHealth, runCommerceMonitor } from "./commerce.mjs";
import { commerceConfiguration } from "./commerce-config.mjs";

const key = "completed-worker-window-v1";
const minute = 60_000;
const workers = ["fulfillment", "notifications", "square-recovery"];

async function workersCompleted(db, since, tracking) {
  const done = await db.sql`SELECT job FROM aha_commerce_workers
    WHERE last_started_at >= ${since.toISOString()}::timestamptz
      AND last_succeeded_at >= last_started_at
      AND last_succeeded_at <= now()
      AND (last_failed_at IS NULL OR last_failed_at < last_started_at)`;
  const required = tracking
    ? [...workers, "shipment-tracking"] : workers;
  return required.every(job => done.some(row => row.job === job));
}

// Only count jobs that started AND completed during this exact UTC worker minute.
// A late, failed or skipped job leaves the independent monitor responsible.
export async function prepareWindow({ db, store, env, deployId, now = () => new Date() }) {
  const start = now();
  if (!deployId || start.getUTCMinutes() % 15 !== 7) return false;
  const since = new Date(Math.floor(start.getTime() / minute) * minute);
  const tracking = env.get("AHA_TRACKING_ENABLED") === "true";
  if (!await workersCompleted(db, since, tracking)) return false;

  // Do not dispatch alerts here. A problem goes to the regular monitor for
  // an independent recheck with its existing alert and deduplication rules.
  const report = await commerceHealth({ db, env, now, checkMonitor: false });
  if (!report.ok || now() - since >= minute) return false;
  await runCommerceMonitor({ db, env, now, inspect: async () => report });
  await allowIdle({ db, store, deployId, report, tracking, now: now().getTime(), observe: since.getUTCMinutes() === 7 ? logIdleDiagnostic : undefined });
  await store.setJSON(key, { deployId, tracking, report });
  return true;
}

async function readCheckpoint(store) {
  let timer;
  try {
    return await Promise.race([
      store.get(key, { type: "json" }),
      new Promise(resolve => { timer = setTimeout(resolve, 1000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Never treat the general 20-minute dashboard cache as proof of this run.
export async function monitorWindow({ getDb, getStore, env, deployId, now = () => new Date() }) {
  const current = now();
  if (deployId && current.getUTCMinutes() % 15 === 8) {
    try {
      const saved = await readCheckpoint(getStore());
      const report = saved?.report;
      const checked = Date.parse(report?.checkedAt);
      const currentConfig = commerceConfiguration(env);
      const expected = Object.keys(currentConfig.checks)
        .concat("delivery_webhook_configured", "monitor_configured");
      if (saved?.deployId === deployId && report?.ok === true &&
          saved.tracking === (env.get("AHA_TRACKING_ENABLED") === "true") &&
          currentConfig.acceptingOrders && env.get("RESEND_WEBHOOK_SECRET") && env.get("AHA_COMMERCE_MONITOR_TOKEN") &&
          Array.isArray(report.problems) && report.problems.length === 0 &&
          expected.every(name => report.checks?.[name] === true) &&
          Object.values(report.checks).every(value => value === true) &&
          Math.floor(checked / minute) === Math.floor(current.getTime() / minute) - 1 &&
          current - checked <= minute * 1.5) return report;
    } catch { /* The checkpoint is optional. Continue with a live check. */ }
  }
  const db = getDb();
  const idleJobs = await completedIdleJobs(getStore, deployId, current);
  const report = await runCommerceMonitor({ db, env, now,
    inspect: options => commerceHealth({ ...options, idleJobs }) });
  // A worker may have finished after the eight-second probe. Use this
  // independent result only if all required workers also finished this hour.
  if (report.ok && current.getUTCMinutes() === 8 && deployId) {
    try {
      const since = new Date((Math.floor(current.getTime() / minute) - 1) * minute);
      const tracking = env.get("AHA_TRACKING_ENABLED") === "true";
      if (await workersCompleted(db, since, tracking)) {
        await allowIdle({db, store:getStore(), deployId, report, tracking, now:now().getTime(), observe:logIdleDiagnostic});
      }
    } catch { /* Never change the outcome of the actual monitor. */ }
  }
  return report;
}
