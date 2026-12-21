import { saveSupportCase } from "./cases.mjs";
import { createHash } from "node:crypto";
import { boundedText } from "../http/body.mjs";
import { CLIENT, SITE_ORIGIN } from "../platform/client.mjs";
import { normalizeEmail, errorSummary } from "../updates/signups.mjs";
import { consumeSupportChallenge } from "./challenge.mjs";

const TOPICS = { order: "Existing order", product: "Product or fit", returns: "Exchange or refund", accessibility: "Accessibility", general: "General question" };
const headers = { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow", "referrer-policy": "no-referrer" };
const reply = (data, status = 200) => Response.json(data, { status, headers });
const hash = (value) => createHash("sha256").update(value).digest("hex");
const fallback = `We couldn’t confirm receipt. Your message is still here. Try again or email ${CLIENT.client.email}.`;

// Require a listing offer, a publication type and a sales prompt together.
// Never classify by sender or by a single keyword.
function isDirectoryPitch(message) {
  const text = message.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
  return /\b(?:cover(?:ing)?|featur(?:e|ing)|includ(?:e|ing)|list(?:ing)?) your (?:establishment|business|shop|store|company|brand)\b/.test(text)
    && /\b(?:travel (?:encyclopedia|guide)|(?:business|online|local) directory)\b/.test(text)
    && /\b(?:would you be interested|are you interested|(?:we|our team|our staff) handles? (?:the )?(?:research|writing))\b/.test(text)
    && !/\b(?:orders?|purchases?|help|support|refunds?|returns?|exchanges?|cancel|shipping|delivery|tracking|payment|checkout|sizes?|sizing|fit|accessibility|damaged|missing|sponsor(?:ship)?)\b/.test(text);
}

// This bot submits independent, randomly cased alphabetic tokens as the
// message, name and order reference. Require multiple matching fields: a name,
// an order ID, an email address or a non-Latin message alone is never a signal.
function randomCaseToken(value, relaxed = false) {
  if (!/^[a-z]{14,80}$/i.test(value)) return false;
  const capitals = [...value].filter((letter) => letter >= "A" && letter <= "Z").length;
  if (capitals / value.length < 0.25 || capitals / value.length > (relaxed ? 0.8 : 0.75)) return false;
  let changes = 0;
  for (let i = 1; i < value.length; i++) {
    if (/[A-Z]/.test(value[i]) !== /[A-Z]/.test(value[i - 1])) changes++;
  }
  return relaxed ? changes >= 5 && changes / (value.length - 1) >= 0.3 : changes >= 6 && changes / (value.length - 1) >= 0.4;
}

// A linked custom-logo pitch can masquerade as an existing order and open
// a false overdue case. Require the whole template. Preserve genuine questions,
// referenced orders and reports of a suspicious message, even when it is quoted.
function unsolicitedLogoPitch(message) {
  const body = message.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  if (!/\b(?:https?:\/\/|www\.)\S+/.test(body)) return false;
  // Offering assistance with merchandise is distinct from asking for it.
  const request = body.replace(/\b(?:i|we) can help with your\b/g, "");
  if (/\b(?:order(?:s|ed)?|refunds?|exchange|return|tracking|receipt|payment|charge[ds]?|cancel|delivery|package|missing|paid|help|phishing|spam|scam|legit(?:imate)?|suspicious|fraud|report)\b/.test(request)) return false;
  return /\b(?:made|built|created) (?:a |an )?(?:custom |personalized )?(?:page|preview|mock[ -]?up) (?:just )?for you\b/.test(body)
    && /\b(?:your|the) (?:team|bulk|group) (?:price|pricing|discount|rate)\b/.test(body)
    && /\bwe can (?:make|print|personalize|customize|embroider|brand)\b/.test(body)
    && /\byour logo\b/.test(body);
}

// Bounded JSON reader: never buffer an arbitrary public request or log its contents.
async function readInput(request) {
  let text;
  try { text = await boundedText(request, 8192); }
  catch (error) {
    if (error instanceof Error && error.message === "request_size") return null;
    throw error;
  }
  return JSON.parse(text);
}

// A pooled transaction keeps simultaneous requests from all observing the same
// available quota before they each send an email. The advisory locks are held
// only for this small, hashed-key claim and are acquired in stable order.
async function claimSupportAttempts(db, keys) {
  const client = await db.pool.connect();
  let transaction = false;
  try {
    await client.query("BEGIN");
    transaction = true;
    for (const key of [...new Set(keys)].sort()) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
    }
    for (const key of keys) {
      const { rows: [row] } = await client.query(
        "SELECT count(*) AS attempts FROM aha_signup_attempts WHERE client_key = $1 AND attempted_at > now() - interval '1 hour'",
        [key],
      );
      if (Number(row?.attempts ?? 0) >= 5) {
        await client.query("ROLLBACK");
        transaction = false;
        return false;
      }
    }
    for (const key of keys) {
      await client.query("INSERT INTO aha_signup_attempts (client_key) VALUES ($1)", [key]);
    }
    await client.query("COMMIT");
    transaction = false;
    return true;
  } catch (error) {
    if (transaction) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function handleSupport(request, { db, gateway: _gateway, clientKey = "unknown", origin = SITE_ORIGIN, challengeSecret, now = Date.now() }) {
  if (request.method !== "POST") return reply({ error: "Not found." }, 404);
  if (request.headers.get("origin") !== origin || request.headers.get("x-aha-support") !== "1") return reply({ error: "Request blocked." }, 403);
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return reply({ error: "Request must be JSON." }, 415);
  let input;
  try { input = await readInput(request); } catch { return reply({ error: "Please check your message and try again." }, 400); }
  if (input === null) return reply({ error: "Your message is too long." }, 413);
  if (!input || typeof input !== "object" || Array.isArray(input)) return reply({ error: "Please check your message." }, 400);
  if (typeof input.company === "string" && input.company.trim()) return reply({ ok: true });
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const email = normalizeEmail(input.email);
  const message = typeof input.message === "string" ? input.message.trim() : "";
  const reference = typeof input.reference === "string" ? input.reference.trim() : "";
  if (name.length < 2 || name.length > 80 || !email || email.length > 160 || message.length < 10 || message.length > 1800 || reference.length > 120) return reply({ error: "Check your name, email and message. Your details are still here." }, 422);
  if (input.topic === "order" && !reference && unsolicitedLogoPitch(message)) {
    return reply({ error: `Your message is still here. For help with an order, remove the link and try again or email ${CLIENT.client.email}.` }, 422);
  }
  if ((randomCaseToken(message) && (randomCaseToken(name) || randomCaseToken(reference))) ||
      (randomCaseToken(message, true) && randomCaseToken(name, true) && randomCaseToken(reference))) {
    return reply({ error: `Describe what you need help with in a short sentence. Your details are still here, or email ${CLIENT.client.email}.` }, 422);
  }
  if (typeof input.requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(input.requestId)) return reply({ error: "Refresh this page before sending." }, 422);
  const topic = Object.hasOwn(TOPICS, input.topic) ? TOPICS[input.topic] : TOPICS.general;
  const text = `${topic}\n\n${message}\n\nName: ${name}\nReply to: ${email}\nOrder number: ${reference || "Not provided"}\n`;
  try {
    if (!await consumeSupportChallenge({ db, secret: challengeSecret, token: input.challenge, clientKey, now })) {
      return reply({ error: "Refresh this page before sending, or email us directly." }, 403);
    }
    // Reuse the existing ephemeral attempt table; namespaced hashes contain no raw IP or email.
    const claimed = await claimSupportAttempts(db, [`support:ip:${clientKey}`, `support:email:${email}`].map(hash));
    if (!claimed) return reply({ error: `Please wait before trying again, or email ${CLIENT.client.email}.` }, 429);
    await db.sql`DELETE FROM aha_signup_attempts WHERE attempted_at < now() - interval '1 day'`;
    if (topic === TOPICS.general && !reference && isDirectoryPitch(message)) {
      return reply({ error: `For directory listings, please email ${CLIENT.client.email}. Your message is still here.` }, 422);
    }
    const caseId = await saveSupportCase(db, { id: input.requestId, topic, email, text, reference });
    return reply({ ok: true, caseId });
  } catch (error) {
    if (error?.message === "support_request_conflict") {
      return reply({ error: "An earlier version was saved. Email your changes using the link on the form.", code: "earlier_version" }, 409);
    }
    console.error(JSON.stringify({ event: "support_delivery_error", error: errorSummary(error) }));
    return reply({ error: fallback }, 503);
  }
}
