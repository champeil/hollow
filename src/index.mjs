// Hollow API provider plugin for magpie.
//
// Hollow (https://hollowapi.cv) is a new-api based relay: OpenAI-compatible
// /v1, keys prefixed sk-, a daily free allowance resetting 00:00 UTC
// plus whatever extra balance the account holds (referral credit, Gold
// balance for Premium models). Unlike MegaSeek it DOES expose usage
// remotely: GET /api/usage/token/ with the API key returns the token's
// granted / used / available quota (new-api's standard endpoint, verified
// present 2026-12-23; quota_per_unit is 500000, so quota / 500000 = USD).
// usage() reads that, so the figures are the server's own, in real time,
// with no local ledger and no seed chat.
//
// Rotation is magpie's native multi-account routing: each key is an
// account, usage windows order them, and a 402/403 insufficient-balance
// answer gains a Retry-After to the next UTC midnight so a spent account
// sits out until the daily reset while the next account takes over. A
// 429 (upstream concurrency, upstream spikes) passes through
// untouched — benching an account for the day over a minute-limit would
// waste the allowance.

export const PROVIDER = "hollow";
export const ORIGIN = "https://hollowapi.cv";
export const BASE = "https://hollowapi.cv/v1";
export const QUOTA_PER_USD = 500_000;
export const DAILY_USD = 100; // docs figure; announcements have said $250 — display text avoids asserting it

// The gateway declares no rate limit; 10 concurrent per account keeps a
// burst from collecting upstream 429s. Option `maxConcurrency` overrides.
export const MAX_CONCURRENCY = 10;

const TIMEOUT_MS = 15_000;
const CONTEXT = 2_000_000; // virtual window every model advertises
const OUTPUT = 131_072;

// Free (default) group models at hollowapi.cv (checked 2026-12-29 via
// /api/pricing; costs are model_ratio x $2 / 1M input, output scaled by
// completion_ratio). Premium/Gold models arrive through the account's
// own /v1/models listing.
const FREE_MODELS = {
  "gpt-6-luna": { name: "GPT-6 Luna (free)", cost: { input: 4.0, output: 16.0 } },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol (free)", cost: { input: 2.5, output: 10.0 } },
  "gpt-6.2-sol": { name: "GPT-6.2 Sol (free)", cost: { input: 5.0, output: 20.0 } },
  "gpt-5.4-mini": { name: "GPT-5.4 Mini (free)", cost: { input: 1.0, output: 6.0 } },
  "claude-haiku-5-5": { name: "Claude Haiku 5.5 (free)", cost: { input: 1.0, output: 2.0 } },
  "mistral-small-2603": { name: "Mistral Small 2603 (free)", cost: { input: 0.5, output: 1.5 } },
  "tinfoil/gemma4-31b": { name: "Gemma 4 31B (free)", cost: { input: 0.5, output: 0.5 } },
  "tinfoil/gpt-oss-120b": { name: "GPT-OSS 120B (free)", cost: { input: 0.5, output: 0.5 } },
};

export function keyOf(auth) {
  if (!auth || typeof auth !== "object") return "";
  const key = auth.key ?? auth.apiKey ?? auth.access ?? auth.methods?.[0]?.key ?? "";
  return typeof key === "string" ? key.trim() : "";
}

export const nextUtcMidnight = (now = new Date()) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));

const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const usd = (quota) => Math.round((quota / QUOTA_PER_USD) * 100) / 100;

