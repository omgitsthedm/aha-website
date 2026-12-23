import { monitorWindow, prepareWindow } from "../server/operations/commerce-window.mjs";
import early, { config as earlyConfig } from "../netlify/functions/commerce-window.mjs";
import { reliabilitySchema } from "./helpers/reliability-schema.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Webhook } from "svix";
import { PGlite } from "@electric-sql/pglite";
import { receiveDelivery } from "../server/notifications/delivery.mjs";
import { commerceHealth, runCommerceMonitor } from "../server/operations/commerce.mjs";
import { trackWorker } from "../server/operations/worker.mjs";
import webhook from "../netlify/functions/resend-webhook.mjs";
import health from "../netlify/functions/commerce-health.mjs";
import monitor, { config as monitorSchedule } from "../netlify/functions/commerce-monitor.mjs";
import { config as mailSchedule } from "../netlify/functions/notification-dispatch.mjs";

const MIGRATIONS = ["20261015045000_yikes_fulfillment", "20261015160000_custom_checkout", "20261015170000_order_notifications", "20261015180000_checkout_payment_recovery", "20261016130000_owner_reports", "20261107020000_commerce_safeguards"];
const values = { AHA_CHECKOUT_ENABLED: "true", AHA_SQUARE_ACCESS_TOKEN: "test", AHA_SQUARE_APPLICATION_ID: "test", AHA_SQUARE_LOCATION_ID: "test", AHA_SQUARE_MERCHANT_ID: "test", AHA_SQUARE_WEBHOOK_SIGNATURE_KEY: "test", AHA_FULFILLMENT_ENABLED: "true", AHA_APLIIQ_API_KEY: "test", AHA_APLIIQ_SHARED_SECRET: "test", AHA_FULFILLMENT_START_AT: "2026-10-15T00:00:00Z", AHA_ORDER_EMAIL_ENABLED: "true", RESEND_API_KEY: "test", RESEND_FROM_EMAIL: "orders@example.com", RESEND_REPLY_TO: "owner@example.com", RESEND_WEBHOOK_SECRET: "test", AHA_COMMERCE_MONITOR_TOKEN: "test" };
const env = { get: (key) => values[key] };
const secret = `whsec_${randomBytes(32).toString("base64")}`;
const event = (type = "delivered", message = "email-1", created = new Date().toISOString()) => ({ type: `email.${type}`, created_at: created, data: { email_id: message, to: ["private@example.com"], subject: "Private customer subject" } });
function signed(payload, { id = "msg-1", date = new Date(), changedBody } = {}) {
  const body = JSON.stringify(payload);
  return new Request("https://afterhoursagenda.com/api/webhooks/resend", { method: "POST", headers: {
    "svix-id": id, "svix-timestamp": String(Math.floor(date.getTime() / 1000)), "svix-signature": new Webhook(secret).sign(id, date, body),
  }, body: changedBody ?? body });
}
async function database(t) {
  const pg = new PGlite(); t.after(() => pg.close());
  for (const migration of MIGRATIONS) await pg.exec(await readFile(new URL(`../netlify/database/migrations/${migration}/migration.sql`, import.meta.url), "utf8"));
  await reliabilitySchema(pg);
  const sql = async (strings, ...parameters) => (await pg.query(strings.reduce((text, part, index) => text + (index ? `$${index}` : "") + part, ""), parameters)).rows;
  return { pg, db: { sql } };
}
async function paid(pg, { id = "order-1", age = "1 hour", state = "completed" } = {}) {
  await pg.query(`INSERT INTO aha_checkout_sessions (checkout_id, token_sha256, state, currency, cart_json, shipping_address_json, order_payload_json, subtotal_cents, shipping_cents, tax_cents, total_cents, order_idempotency_key, expires_at, square_order_id, square_payment_id, updated_at)
    VALUES ($1, $1, $2, 'USD', '[]', '{}', '{}', 5800, 0, 470, 6270, $1, now(), $1, $1, now() - $3::interval)`, [id, state, age]);
}
async function receipt(pg, { order = "order-1", message = "email-1", age = "0 minutes" } = {}) {
  await pg.query(`INSERT INTO aha_order_notifications (dedupe_key, kind, recipient, payload_json, state, provider_message_id, sent_at)
    VALUES ($1, 'order_confirmed', 'private@example.com', '{}', 'sent', $2, now() - $3::interval)`, [`${order}:order_confirmed`, message, age]);
}
const codes = (report) => report.problems.map((p) => p.code);

