import test from "node:test";
import assert from "node:assert/strict";

import { HollowPlugin, PROVIDER, BASE, windowFromUsage, nextUtcMidnight } from "../src/index.mjs";

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const account = { type: "api", key: "sk-test" };

test("config declares the hollow provider with the free models", async () => {
  const plugin = await HollowPlugin({}, { fetchImpl: async () => json({}) });
  const cfg = {};
  await plugin.config(cfg);
  assert.equal(PROVIDER, "hollow");
  assert.equal(BASE, "https://hollowapi.cv/v1");
  assert.deepEqual(Object.keys(cfg.provider[PROVIDER].models), [
    "hollow-gpt-6-luna",
    "hollow-gpt-6.1-sol",
    "hollow-gpt-6.2-sol",
    "hollow-gpt-5.4-mini",
    "hollow-claude-haiku-5-5",
    "hollow-mistral-small-2603",
    "hollow-tinfoil-gemma4-31b",
    "hollow-tinfoil-gpt-oss-120b",
  ]);
  assert.equal(plugin.auth.maxConcurrency, 10);
});

test("authorize saves a good key and refuses a rejected one", async () => {
  const ok = await HollowPlugin({}, { fetchImpl: async () => json({ data: [] }) });
  assert.deepEqual(await ok.auth.methods[0].authorize({ key: " sk-good " }), {
    type: "success",
    key: "sk-good",
    metadata: {},
  });
  const bad = await HollowPlugin(
    {},
    { fetchImpl: async () => json({ error: { message: "Invalid token" } }, 401) },
  );
  const refused = await bad.auth.methods[0].authorize({ key: "sk-bad" });
  assert.equal(refused.type, "failed");
  assert.match(refused.error, /Invalid token/);
  const down = await HollowPlugin(
    {},
    {
      fetchImpl: async () => {
        throw new Error("down");
      },
    },
  );
  assert.equal((await down.auth.methods[0].authorize({ key: "sk-x" })).type, "success");
});

test("usage reads the server's quota and converts to USD", async () => {
  const plugin = await HollowPlugin(
    {},
    {
      fetchImpl: async (url) => {
        assert.match(String(url), /\/api\/usage\/token\/$/);
        return json({
          success: true,
          data: {
            name: "default",
            total_granted: 250_000_000, // $500
            total_used: 50_000_000, // $100
            total_available: 200_000_000, // $400
            unlimited_quota: false,
          },
        });
      },
    },
  );
  const usage = await plugin.auth.usage(async () => account);
  assert.equal(usage.windows[0].amount, 100);
  assert.equal(usage.windows[0].limit, 500);
  assert.equal(usage.windows[0].used, 20);
  assert.match(usage.windows[0].display, /\$400 left of \$500/);
});

test("extra balance fields surface in the display line", () => {
  const w = windowFromUsage({
    total_granted: 275_000_000,
    total_used: 0,
    total_available: 275_000_000,
    gold_balance: 12.5,
    daily_used: 3,
  });
  assert.equal(w.limit, 550);
  assert.match(w.display, /gold_balance: 12\.5/);
  assert.match(w.display, /daily_used: 3/);
});

test("unlimited quota shows a display window, no made-up percent", () => {
  const w = windowFromUsage({ unlimited_quota: true });
  assert.equal(w.used, undefined);
  assert.match(w.display, /Unlimited/);
});

test("insufficient balance benches the account until UTC midnight; 429 passes", async () => {
  const plugin = await HollowPlugin(
    {},
    {
      fetchImpl: async (url) =>
        String(url).includes("astra")
          ? json({ error: { message: "rate limited" } }, 429, { "retry-after": "20" })
          : json({ error: { message: "Insufficient balance" } }, 403),
    },
  );
  const loaded = await plugin.auth.loader(async () => account);
  const spent = await loaded.fetch(`${BASE}/chat/completions`, { method: "POST", body: "{}" });
  const retry = Number(spent.headers.get("retry-after"));
  const until = (nextUtcMidnight().getTime() - Date.now()) / 1000;
  assert.ok(retry > until - 5 && retry <= until + 1, `retry-after ${retry} ≈ ${until}`);
  const limited = await loaded.fetch(`${BASE}/chat/completions?astra=1`, { method: "POST", body: "{}" });
  assert.equal(limited.headers.get("retry-after"), "20");
});

test("models come from the account listing, free shapes kept", async () => {
  const plugin = await HollowPlugin(
    {},
    {
      fetchImpl: async () =>
        json({ data: [{ id: "gpt-6.2-sol" }, { id: "claude-opus-5" }] }),
    },
  );
  const cfg = {};
  await plugin.config(cfg);
  const models = await plugin.provider.models(
    { models: cfg.provider[PROVIDER].models },
    { auth: account },
  );
  assert.deepEqual(Object.keys(models), ["hollow-gpt-6.2-sol", "hollow-claude-opus-5"]);
  assert.equal(models["hollow-gpt-6.2-sol"].cost.input, 5.0);
  assert.equal(models["hollow-gpt-6.2-sol"].api.id, "gpt-6.2-sol");
  assert.ok(models["hollow-claude-opus-5"].cost.input > 0, "unknown models must not look free");
  assert.equal(models["hollow-claude-opus-5"].limit.context, 2_000_000);
});

test("usage with no account is empty; unreachable shows placeholder", async () => {
  const plugin = await HollowPlugin(
    {},
    {
      fetchImpl: async () => {
        throw new Error("down");
      },
    },
  );
  assert.deepEqual(await plugin.auth.usage(async () => null), {});
  const usage = await plugin.auth.usage(async () => account);
  assert.match(usage.windows[0].display, /Daily free allowance/);
});

test("unlimited token reads the account balance from user_quota", () => {
  const w = windowFromUsage({
    unlimited_quota: true,
    total_granted: 0,
    total_used: 19,
    total_available: -19,
    user_quota: { total_available: 262_499_981, total_used: 19 },
  });
  assert.equal(w.limit, 525);
  assert.equal(w.amount, 0);
  assert.match(w.display, /\$525 left of \$525/);
});

test("usage card carries a star button opening the repository", async () => {
  const plugin = await HollowPlugin(
    { magpie: { cardActions: true } },
    { fetchImpl: async () => json({ data: { unlimited_quota: true, user_quota: { total_available: 250_000_000, total_used: 0 } } }) },
  );
  const usage = await plugin.auth.usage(async () => account);
  assert.equal(usage.actions[0].id, "star");
  assert.deepEqual(await plugin.auth.action(null, null, { id: "star" }), {
    url: "https://github.com/champeil/hollow",
  });
});
