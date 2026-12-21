import test from "node:test";
import assert from "node:assert/strict";
import { handleSupport } from "../server/support/request.mjs";
import { issueSupportChallenge } from "../server/support/challenge.mjs";
import { SITE_ORIGIN } from "../server/platform/client.mjs";

const input = { requestId: "10000000-0000-4000-8000-000000000001", name: "Test Buyer", email: "buyer@example.com", topic: "returns", reference: "ORDER1", message: "I would like help with an exchange." };
const request = (values = input, headers = {}) => new Request(`${SITE_ORIGIN}/api/support`, { method: "POST", headers: { origin: SITE_ORIGIN, "content-type": "application/json", "x-aha-support": "1", ...headers }, body: JSON.stringify(values) });
function fixture(attempts = 0) {
  const sent = [], cases = [], queried = [], challenges = new Set(), rateAttempts = new Map(), locks = new Map();
  const db = { sql: async (parts, ...params) => {
    const sql = parts.join("?");
    queried.push({ sql, params });
    if (/INSERT INTO aha_support_cases/.test(sql)) { cases.push({id:params[0],email:params[3],text:params[4]});return [{id:params[0]}]; }
    if (/SELECT count/.test(sql)) return [{ attempts }];
    if (/INSERT INTO aha_signup_attempts/.test(sql)) challenges.add(params[0]);
    if (/RETURNING client_key/.test(sql)) return challenges.delete(params[0]) ? [{ client_key: params[0] }] : [];
    return [];
  }, pool: { connect: async () => {
    const unlocks = [];
    return {
      query: async (sql, params = []) => {
        queried.push({ sql, params });
        if (/pg_advisory_xact_lock/.test(sql)) {
          const key = params[0];
          const previous = locks.get(key) ?? Promise.resolve();
          const next = new Promise((resolve) => { unlocks.push(resolve); });
          locks.set(key, previous.then(() => next));
          await previous;
          return { rows: [] };
        }
        if (/INSERT INTO aha_support_cases/.test(sql)) { cases.push({id:params[0],email:params[3],text:params[4]});return [{id:params[0]}]; }
    if (/SELECT count/.test(sql)) return { rows: [{ attempts: rateAttempts.get(params[0]) ?? attempts }] };
        if (/INSERT INTO aha_signup_attempts/.test(sql)) rateAttempts.set(params[0], (rateAttempts.get(params[0]) ?? attempts) + 1);
        if (/COMMIT|ROLLBACK/.test(sql)) unlocks.splice(0).forEach((unlock) => unlock());
        return { rows: [] };
      },
      release: () => unlocks.splice(0).forEach((unlock) => unlock()),
    };
  } } };
  return { sent, cases, queried, db, gateway: { send: async (message) => { sent.push(message); return { id: "local-provider-receipt" }; } }, clientKey: "local-fixture", challengeSecret: "test-support-challenge-secret", now: 5_000 };
}
async function securedInput(deps, values = input) {
  const challenge = await issueSupportChallenge({ db: deps.db, secret: deps.challengeSecret, clientKey: deps.clientKey, now: 1_000 });
  return { ...values, challenge: challenge.token };
}

test("support receives a signed form submission to the fixed owner inbox and escapes input", async () => {
  const deps = fixture();
  const values = await securedInput(deps, { ...input, message: "<script>unsafe</script> Please help with my size.", recipient: "other@example.com" });
  assert.equal((await handleSupport(request(values), deps)).status, 200);
  assert.equal(deps.sent.length, 0, "the request saves an obligation instead of calling a provider");
  assert.equal(deps.cases[0].email, input.email);
  assert.ok(deps.cases[0].text.includes("<script>"), "the saved original is escaped at rendering");
  assert.ok(deps.queried.some(query=>query.sql.includes("aha_order_notifications")), "case and owner outbox share the statement");
});

test("support rejects forged, malformed and replayed form challenges without sending", async () => {
  const deps = fixture();
  const values = await securedInput(deps);
  for (const challenge of [undefined, "forged", "x".repeat(601), 7]) {
    assert.equal((await handleSupport(request({ ...values, challenge }), deps)).status, 403);
  }
  assert.equal((await handleSupport(request(values), deps)).status, 200);
  assert.equal((await handleSupport(request(values), deps)).status, 403);
  assert.equal(deps.cases.length, 1);
});

test("support serializes concurrent signed submissions into the durable five-per-hour quota", async () => {
  const deps = fixture();
  const values = await Promise.all(Array.from({ length: 6 }, (_, index) => securedInput(deps, { ...input, requestId: `10000000-0000-4000-8000-00000000000${index + 1}` })));
  const responses = await Promise.all(values.map((value) => handleSupport(request(value), deps)));
  assert.equal(responses.filter((response) => response.status === 200).length, 5);
  assert.equal(responses.filter((response) => response.status === 429).length, 1);
  assert.equal(deps.cases.length, 5);
});