test("commerce migration is identical in both deployment discovery paths", async () => {
  assert.equal(await readFile(new URL(`../netlify/database/migrations/${MIGRATIONS.at(-1)}/migration.sql`, import.meta.url), "utf8"), await readFile(new URL(`../../netlify/database/migrations/${MIGRATIONS.at(-1)}/migration.sql`, import.meta.url), "utf8"));
});
test("signed delivery callbacks persist only metadata, deduplicate and can precede send acknowledgment", async (t) => {
  const { db, pg } = await database(t);
  const options = { secret, database: () => db };
  assert.equal((await receiveDelivery(signed(event()), options)).status, 202);
  assert.equal((await receiveDelivery(signed(event()), options)).status, 202);
  const stored = (await pg.query("SELECT * FROM aha_email_delivery_events")).rows;
  assert.equal(stored.length, 1); assert.equal(stored[0].event_type, "delivered");
  assert.doesNotMatch(JSON.stringify(stored), /private@example|Private customer/);
  await receipt(pg);
  assert.deepEqual(codes(await commerceHealth({ db, env })), []);
});
test("tampered, stale, missing signatures and oversized bodies cannot touch the database", async () => {
  const options = { secret, database: () => { throw new Error("database must not be accessed"); } };
  assert.equal((await receiveDelivery(signed(event(), { changedBody: JSON.stringify(event("failed")) }), options)).status, 403);
  assert.equal((await receiveDelivery(signed(event(), { date: new Date(Date.now() - 600_000) }), options)).status, 403);
  assert.equal((await receiveDelivery(new Request("https://example.com", { method: "POST", body: JSON.stringify(event()) }), options)).status, 403);
  assert.equal((await receiveDelivery(new Request("https://example.com", { method: "POST", body: "x".repeat(131_073) }), options)).status, 413);
});
test("unsupported engagement callbacks are ignored and persistence failure stays retryable", async () => {
  const options = { secret, database: () => { throw new Error("database unavailable"); } };
  assert.equal((await receiveDelivery(signed(event("opened")), options)).status, 202);
  assert.equal((await receiveDelivery(signed(event()), options)).status, 503);
  assert.equal((await receiveDelivery(signed(event("delivered", "email-1", "bad-date")), options)).status, 400);
});
test("delivery delay followed by delivery stays delivered despite a late old sent callback", async (t) => {
  const { db, pg } = await database(t); const options = { secret, database: () => db };
  await pg.exec("UPDATE aha_commerce_monitor SET created_at = now() - interval '2 hours'");
  await receipt(pg, { age: "1 hour" });
  const base = Date.now() - 60_000;
  for (const [id, type, offset] of [["delay", "delivery_delayed", 0], ["delivery", "delivered", 1000], ["old", "sent", -1000]])
    await receiveDelivery(signed(event(type, "email-1", new Date(base + offset).toISOString()), { id }), options);
  assert.deepEqual(codes(await commerceHealth({ db, env, checkMonitor: false })), []);
});
test("missing receipt and fulfillment are detected even though Square recorded completion", async (t) => {
  const { db, pg } = await database(t); await paid(pg);
  assert.deepEqual(codes(await commerceHealth({ db, env })), ["fulfillment_missing", "receipt_missing"]);
});
test("declined payments and fresh cancellation holds do not trigger false paid-order incidents", async (t) => {
  const { db, pg } = await database(t); await paid(pg, { state: "failed" });
  await paid(pg, { id: "order-2", age: "2 minutes" });
  await pg.exec("INSERT INTO aha_fulfillment_orders (square_order_id, state, payment_created_at) VALUES ('order-2', 'queued', now())");
  assert.deepEqual(codes(await commerceHealth({ db, env })), []);
});
test("supplier acceptance overdue is measured after the cancellation hold plus worker grace", async (t) => {
  const { db, pg } = await database(t);
  await pg.exec("INSERT INTO aha_fulfillment_orders (square_order_id, state, payment_created_at) VALUES ('order-1', 'queued', now() - interval '4 hours')");
  assert.deepEqual(codes(await commerceHealth({ db, env })), ["supplier_acceptance_overdue"]);
});
test("new bounced and unconfirmed receipts alert; older untracked receipts are excluded", async (t) => {
  const { db, pg } = await database(t); const options = { secret, database: () => db };
  await pg.exec("UPDATE aha_commerce_monitor SET created_at = now() - interval '2 hours'");
  await receipt(pg, { age: "1 hour" });
  await receipt(pg, { order: "old-order", message: "old-email", age: "1 day" });
  assert.deepEqual(codes(await commerceHealth({ db, env, checkMonitor: false })), ["receipt_delivery_unconfirmed"]);
  await receiveDelivery(signed(event("bounced")), options);
  assert.deepEqual(codes(await commerceHealth({ db, env, checkMonitor: false })), ["receipt_delivery_failed"]);
});
test("successful and failed workers have separate timestamps; stale starts cannot imply success", async (t) => {
  const { db, pg } = await database(t);
  await trackWorker(db, "notifications", async () => "done");
  await assert.rejects(trackWorker(db, "fulfillment", async () => { throw new Error("failure"); }));
  assert.deepEqual(codes(await commerceHealth({ db, env })), ["fulfillment_worker_failed"]);
  await pg.exec("UPDATE aha_commerce_workers SET last_succeeded_at = now() - interval '2 hours', last_started_at = now(), last_failed_at = NULL");
  assert.deepEqual(codes(await commerceHealth({ db, env })), ["fulfillment_worker_stale", "notifications_worker_stale", "square-recovery_worker_stale"]);
});
test("shipping mail awaiting retry or attention is detected without a provider message ID", async (t) => {
  const { db, pg } = await database(t);
  await pg.exec("INSERT INTO aha_order_notifications (dedupe_key, kind, recipient, payload_json, state, created_at) VALUES ('ship:order_shipped:1', 'order_shipped', 'private@example.com', '{}', 'pending', now() - interval '1 hour')");
  assert.deepEqual(codes(await commerceHealth({ db, env })), ["shipping_email_unsent"]);
  await pg.exec("UPDATE aha_order_notifications SET state = 'attention', created_at = now()");
  assert.deepEqual(codes(await commerceHealth({ db, env })), ["shipping_email_unsent"]);
  await pg.exec("UPDATE aha_order_notifications SET state = 'pending'");
  assert.deepEqual(codes(await commerceHealth({ db, env })), []);
});
test("new shipments with no notification are detected without flagging older untracked shipments", async (t) => {
  const { db, pg } = await database(t);
  await pg.exec("UPDATE aha_commerce_monitor SET created_at = now() - interval '2 hours'; INSERT INTO aha_fulfillment_orders (square_order_id, state, updated_at) VALUES ('ship', 'shipped', now() - interval '1 hour'), ('old', 'shipped', now() - interval '1 day')");
  const report = await commerceHealth({ db, env, checkMonitor: false });
  assert.deepEqual(report.problems, [{ code: "shipping_email_missing", count: 1 }]);
});
test("stopped commerce monitor is visible to the independent health endpoint", async (t) => {
  const { db, pg } = await database(t);
  await pg.exec("UPDATE aha_commerce_monitor SET created_at = now() - interval '1 hour'");
  assert.deepEqual(codes(await commerceHealth({ db, env })), ["commerce_monitor_stale"]);
});
test("commerce alerts deduplicate a continuing incident for six hours and require provider acknowledgment", async (t) => {
  const { db } = await database(t); const sent = [];
  const inspect = async () => ({ ok: false, problems: [{ code: "receipt_missing", count: 1 }] });
  const mailer = { send: async (message) => { sent.push(message); return { id: "owner-email" }; } };
  const start = new Date();
  assert.equal((await runCommerceMonitor({ db, env, inspect, mailer, now: () => start })).emailed, true);
  assert.equal((await runCommerceMonitor({ db, env, inspect, mailer, now: () => new Date(start.getTime() + 16 * 60_000) })).deduplicated, true);
  assert.equal(sent.length, 1); assert.equal(sent[0].recipient, "owner@example.com");
  await assert.rejects(runCommerceMonitor({ db, env, inspect, mailer: { send: async () => ({}) }, now: () => new Date(start.getTime() + 7 * 3_600_000) }), /not_acknowledged/);
});
test("a healthy monitoring run records a heartbeat without sending any message", async (t) => {
  const { db, pg } = await database(t);
  const result = await runCommerceMonitor({ db, env, mailer: { send: () => { throw new Error("must not email"); } } });
  assert.equal(result.ok, true); assert.equal(result.emailed, false);
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM aha_owner_reports WHERE kind = 'commerce_health'")).rows[0].n, 1);
});
test("a changed incident whose email fails can retry within the same monitoring interval", async (t) => {
  const { db } = await database(t);
  let code = "receipt_missing";
  const inspect = async () => ({ ok: false, problems: [{ code, count: 1 }] });
  const mailer = { send: async () => ({ id: "owner-email" }) };
  await runCommerceMonitor({ db, env, inspect, mailer });
  code = "fulfillment_missing";
  await assert.rejects(runCommerceMonitor({ db, env, inspect, mailer: { send: async () => { throw new Error("outage"); } } }), /outage/);
  assert.equal((await runCommerceMonitor({ db, env, inspect, mailer })).emailed, true);
});
test("a resolved incident that returns alerts again before the six-hour reminder", async (t) => {
  const { db, pg } = await database(t);
  let ok = false;
  const inspect = async () => ({ ok, problems: ok ? [] : [{ code: "receipt_missing", count: 1 }] });
  const mailer = { send: async () => ({ id: "owner-email" }) };
  await runCommerceMonitor({ db, env, inspect, mailer });
  await pg.exec("UPDATE aha_owner_reports SET emailed_at = now() - interval '1 minute'");
  ok = true;
  await runCommerceMonitor({ db, env, inspect, mailer });
  ok = false;
  assert.equal((await runCommerceMonitor({ db, env, inspect, mailer, now: () => new Date(Date.now() + 16 * 60_000) })).emailed, true);
});
test("new endpoints and scheduler are restricted to the exact production site and a read-only token", async () => {
  const context = { site: { id: "275b4115-16bf-42fb-9b36-6bce9bb93608" }, deploy: { context: "production" } };
  globalThis.Netlify = { env: { get: () => "correct-private-token" } };
  try {
    assert.equal((await health(new Request("https://afterhoursagenda.com/api/commerce/health"), context)).status, 401);
    assert.equal((await health(new Request("https://other.example/api/commerce/health"), context)).status, 404);
    assert.equal((await webhook(new Request("https://other.example/api/webhooks/resend"), context)).status, 404);
    assert.equal(await monitor(null, { ...context, deploy: { context: "deploy-preview" } }), undefined);
  } finally { delete globalThis.Netlify; }
  assert.equal(monitorSchedule.schedule, "8,23,38,53 * * * *");
  assert.equal(mailSchedule.schedule, "7,22,37,52 * * * *");
});

