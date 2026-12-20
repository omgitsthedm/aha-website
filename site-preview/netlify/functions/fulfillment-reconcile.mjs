import { idleWorker } from "../../server/operations/idle-window.mjs";
import { getDatabase } from "@netlify/database";
import { AHA_SITE_ID, createRuntime } from "../../server/fulfillment/runtime.mjs";
import { currentCatalog } from "../../server/catalog/current.mjs";
import { trackWorker } from "../../server/operations/worker.mjs";

export default async function fulfillmentReconcile(_request, context) {
  // Scheduled functions run only for published deploys. Keep the site-id guard
  // so a copied function can never submit AHA orders from another site.
  if (context?.site?.id !== AHA_SITE_ID || context?.deploy?.context !== "production") return;
  if (await idleWorker("fulfillment", context, Netlify.env)) return;
  const database = getDatabase();
  await trackWorker(database, "fulfillment", async () => {
    const runtime = createRuntime({ database, env: Netlify.env, catalog: (await currentCatalog()).allowList });
    return runtime.service.runScheduled();
  }, Netlify.env);
}

// Share the quarter-hour database window with Square recovery and commerce health.
export const config = { schedule: "7,22,37,52 * * * *" };