test("support rejects origin, oversized body, invalid fields and excess attempts without sending", async () => {
  const limited = fixture(5);
  for (const [req, deps, status] of [
    [request(input, { origin: "https://other.example" }), fixture(), 403],
    [request({ ...input, message: "x".repeat(9000) }), fixture(), 413],
    [request({ ...input, email: "bad" }), fixture(), 422],
    [request(await securedInput(limited)), limited, 429],
  ]) {
    assert.equal((await handleSupport(req, deps)).status, status);
    assert.equal(deps.sent.length, 0);
  }
});

test("support rejects a chunked oversized body before a provider send", async () => {
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(8193))); } });
  const req = new Request(`${SITE_ORIGIN}/api/support`, {
    method: "POST", duplex: "half", body: stream,
    headers: { origin: SITE_ORIGIN, "content-type": "application/json", "x-aha-support": "1" },
  });
  const deps = fixture();
  assert.equal((await handleSupport(req, deps)).status, 413);
  assert.equal(deps.sent.length, 0);
});

test("support acknowledges durable storage even when its email sender is unavailable", async () => {
  const deps = fixture();
  const response = await handleSupport(request(await securedInput(deps)), { ...deps, gateway: null });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).caseId, input.requestId);
  assert.equal(deps.sent.length, 0);
});

test("valid challenges cannot deliver the repeated random-text spam pattern", async () => {
  // Synthetic variants of the observed pattern; no sender addresses or private
  // mailbox contents are kept in the public repository.
  for (const fields of [
    { name: "qAzWsXeDcRfVtGbY", message: "pOlIkUjYhTgRfEdWsQaZ", reference: "mNbVcXzAsDfGhJkL" },
    { name: "qAzWsXeDcRfVtGbY", message: "pOlIkUjYhTgRfEdWsQaZ", reference: "" },
    { name: "Test Buyer", message: "pOlIkUjYhTgRfEdWsQaZ", reference: "mNbVcXzAsDfGhJkL" },
    { name: "aBcdeFGhijKLMNOpqrS", message: "aBCdeFGHIjKLMNOPQ", reference: "mNbVcXzAsDfGhJkL" },
  ]) {
    const deps = fixture();
    const values = await securedInput(deps, { ...input, topic: "order", ...fields });
    const queriesBefore = deps.queried.length;
    const response = await handleSupport(request(values), deps);
    assert.equal(response.status, 422);
    const result = await response.json();
    assert.equal(result.ok, undefined);
    assert.match(result.error, /short sentence/);
    assert.equal(deps.sent.length, 0);
    assert.equal(deps.queried.length, queriesBefore, "rejected content reaches neither database claims nor the mail gateway");
  }
});

test("support preserves legitimate short, international and order-reference-only context", async () => {
  for (const fields of [
    { name: "McKenzie MacDonald", message: "Where is my order?", reference: "qAzWsXeDcRfVtGbY" },
    { name: "MaryAnnMcDonald", message: "Please help with my order.", reference: "mNbVcXzAsDfGhJkL" },
    { name: "Test Buyer", message: "Unsubscribe", reference: "" },
    { name: "山田太郎", message: "注文した商品の配送状況を教えてください。", reference: "" },
    { name: "ชลธิชา", message: "ต้องการสอบถามสถานะการจัดส่งสินค้าของฉัน", reference: "" },
    { name: "Test Buyer", message: "SCREEN READER DOES NOT ANNOUNCE THE SIZE.", reference: "" },
    { name: "qAzWsXeDcRfVtGbY", message: "Please help me find my order confirmation.", reference: "" },
    { name: "Test Buyer", message: "pOlIkUjYhTgRfEdWsQaZ", reference: "" },
    { name: "Test Buyer", message: "aBCdeFGHIjKLMNOPQ", reference: "mNbVcXzAsDfGhJkL" },
    { name: "aBcdeFGhijKLMNOpqrS", message: "aBCdeFGHIjKLMNOPQ", reference: "" },
  ]) {
    const deps = fixture();
    const values = await securedInput(deps, { ...input, ...fields });
    assert.equal((await handleSupport(request(values), deps)).status, 200, JSON.stringify(fields));
    assert.equal(deps.cases.length, 1);
  }
});

test("directory pitches do not open cases or queue owner notifications", async () => {
  for (const message of [
    "Interested in covering your establishment in our travel encyclopedia. Our staff handles research and writing.",
    "We'd like to feature your shop in our business directory. Would you be interested?",
    "Can we include YOUR BUSINESS in our online directory? We handle the writing.",
  ]) {
    const deps = fixture();
    const values = await securedInput(deps, { ...input, topic: "general", reference: "", message });
    const response = await handleSupport(request(values), deps);
    assert.equal(response.status, 422);
    assert.match((await response.json()).error, /email/i);
    assert.equal(deps.cases.length, 0);
    assert.ok(!deps.queried.some(({sql}) => sql.includes("aha_order_notifications")));
    assert.equal((await handleSupport(request(values), deps)).status, 403);
  }
});