test('inactive optional carrier tracking does not create false outage alerts',async t=>{
  const {db,pg}=await database(t);
  await pg.query("INSERT INTO aha_fulfillment_orders(square_order_id,state) VALUES('TRACKING-OFF','shipped')");
  await pg.query("INSERT INTO aha_shipment_tracking(square_order_id,tracking_number,carrier,items,next_attempt_at) VALUES('TRACKING-OFF','T','UPS','[]',now()-interval '1 day')");
  assert.ok(!codes(await commerceHealth({db,env})).includes('carrier_tracking_needs_attention'));
  const active={get:key=>key==='AHA_TRACKING_ENABLED'?'true':env.get(key)};
  assert.ok(codes(await commerceHealth({db,env:active})).includes('carrier_tracking_needs_attention'));
});


test('confirmed receipt clears obsolete carrier alerts while preserving scans and real pending parcels',async t=>{
  const {db,pg}=await database(t);
  const active={get:key=>key==='AHA_TRACKING_ENABLED'?'true':env.get(key)};
  await pg.query("INSERT INTO aha_fulfillment_orders(square_order_id,state) VALUES('RECEIVED','shipped'),('PENDING','shipped')");
  await pg.query(`INSERT INTO aha_shipment_tracking(square_order_id,tracking_number,carrier,items,next_attempt_at,last_error_code)
    VALUES('RECEIVED','old-label','UPS','[]',now()-interval '1 day','tracking_request_failed')`);
  assert.equal((await commerceHealth({db,env:active})).problems.find(p=>p.code==='carrier_tracking_needs_attention').count,1);
  const evidence=(await pg.query("SELECT * FROM aha_shipment_tracking WHERE square_order_id='RECEIVED'")).rows;
  await pg.query("UPDATE aha_fulfillment_orders SET delivered_at=now() WHERE square_order_id='RECEIVED'");
  assert.ok(!codes(await commerceHealth({db,env:active})).includes('carrier_tracking_needs_attention'));
  assert.deepEqual((await pg.query("SELECT * FROM aha_shipment_tracking WHERE square_order_id='RECEIVED'")).rows,evidence);
  await pg.query(`INSERT INTO aha_shipment_tracking(square_order_id,tracking_number,carrier,items,next_attempt_at)
    VALUES('PENDING','real-pending','UPS','[]',now()-interval '1 day')`);
  assert.equal((await commerceHealth({db,env:active})).problems.find(p=>p.code==='carrier_tracking_needs_attention').count,1);
});

