import assert from "node:assert/strict";
import test from "node:test";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { fetchGoogleApi } from "./GoogleApiHttpClient.js";

async function withMock(run: (agent: MockAgent) => Promise<void>) {
  const dispatcher = getGlobalDispatcher();
  const keys = ["GOOGLE_API_PROXY_URL", "GOOGLE_API_TIMEOUT_MS", "GOOGLE_API_MAX_ATTEMPTS", "GOOGLE_API_RETRY_BASE_DELAY_MS"];
  const old = keys.map(k => process.env[k]);
  Object.assign(process.env, { GOOGLE_API_PROXY_URL: "", GOOGLE_API_TIMEOUT_MS: "1000", GOOGLE_API_MAX_ATTEMPTS: "3", GOOGLE_API_RETRY_BASE_DELAY_MS: "1" });
  const agent = new MockAgent(); agent.disableNetConnect(); setGlobalDispatcher(agent);
  try { await run(agent); agent.assertNoPendingInterceptors(); }
  finally {
    setGlobalDispatcher(dispatcher); await agent.close();
    keys.forEach((key, i) => { if (old[i] === undefined) delete process.env[key]; else process.env[key] = old[i]; });
  }
}

test("GET recovers from transient 503 and 429 within the attempt budget", async () => withMock(async agent => {
  const pool = agent.get("https://google.test");
  for (const status of [503, 429, 200]) pool.intercept({ path: "/subscription", method: "GET" }).reply(status, String(status));
  const response = await fetchGoogleApi("https://google.test/subscription");
  assert.equal(response.status, 200); assert.equal(await response.text(), "200");
}));

test("exhausted GET retries preserve the provider status and response body", async () => withMock(async agent => {
  agent.get("https://google.test").intercept({ path: "/subscription" }).reply(503, "unavailable").times(3);
  const response = await fetchGoogleApi("https://google.test/subscription");
  assert.equal(response.status, 503); assert.equal(await response.text(), "unavailable");
}));

test("POST errors and permanent GET errors are returned without HTTP retries", async () => withMock(async agent => {
  const pool = agent.get("https://google.test");
  pool.intercept({ path: "/cancel", method: "POST" }).reply(503, "not retried");
  pool.intercept({ path: "/subscription", method: "GET" }).reply(403, "forbidden");
  assert.equal((await fetchGoogleApi("https://google.test/cancel", { method: "POST" })).status, 503);
  assert.equal((await fetchGoogleApi("https://google.test/subscription")).status, 403);
}));

test("Retry-After beyond the total deadline returns the response without retrying early", async () => withMock(async agent => {
  agent.get("https://google.test").intercept({ path: "/subscription" }).reply(429, "wait", { headers: { "retry-after": "120" } });
  const response = await fetchGoogleApi("https://google.test/subscription");
  assert.equal(response.status, 429); assert.equal(await response.text(), "wait");
}));

test("caller cancellation interrupts backoff without another request", async () => withMock(async agent => {
  process.env.GOOGLE_API_RETRY_BASE_DELAY_MS = "500";
  agent.get("https://google.test").intercept({ path: "/subscription" }).reply(503, "wait");
  const controller = new AbortController();
  const pending = fetchGoogleApi("https://google.test/subscription", { signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 20);
  try { await assert.rejects(pending, /Google API network request failed/); } finally { clearTimeout(timer); }
}));