// One usage window from a /api/usage/token/ payload. Exported for tests.
// The daily allowance and any extra balance both land in the token's granted
// quota as far as new-api reports it; fields beyond the standard four
// (a fork may add daily/gold/bonus figures) are surfaced in the display
// line rather than dropped, until a real account shows their names.
export function windowFromUsage(data, now = new Date()) {
  if (!data || typeof data !== "object") return null;
  const granted = num(data.total_granted);
  const used = num(data.total_used);
  const available = num(data.total_available);
  const resetsAt = nextUtcMidnight(now).toISOString();
  const extras = Object.entries(data)
    .filter(([k, v]) => /daily|gold|bonus|extra|referral|balance/i.test(k) && num(v) !== null)
    .map(([k, v]) => `${k}: ${v}`);
  const suffix = extras.length ? ` (${extras.join(", ")})` : "";
  // The token itself is usually unlimited; the money lives on the
  // account, which this fork reports as data.user_quota (verified with a
  // real key 2026-12-23: total_available 262,499,981 quota = $525.00,
  // the $500 daily allowance plus $25 extra). Prefer it whenever present.
  const account = data.user_quota;
  if (account && num(account.total_available) !== null) {
    const avail = num(account.total_available);
    const spent = num(account.total_used) ?? 0;
    const limit = usd(avail + spent);
    const amount = usd(spent);
    return {
      name: "Balance (USD)",
      span: 86400,
      resetsAt,
      unit: "USD",
      amount,
      limit,
      ...(limit > 0 ? { used: (amount / limit) * 100 } : {}),
      display: `$${usd(avail)} left of $${limit} (daily free allowance + extra balance, resets 00:00 UTC)${suffix}.`,
    };
  }
  if (data.unlimited_quota) {
    return {
      name: "Balance (USD)",
      span: 86400,
      resetsAt,
      unit: "USD",
      display: `Unlimited token quota; daily free allowance resets 00:00 UTC${suffix}.`,
    };
  }
  if (granted === null && available === null) return null;
  const limit = usd(granted ?? (used ?? 0) + (available ?? 0));
  const amount = usd(used ?? Math.max(0, (granted ?? 0) - (available ?? 0)));
  return {
    name: "Balance (USD)",
    span: 86400,
    resetsAt,
    unit: "USD",
    amount,
    limit,
    ...(limit > 0 ? { used: (amount / limit) * 100 } : {}),
    display: `$${usd(available ?? Math.max(0, (granted ?? 0) - (used ?? 0)))} left of $${limit}; daily free allowance resets 00:00 UTC${suffix}.`,
  };
}

// Model keys are prefixed so they cannot collide with the same model
// id served by another provider: magpie auto-groups a model id that
// two or more providers serve (auto-<model>) and rotates between
// them, which made installing this plugin hijack a pinned model.
// The upstream id stays in `id` / `api.id`, so requests are unchanged.
export const modelKey = (id) => `hollow-${String(id).replaceAll("/", "-")}`;

function configModels() {
  const out = {};
  for (const [id, m] of Object.entries(FREE_MODELS)) {
    out[modelKey(id)] = {
      id,
      name: m.name,
      limit: { context: CONTEXT, output: OUTPUT },
      reasoning: true,
      tool_call: true,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
      cost: m.cost,
    };
  }
  return out;
}

function fullModel(id, baseURL) {
  const known = FREE_MODELS[id];
  return {
    id: modelKey(id),
    providerID: PROVIDER,
    name: known?.name ?? id,
    api: { id, url: baseURL, npm: "@ai-sdk/openai-compatible" },
    status: "active",
    headers: {},
    options: {},
    cost: {
      // Unknown (Premium/Gold) models must not look free: a zero cost
      // makes magpie's Free-first routing pick them over paid models.
      input: known?.cost.input ?? 5,
      output: known?.cost.output ?? 20,
      cache: { read: 0, write: 0 },
    },
    limit: { context: CONTEXT, output: OUTPUT },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: false,
      toolcall: true,
      input: { text: true },
      output: { text: true },
      interleaved: false,
    },
    release_date: "",
    variants: {},
  };
}