test("early commerce check records a real healthy sweep, normal tick avoids SQL only for this window", async t => {
  assert.equal(earlyConfig.schedule, mailSchedule.schedule);
  assert.equal(await early(null, { site: { id: "other" }, deploy: { context: "production", id: "x" } }), undefined);
  const { db, pg } = await database(t);
  // Align with a UTC worker minute just in the past, regardless of the test clock.
  const base = new Date();
  base.setUTCMinutes(base.getUTCMinutes() - (base.getUTCMinutes()+8)%15, 0, 0);
  if (Date.now() - base < 8000) base.setUTCMinutes(base.getUTCMinutes() - 15);
  const clock = seconds => () => new Date(base.getTime() + seconds * 1000);
  let record;
  const store = { setJSON: async (key, data) => { record = { key, data }; },
    get: async key => record?.key === key ? record.data : null };
  const opts = { db, env, deployId: "release", store, now: clock(8) };
  assert.equal(await prepareWindow(opts), false);
  await pg.query("UPDATE aha_commerce_workers SET last_started_at=$1, last_succeeded_at=$2",
    [clock(1)().toISOString(), clock(3)().toISOString()]);
  await pg.query("UPDATE aha_commerce_workers SET last_failed_at=$1 WHERE job='notifications'", [clock(4)().toISOString()]);
  assert.equal(await prepareWindow(opts), false);
  await pg.query("UPDATE aha_commerce_workers SET last_failed_at=NULL");
  assert.equal(await prepareWindow(opts), true);
  const saved = record.data;
  assert.equal(saved.report.ok, true);
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM aha_owner_reports WHERE kind='commerce_health'")).rows[0].n, 1);
  let opened = 0;
  const fallback = { env, deployId: "release", now: clock(60), getStore: () => store, getDb: () => { opened++; return db; } };
  assert.deepEqual(await monitorWindow(fallback), saved.report);
  assert.equal(opened, 0);
  for (const change of [
    { deployId: "another" }, { now: clock(960) }, { now: clock(110) },
    { getStore: () => { throw Error("unavailable"); } },
    { getStore: () => ({ get: () => new Promise(() => {}) }) },
    { getStore: () => ({ get: async () => ({ ...saved, tracking: !saved.tracking }) }) },
    { getStore: () => ({ get: async () => null }) },
    { getStore: () => ({ get: async () => ({ ...saved, report: { ...saved.report, checks: {} } }) }) },
    { getStore: () => ({ get: async () => ({ ...saved, report: { ...saved.report, ok: false } }) }) },
    { getStore: () => ({ get: async () => ({ ...saved, report: { ...saved.report, checkedAt: clock(70)().toISOString() } }) }) },
  ]) {
    const before = opened;
    await monitorWindow({ ...fallback, ...change });
    assert.equal(opened, before + 1);
  }
  record = null;
  await paid(pg);
  assert.equal(await prepareWindow(opts), false);
  assert.equal(record, null);
  const issues = codes(await commerceHealth({ db, env }));
  assert.ok(issues.includes("receipt_missing") && issues.includes("fulfillment_missing"));
});

