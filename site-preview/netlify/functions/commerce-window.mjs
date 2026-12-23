import { idleReport, logIdleDiagnostic } from "../../server/operations/idle-window.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { getDatabase } from "@netlify/database";
import { AHA_SITE_ID } from "../../server/fulfillment/runtime.mjs";
import { snapshotStore } from "../../server/operations/health-snapshot.mjs";
import { prepareWindow } from "../../server/operations/commerce-window.mjs";

// Optional fast path only. This job never submits orders, sends mail, or
// touches a payment. The independent monitor keeps its original schedule.
export default async function windowCheck(_request, context) {
  if (context?.site?.id !== AHA_SITE_ID || context?.deploy?.context !== "production" || !context.deploy.id) return;
  await delay(8000);
  try {
    if (await idleReport(context, Netlify.env, snapshotStore, Date.now(), 0, [22,37,52].includes(new Date().getUTCMinutes()) ? logIdleDiagnostic : undefined)) return;
    const ready = await prepareWindow({
      db: getDatabase(), store: snapshotStore(), env: Netlify.env, deployId: context.deploy.id,
    });
    console.info(ready ? "commerce_window_ready" : "commerce_window_deferred");
  } catch {
    console.warn("commerce_window_unavailable");
  }
}

export const config = { schedule: "7,22,37,52 * * * *" };