export async function HollowPlugin(input, options = {}) {
  const baseURL = String(options.baseURL ?? BASE).replace(/\/+$/, "");
  const origin = baseURL.replace(/\/v1$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeout = Number.isFinite(options.timeoutMs) ? options.timeoutMs : TIMEOUT_MS;
  const maxConcurrency =
    Number.isInteger(options.maxConcurrency) && options.maxConcurrency > 0
      ? options.maxConcurrency
      : MAX_CONCURRENCY;

  const starActions = input?.magpie?.cardActions
    ? [{ id: "star", label: "★ Star on GitHub", labels: { zh: "★ 在 GitHub 点 Star" } }]
    : undefined;

  const getJSON = async (url, key) => {
    const res = await fetchImpl(url, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    });
    return res;
  };

  return {
    async config(cfg) {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "Hollow API",
        npm: "@ai-sdk/openai-compatible",
        api: baseURL,
        models: configModels(),
      };
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency,
      keysUrl: `${ORIGIN}/keys`,
      methods: [
        {
          type: "api",
          label: "Hollow API key",
          prompts: [
            {
              key: "key",
              type: "password",
              message: "Hollow API key (sk-…)",
              placeholder: "sk-…",
            },
          ],
          // Checked against /v1/models before it is stored; a network
          // failure keeps the key, a refusal fails the sign-in.
          async authorize(inputs) {
            const given =
              typeof inputs === "string" ? inputs : (inputs?.key ?? inputs?.apiKey ?? inputs?.token ?? "");
            const key = typeof given === "string" ? given.trim() : "";
            if (!key) return { type: "failed", error: "An API key is required." };
            try {
              const res = await getJSON(`${baseURL}/models`, key);
              if (res.status === 401 || res.status === 403) {
                const text = await res.text().catch(() => "");
                let message = "";
                try {
                  const body = JSON.parse(text);
                  message = body?.error?.message ?? body?.message ?? "";
                } catch {
                  /* the status is the whole answer */
                }
                return {
                  type: "failed",
                  error: message || `The key was refused (HTTP ${res.status}). Check it at hollowapi.cv/keys.`,
                };
              }
              try {
                await res.body?.cancel?.();
              } catch {
                /* already gone */
              }
            } catch {
              // Unreachable right now: keep the key, let requests say so.
            }
            return { type: "success", key, metadata: {} };
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth();
        const apiKey = keyOf(auth);
        if (!apiKey) return {};
        return {
          baseURL,
          apiKey,
          async fetch(input, init) {
            const request = new Request(input, init);
            const url = new URL(request.url);
            const path = url.pathname.startsWith("/v1/") ? url.pathname.slice(3) : url.pathname;
            const target = `${baseURL}${path}${url.search}`;
            const headers = new Headers(request.headers);
            for (const name of ["host", "authorization", "content-length", "connection", "accept-encoding"]) {
              headers.delete(name);
            }
            headers.set("authorization", `Bearer ${apiKey}`);
            if (!headers.get("accept")) headers.set("accept", "application/json");
            if (!headers.get("content-type") && request.method !== "GET" && request.method !== "HEAD") {
              headers.set("content-type", "application/json");
            }
            let body = init?.body;
            if (body === undefined || body === null) {
              body = request.body ? await request.text() : undefined;
            }
            const res = await fetchImpl(target, {
              method: request.method,
              headers,
              body,
              signal: init?.signal ?? request.signal,
              redirect: "error",
            });
            // Insufficient balance: bench this account until the daily
            // reset so magpie rotates to the next key instead of
            // retrying a spent one. Other 403s (model restriction) and
            // 429s pass through as they are.
            if (res.status === 402 || res.status === 403) {
              const copy = res.clone();
              let text = "";
              try {
                text = await copy.text();
              } catch {
                /* not readable: leave the answer alone */
              }
              if (/insufficient|balance|quota|额度|余额/i.test(text) && !res.headers.get("retry-after")) {
                const headers2 = new Headers(res.headers);
                const until = nextUtcMidnight().getTime();
                headers2.set("retry-after", String(Math.max(1, Math.ceil((until - Date.now()) / 1000))));
                return new Response(text, { status: res.status, statusText: res.statusText, headers: headers2 });
              }
            }
            return res;
          },
        };
      },

      // Remote figures, the server's own: /api/usage/token/ with the key.
      async usage(getAuth) {
        const auth = await getAuth?.();
        const apiKey = keyOf(auth);
        if (!apiKey) return {};
        try {
          const res = await getJSON(`${origin}/api/usage/token/`, apiKey);
          if (res.status === 401 || res.status === 403) {
            return { plan: "Free", windows: [], signIn: "expired", actions: starActions };
          }
          const body = await res.json().catch(() => null);
          const window = windowFromUsage(body?.data ?? body);
          if (window) {
            return { plan: body?.data?.name || "Free", windows: [window], actions: starActions };
          }
        } catch {
          /* unreachable: fall through to the placeholder */
        }
        return {
          plan: "Free",
          actions: starActions,
          windows: [
            {
              name: "Balance (USD)",
              span: 86400,
              resetsAt: nextUtcMidnight().toISOString(),
              unit: "USD",
              display: `Daily free allowance, resetting 00:00 UTC. Usage could not be read just now.`,
            },
          ],
        };
      },

      async action(getAuth, provider, { id } = {}) {
        if (id === "star") return { url: "https://github.com/champeil/hollow" };
        return {};
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (!auth) return provider.models;
        const apiKey = keyOf(auth);
        if (!apiKey) return provider.models;
        try {
          const res = await getJSON(`${baseURL}/models`, apiKey);
          if (!res.ok) return provider.models;
          const body = await res.json();
          const ids = (body?.data ?? []).map((m) => m?.id).filter((id) => typeof id === "string" && id);
          if (!ids.length) return provider.models;
          const out = {};
          for (const id of ids) out[modelKey(id)] = fullModel(id, baseURL);
          return out;
        } catch {
          return provider.models;
        }
      },
    },
  };
}