import { allowIdle, completedIdleJobs, idleWorker, idleReport, signalActivity } from "../server/operations/idle-window.mjs";
import { publishSnapshot, readSnapshot } from "../server/operations/health-snapshot.mjs";

const emptyIdleFlags = { checkout:false, fulfillment:false, notifications:false, square_events:false, commerce_events:false, tracking:false, recent_receipt:false };

test("empty hourly SQL checkpoint authorizes three checked idle ticks, never a fourth", async (t) => {
  const {db,pg} = await database(t);
  const data = new Map();
  const store = {get:async k=>data.get(k) ?? null, setJSON:async(k,x)=>{data.set(k,x);return {modified:true};},
    getWithMetadata: async k=>({ data:data.get(k),etag:"tag" })};
  const context={deploy:{id:"release"}};
  const stamp=Date.UTC(2026,11,20,11,7,10);
  const report={ok:true,checkedAt:new Date(stamp).toISOString(),problems:[],checks:{}};
  const args={db,store,deployId:"release",tracking:env.get("AHA_TRACKING_ENABLED")==="true",report,now:stamp};
  assert.equal(await allowIdle(args),true);
  data.set("latest",report);
  const storeFn=()=>store;
  const jobs=["fulfillment","notifications","square-recovery","shipment-tracking"];
  const ping=async()=>true;
  const check=(time,name=jobs[0])=>idleWorker(name,context,env,storeFn,time,ping);
  for(const offset of [15,30,45]) {
    const tick=stamp+offset*60000;
    assert.equal(await idleReport(context,env,storeFn,tick+60000),null);
    for (const name of jobs) assert.equal(await check(tick,name),true);
    assert.ok(await idleReport(context,env,storeFn,tick,0));
    const next=await idleReport(context,env,storeFn,tick+60000);
    assert.equal(next.mode,"idle");
    await publishSnapshot(store,next);
    assert.equal((await readSnapshot(store,tick+60000)).databaseCheckedAt,report.checkedAt);
  }
  const current=new Date(stamp+46*60000);
  assert.ok(await signalActivity(storeFn));
  assert.equal(await idleReport(context,env,storeFn,current.getTime()),null);
  const now=()=>current;
  await pg.query("UPDATE aha_commerce_workers SET last_succeeded_at=$1", [new Date(stamp)]);
  const idleJobs=await completedIdleJobs(storeFn,"release",current);
  assert.deepEqual([...idleJobs].sort(),[...jobs].sort());
  assert.equal((await completedIdleJobs(storeFn,"another",current)).size,0);
  assert.equal((await completedIdleJobs(storeFn,"release",new Date(+current+60000))).size,0);
  const inspect=async extra=>codes(await commerceHealth({db,env,now,checkMonitor:false,idleJobs,...extra}));
  assert.deepEqual(await inspect(),[]);
  data.delete("idle-fulfillment");
  assert.ok((await inspect({idleJobs:await completedIdleJobs(storeFn,"release",current)})).includes("fulfillment_worker_stale"));
  await pg.query("UPDATE aha_commerce_workers SET last_failed_at=$1 WHERE job='notifications'",[current]);
  assert.ok((await inspect()).includes("notifications_worker_failed"));
  data.delete("activity-v1");
  assert.equal(await check(stamp+60*60000),false);
  assert.equal(await check(stamp+75*60000),false);
  data.set("latest",report);
  const tick=stamp+15*60000;
  assert.equal(await check(tick),true);
  assert.equal(await idleWorker(jobs[0],{deploy:{id:"new"}},env,storeFn,tick,ping),false);
  assert.equal(await idleWorker(jobs[0],context,{get:()=>null},storeFn,tick,ping),false);
  assert.equal(await idleWorker(jobs[0],context,env,()=>{throw Error("offline")},tick,ping),false);
  assert.equal(await signalActivity(storeFn),true);
  assert.equal(await check(tick),false);
  assert.equal(await signalActivity(()=>{throw Error("offline")}),false);
  assert.equal(await allowIdle({...args,store:{...store,get:async()=>null},db:{sql:async()=>[{...emptyIdleFlags, checkout:true}]}}),false);
  assert.equal(await allowIdle({...args,report:{...report,ok:false}}),false);
  assert.equal((await pg.query("SELECT count(*) AS n FROM aha_order_notifications")).rows[0].n,0);
});