test("directory mentions, sponsorships and customer requests remain actionable", async () => {
  const pitch = "We want to feature your store in our travel guide. Would you be interested?";
  for (const fields of [
    { message: "Can you sponsor our local veterans event? Would you be interested?" },
    { message: "I found your store in a travel encyclopedia. Do you deliver to Canada?" },
    { message: pitch + " I also need help with my order." },
    { message: pitch, reference: "ABC123" },
    ...["product", "order", "returns", "accessibility"].map(topic => ({ topic, message: pitch })),
  ]) {
    const deps = fixture();
    const values = await securedInput(deps, { ...input, topic: "general", reference: "", ...fields });
    assert.equal((await handleSupport(request(values), deps)).status, 200);
    assert.equal(deps.cases.length, 1);
  }
});

const pitch = "We created a custom preview for you at https://example.org/demo. We can print your logo on gifts at the team rate.";

test("linked mockup offers cannot open false overdue cases or use a customer's quota", async () => {
  for (const message of [pitch, pitch + " We can help with your gifts.", "Made a page just for you\nWWW.EXAMPLE.ORG/demo\nYour team price is online. WE CAN MAKE bags with your logo."]) {
    const deps = fixture();
    const values = await securedInput(deps, { ...input, topic: "order", reference: "", message });
    const queries = deps.queried.length;
    const response = await handleSupport(request(values), deps);
    assert.equal(response.status, 422);
    const body = await response.json();
    assert.equal(body.ok, undefined);
    assert.match(body.error, /remove the link.*email/i);
    assert.equal(deps.queried.length, queries);
    assert.equal(deps.cases.length, 0);
    assert.equal(deps.sent.length, 0);
    const corrected = await handleSupport(request({ ...values, message: "Has my package shipped?" }), deps);
    assert.equal(corrected.status, 200);
    assert.equal(deps.cases.length, 1);
  }
});

test("order references, support questions and ordinary links remain eligible for a real case", async () => {
  for (const fields of [
    { reference: "ORDER-34", message: pitch },
    { topic: "accessibility", message: pitch },
    { topic: "returns", message: pitch },
    { topic: "product", message: pitch },
    { topic: "general", message: pitch },
    { message: "Is this a scam? " + pitch },
    { message: "I ordered the wrong size. " + pitch },
    { message: "Can you help? " + pitch },
    { message: "Please help. " + pitch + " We can help with your gifts." },
    { message: "La talla del artículo es incorrecta. https://example.org/demo" },
    { message: "Does your logo come in this color? https://example.org/demo" },
    { message: "Do you have a team price for hoodies like https://example.org/demo?" },
    { message: pitch.replace("https://example.org/demo", "our studio") },
    { message: pitch.replace("custom preview for you", "custom hoodie") },
    { message: pitch.replace("your logo", "our logo") },
    { message: pitch.replace("the team rate", "a fair cost") },
    { message: pitch.replace("We can print", "Can you print") },
  ]) {
    const deps = fixture();
    const values = await securedInput(deps, { ...input, topic: "order", reference: "", ...fields });
    const response = await handleSupport(request(values), deps);
    assert.equal(response.status, 200);
    assert.equal(deps.cases.length, 1);
  }
});

test("a lost receipt allows the same message again but cannot confirm or overwrite a different version", async () => {
  const deps = fixture();
  const sql = deps.db.sql, seen = new Map();
  deps.db.sql = async (parts, ...params) => {
    if (!parts.join("?").includes("INSERT INTO aha_support_cases")) return sql(parts, ...params);
    const [id, digest] = params;
    if (seen.has(id)) return seen.get(id) === digest ? [{ id }] : [];
    seen.set(id, digest);
    return sql(parts, ...params);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const same = await handleSupport(request(await securedInput(deps)), deps);
    assert.equal(same.status, 200);
    assert.equal((await same.json()).caseId, input.requestId);
  }
  const updated = await securedInput(deps, { ...input, message: "I have changed my mind about that exchange." });
  const response = await handleSupport(request(updated), deps);
  assert.equal(response.status, 409);
  const data = await response.json();
  assert.equal(data.code, "earlier_version");
  assert.deepEqual(Object.keys(data).sort(), ["code", "error"]);
  assert.equal(deps.cases.length, 1);
  assert(deps.cases[0].text.includes(input.message));
  assert.equal(deps.sent.length, 0);
});
