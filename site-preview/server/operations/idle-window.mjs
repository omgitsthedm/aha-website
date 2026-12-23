// SQL remains authoritative. The only fast path is a short, revocable proof
// of empty queues after real work. Never renew it from another idle check.
import { randomUUID } from "node:crypto";
import { snapshotStore } from "./health-snapshot.mjs";
import { commerceConfiguration } from "./commerce-config.mjs";
import { heartbeat } from "./heartbeat.mjs";

const minute = 60000;
const activityKey = "activity-v1";
const leaseKey = "empty-window-v1";
const jobs = ["fulfillment", "notifications", "square-recovery", "shipment-tracking"];
const bounded = async (promise) => {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("idle_store_timeout")), 900);
    })]);
  } finally { clearTimeout(timer); }
};
const get = (store, key) => bounded(store.get(key, { type: "json" }));

// No customer data. A signal may only cancel an optimization, never queue
// a transaction or delay a response. All jobs still wake at :07 each hour.
export async function signalActivity(open = snapshotStore) {
  try {
    await bounded(open().setJSON(activityKey, { at: Date.now(), id: randomUUID() }));
    return true;
  } catch { return false; }
}
export function observeWrite(request, context, mayReconcile = false) {
  if (!mayReconcile && ["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
  const task = signalActivity();
  if (typeof context.waitUntil === "function") {
    try { context.waitUntil(task); return; } catch { /* await the bounded write */ }
  }
  return task;
}

// Diagnostics never carry record IDs, timestamps, counts, payloads, or exceptions.
// A reporting failure must not change the existing idle/fallback decision.
const flagNames = ["checkout", "fulfillment", "notifications", "square_events", "commerce_events", "tracking", "recent_receipt"];
function diagnostic(observe, reason, flags) {
  try { observe?.(reason, flags); } catch { /* Optional diagnostics are never authority. */ }
}
export function logIdleDiagnostic(reason, flags) {
  console.info("commerce_idle_diagnostic", JSON.stringify(flags ? { reason, flags } : { reason }));
}

export async function allowIdle({db, store, deployId, report, tracking, now = Date.now(), observe}) {
  const reject = (reason, flags) => { diagnostic(observe, reason, flags); return false; };
  try {
    const stamp = Date.parse(report?.checkedAt);
    if (!deployId || !report?.ok || report.problems?.length !== 0 || !Number.isFinite(stamp) ||
        stamp > now || now - stamp > minute || ![7,8].includes(new Date(stamp).getUTCMinutes())) return reject("grant_report_invalid");
    const activity = await get(store, activityKey);
    if (activity !== null && (!activity?.id || !Number.isFinite(activity.at) || activity.at > stamp - 2 * minute)) return reject("grant_recent_or_invalid_activity");
    // Include items not old enough to have caused an alert. A missing
    // callback, unprocessed event or in-flight order keeps regular polling.
    const [row] = await db.sql`SELECT
      EXISTS(SELECT 1 FROM aha_checkout_sessions WHERE state IN ('processing','unknown')) AS checkout,
      EXISTS(SELECT 1 FROM aha_fulfillment_orders WHERE state NOT IN ('ignored','shipped')) AS fulfillment,
      EXISTS(SELECT 1 FROM aha_order_notifications WHERE state <> 'sent') AS notifications,
      EXISTS(SELECT 1 FROM aha_fulfillment_square_events WHERE processed_at IS NULL) AS square_events,
      EXISTS(SELECT 1 FROM aha_commerce_events WHERE processed_at IS NULL) AS commerce_events,
      -- Older labels may never get a carrier scan. Only a completed
      -- fulfillment AND its delivered milestone can retire that work.
      EXISTS(SELECT 1 FROM aha_shipment_tracking t WHERE NOT EXISTS (
        SELECT 1 FROM aha_fulfillment_orders f
        JOIN aha_order_milestones m ON m.square_order_id=f.square_order_id AND m.stage='delivered'
        WHERE f.square_order_id=t.square_order_id AND f.state='shipped' AND f.delivered_at IS NOT NULL
      )) AS tracking,
      EXISTS(SELECT 1 FROM aha_order_notifications n WHERE n.kind IN ('order_confirmed','order_shipped','order_progress')
        AND n.sent_at > now() - interval '1 hour' AND n.provider_message_id IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM aha_email_delivery_events e WHERE e.provider_message_id=n.provider_message_id
          AND e.event_type='delivered')) AS recent_receipt`;
    if (!flagNames.every(name => typeof row?.[name] === "boolean")) return reject("grant_flags_invalid");
    // Equivalent to the original OR of EXISTS predicates; only explicitly false flags pass.
    const flags = Object.fromEntries(flagNames.map(name => [name, row[name]]));
    if (Object.values(flags).some(Boolean)) return reject("grant_queue_busy", flags);
    await bounded(store.setJSON(leaseKey,{ deployId, tracking, stamp, activity:activity?.id ?? null }));
    diagnostic(observe, "grant_ready");
    return true;
  } catch { return reject("grant_dependency_failure"); }
}

async function validLease(store, context, env, now, offset, observe) {
  const reject = reason => { diagnostic(observe, reason); return null; };
  const tick = new Date(now).getUTCMinutes() - offset;
  if (![22,37,52].includes(tick) || !context?.deploy?.id) return reject("lease_tick_or_deploy_invalid");
  const [lease, activity, latest] = await Promise.all([leaseKey, activityKey, "latest"].map(k => get(store,k)));
  if (!lease) return reject("lease_missing");
  if (lease.deployId !== context.deploy.id || lease.tracking !== (env.get("AHA_TRACKING_ENABLED") === "true")) return reject("lease_release_or_tracking_mismatch");
  if (!Number.isFinite(lease.stamp) || ![7,8].includes(new Date(lease.stamp).getUTCMinutes()) ||
      Math.floor(now / 3600000) !== Math.floor(lease.stamp / 3600000)) return reject("lease_expired_or_invalid");
  if ((activity !== null && (!activity?.id || !Number.isFinite(activity.at))) ||
      lease.activity !== (activity?.id ?? null)) return reject("lease_activity_mismatch");
  if (latest?.ok !== true || latest.problems?.length !== 0 ||
      Date.parse(latest.databaseCheckedAt ?? latest.checkedAt) !== lease.stamp ||
      (tick === 22 ? Date.parse(latest.checkedAt) !== lease.stamp
        : Math.floor(Date.parse(latest.checkedAt) / minute) !== Math.floor(now / minute) - offset - 14)) return reject("lease_snapshot_mismatch");
  const config = commerceConfiguration(env);
  if (!config.acceptingOrders || !env.get("RESEND_WEBHOOK_SECRET") || !env.get("AHA_COMMERCE_MONITOR_TOKEN")) return reject("lease_config_invalid");
  return lease;
}

export async function idleWorker(job, context, env, open = snapshotStore, now = Date.now(), ping = heartbeat) {
  try {
    if (!jobs.includes(job)) return false;
    const store = open();
    const lease = await validLease(store, context, env, now, 0);
    if (!lease) return false;
    await bounded(store.setJSON("idle-"+job, { at: Math.floor(now/minute), stamp:lease.stamp, deployId:lease.deployId }));
    await ping(env,job,true);
    return true;
  } catch { return false; }
}

// Activity between :52 and :53 invalidates the empty queue, but it cannot
// undo a completed worker tick. Count only that worker's same-release receipt
// for freshness. SQL still checks failures, checkout and every delivery.
export async function completedIdleJobs(open, deployId, current) {
  const completed = new Set();
  if (!deployId || current.getUTCMinutes() !== 53) return completed;
  const at = Math.floor(current.getTime()/minute) - 1;
  try {
    const store = open();
    const lease = await get(store, leaseKey);
    if (lease?.deployId !== deployId || !Number.isFinite(lease.stamp) ||
        Math.floor(lease.stamp/3600000) !== Math.floor(at/60) ||
        ![7,8].includes(new Date(lease.stamp).getUTCMinutes())) return completed;
    await Promise.allSettled(jobs.map(async job => {
      const r = await get(store, "idle-"+job);
      if (r?.deployId === deployId && r.stamp === lease.stamp && r.at === at) completed.add(job);
    }));
  } catch { /* Missing proof leaves the existing SQL freshness rule in place. */ }
  return completed;
}

export async function idleReport(context, env, open = snapshotStore, now = Date.now(), offset = 1, observe) {
  try {
    const store = open();
    const lease = await validLease(store, context, env, now, offset, observe);
    if (!lease) return null;
    const receipts = await Promise.all(jobs.map(job => get(store,"idle-"+job)));
    if (!receipts.every(r => r?.deployId === lease.deployId && r.stamp === lease.stamp && r.at === Math.floor(now/minute)-offset)) { diagnostic(observe, "lease_worker_receipt_missing"); return null; }
    return { ok:true, mode:"idle", databaseCheckedAt:new Date(lease.stamp).toISOString(),
      checkedAt:new Date(now).toISOString(), problems:[],
      checks:{...commerceConfiguration(env).checks, delivery_webhook_configured:true, monitor_configured:true} };
  } catch { diagnostic(observe, "lease_dependency_failure"); return null; }
}