test("an idle day keeps 96 monitor ticks with 24 full windows, including slow hourly checks", async () => {
  const data = new Map();
  const store = {get:async k=>data.get(k) ?? null, setJSON:async(k,x)=>data.set(k,x)};
  const context={deploy:{id:"prod"}};
  const db={sql:async()=>[{...emptyIdleFlags}]};
  let sweeps=0, idle=0;
  for(let tick=0;tick<96;tick++){
    const now = Date.UTC(2026,11,20,0,7+tick*15,10);
    const results=await Promise.all(["fulfillment","notifications","square-recovery","shipment-tracking"].map(
      job=>idleWorker(job,context,env,()=>store,now,async()=>true)));
    const result=await idleReport(context,env,()=>store,now+60000);
    if(result){
      assert.ok(results.every(Boolean));
      idle++;
      data.set("latest",result);
    }else{
      assert.ok(results.every(x=>!x));
      sweeps++;
      const stamp=now+(sweeps%2)*60000;
      const report={ok:true,checkedAt:new Date(stamp).toISOString(),problems:[]};
      data.set("latest",report);
      assert.ok(await allowIdle({db,store,deployId:"prod",tracking:env.get("AHA_TRACKING_ENABLED")==="true",report,now:stamp}));
    }
  }
  assert.deepEqual({sweeps,idle},{sweeps:24,idle:72});
});

test("idle check requires both delivery records, keeps pending and partial shipments awake", async t => {
  const {db,pg} = await database(t);
  const now=Date.UTC(2026,11,20,11,7,10);
  const report={ok:true,checkedAt:new Date(now).toISOString(),problems:[]};
  const store={get:async()=>null,setJSON:async()=>{}};
  const check=()=>allowIdle({db,store,deployId:"prod",tracking:false,report,now});
  await pg.query("INSERT INTO aha_fulfillment_orders(square_order_id,state) VALUES ('old','shipped'),('new','shipped')");
  await pg.query("INSERT INTO aha_shipment_tracking(square_order_id,tracking_number,carrier,items) VALUES ('old','a','UPS','[]'),('old','b','UPS','[]')");
  assert.equal(await check(),false);
  await pg.query("UPDATE aha_fulfillment_orders SET delivered_at=now() WHERE square_order_id='old'");
  assert.equal(await check(),false);
  await pg.query("INSERT INTO aha_order_milestones(square_order_id,stage,rank,evidence) VALUES ('old','delivered',10,'fixture')");
  assert.equal(await check(),true);
  await pg.query("INSERT INTO aha_shipment_tracking(square_order_id,tracking_number,carrier,items) VALUES ('new','c','UPS','[]')");
  assert.equal(await check(),false);
  await pg.query("UPDATE aha_shipment_tracking SET delivered_at=now() WHERE square_order_id='new'");
  assert.equal(await check(),false);
  await pg.query("INSERT INTO aha_order_milestones(square_order_id,stage,rank,evidence) VALUES ('new','delivered',10,'fixture')");
  assert.equal(await check(),false);
  await pg.query("UPDATE aha_fulfillment_orders SET delivered_at=now() WHERE square_order_id='new'");
  assert.equal(await check(),true);
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM aha_shipment_tracking WHERE delivered_at IS NULL")).rows[0].n,2);
});


test("idle diagnostics identify every queue blocker using fixed boolean flags, and fail closed", async () => {
  const stamp=Date.UTC(2026,11,20,11,7,10);
  const report={ok:true,checkedAt:new Date(stamp).toISOString(),problems:[]};
  const data=new Map(); const observed=[];
  const store={get:async k=>data.get(k)??null,setJSON:async(k,v)=>data.set(k,v)};
  const observe=(reason,flags)=>observed.push({reason,flags});
  const args={store,deployId:"release",tracking:false,now:stamp,report,observe};
  for(const key of Object.keys(emptyIdleFlags)){
    const flags={...emptyIdleFlags,[key]:true};
    assert.equal(await allowIdle({...args,db:{sql:async()=>[{...flags, unrelated:"PRIVATE"}]}}),false);
    assert.deepEqual(observed.pop(),{reason:"grant_queue_busy",flags});
    assert.equal(data.has("empty-window-v1"),false);
  }
  for(const bad of [undefined,{...emptyIdleFlags,tracking:"false"},{...emptyIdleFlags,recent_receipt:null}]){
    assert.equal(await allowIdle({...args,db:{sql:async()=>[bad]}}),false);
    assert.deepEqual(observed.pop(),{reason:"grant_flags_invalid",flags:undefined});
  }
  const db={sql:async()=>[{...emptyIdleFlags}]};
  assert.equal(await allowIdle({...args,db,report:{...report,ok:false}}),false);
  assert.equal(observed.pop().reason,"grant_report_invalid");
  data.set("activity-v1",{at:stamp,id:"PRIVATE"});
  assert.equal(await allowIdle({...args,db}),false);
  assert.deepEqual(observed.pop(),{reason:"grant_recent_or_invalid_activity",flags:undefined});
  data.delete("activity-v1");
  assert.equal(await allowIdle({...args,db:{sql:async()=>{throw new Error("PRIVATE");}}}),false);
  assert.deepEqual(observed.pop(),{reason:"grant_dependency_failure",flags:undefined});
  assert.equal(await allowIdle({...args,db,observe:()=>{throw new Error("PRIVATE");}}),true);
  assert.ok(data.has("empty-window-v1"));
  assert.equal(await allowIdle({...args,db}),true);
  assert.deepEqual(observed.pop(),{reason:"grant_ready",flags:undefined});
});

test("quarter-hour idle report diagnostics explain fallback without leaking lease or activity data", async () => {
  const stamp=Date.UTC(2026,11,20,11,7,10), tick=stamp+15*60000;
  const report={ok:true,checkedAt:new Date(stamp).toISOString(),problems:[]};
  const data=new Map(); const observed=[];
  const store={get:async k=>data.get(k)??null,setJSON:async(k,v)=>data.set(k,v)};
  const observe=(reason,flags)=>observed.push({reason,flags});
  const context={deploy:{id:"private-release"}};
  const probe=()=>idleReport(context,env,()=>store,tick,0,observe);
  assert.equal(await probe(),null);
  assert.deepEqual(observed.pop(),{reason:"lease_missing",flags:undefined});
  const db={sql:async()=>[{...emptyIdleFlags}]};
  assert.equal(await allowIdle({db,store,deployId:context.deploy.id,tracking:false,now:stamp,report}),true);
  data.set("latest",report);
  data.set("activity-v1",{id:"PRIVATE",at:tick});
  assert.equal(await probe(),null);
  assert.deepEqual(observed.pop(),{reason:"lease_activity_mismatch",flags:undefined});
  data.delete("activity-v1");
  assert.equal(await probe(),null);
  assert.deepEqual(observed.pop(),{reason:"lease_worker_receipt_missing",flags:undefined});
  data.set("latest",{...report,ok:false});
  assert.equal(await probe(),null);
  assert.deepEqual(observed.pop(),{reason:"lease_snapshot_mismatch",flags:undefined});
  assert.equal(await idleReport(context,env,()=>{throw new Error("PRIVATE");},tick,0,observe),null);
  assert.deepEqual(observed.pop(),{reason:"lease_dependency_failure",flags:undefined});
});
