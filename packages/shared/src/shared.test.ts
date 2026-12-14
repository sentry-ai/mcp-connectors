// Ported from the source's limiter and argument tests, plus the token file helpers.
import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { BadArgumentError, dateRange, isoDate } from "./args.js";
import { envFlag, envValue } from "./env.js";
import { LimiterBusyError, TenantLimiter } from "./limiter.js";
import { configDir, createAccessTokenSource, createTokenStore, fingerprint, readJsonFile, singleFlight, tokenLive, writePrivateJsonFile } from "./tokens.js";

test("dates must be real YYYY-MM-DD dates in order", () => {
  assert.equal(isoDate(undefined, "x"), undefined);
  assert.equal(isoDate("2026-02-28", "x"), "2026-02-28");
  assert.throws(() => isoDate("2026-02-30", "x"), BadArgumentError);
  assert.throws(() => isoDate("28/02/2026", "x"), BadArgumentError);
  assert.throws(() => isoDate("2026-2-3", "x"), BadArgumentError);
  assert.throws(() => isoDate("2026-02-28) || 1==1", "x"), BadArgumentError, "nothing rides into a query");
  assert.deepEqual(dateRange("2026-01-01", "2026-03-31", "from", "to"), { from: "2026-01-01", to: "2026-03-31" });
  assert.throws(() => dateRange("2026-04-01", "2026-03-31", "from", "to"), BadArgumentError);
});

// ── Limiter ─────────────────────────────────────────────────────────────────

test("at most N concurrent per key, other keys unaffected", async () => {
  const lim = new TenantLimiter({ concurrent: 2, perMinute: 100, maxWaitMs: 1000 });
  let inFlight = 0;
  let peak = 0;
  const job = () =>
    lim.run("t1", async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
    });
  await Promise.all([job(), job(), job(), job(), job()]);
  assert.equal(peak, 2);
  // t2 runs while t1 is saturated.
  const hold = Promise.all([job(), job()]);
  assert.equal(await lim.run("t2", async () => "ok"), "ok");
  await hold;
});

test("the per-minute budget refuses rather than queueing past the wait cap", async () => {
  let t = 0;
  const lim = new TenantLimiter({ perMinute: 3, concurrent: 5, maxWaitMs: 5_000, now: () => t });
  for (let i = 0; i < 3; i++) await lim.run("t", async () => i);
  await assert.rejects(lim.run("t", async () => 4), LimiterBusyError);
  const err = (await lim.run("t", async () => 4).catch((e: unknown) => e)) as LimiterBusyError;
  assert.equal(err.retryInMs, 60_000, "a full minute window says how long until it frees");
  t = 60_001;
  assert.equal(await lim.run("t", async () => "next minute"), "next minute");
});

test("headroom reads the minute's calls left without spending any, and frees as the window rolls", async () => {
  let t = 0;
  const lim = new TenantLimiter({ perMinute: 3, concurrent: 5, maxWaitMs: 5_000, now: () => t });
  assert.deepEqual(lim.headroom("t"), { remaining: 3, resetInMs: 0 }, "an unseen tenant has the whole minute");
  await lim.run("t", async () => 1);
  t = 20_000;
  await lim.run("t", async () => 2);
  await lim.run("t", async () => 3);
  assert.deepEqual(lim.headroom("t"), { remaining: 0, resetInMs: 40_000 }, "full: the oldest start leaves the window in 40 s");
  assert.deepEqual(lim.headroom("t"), { remaining: 0, resetInMs: 40_000 }, "reading it spends nothing");
  assert.deepEqual(lim.headroom("other"), { remaining: 3, resetInMs: 0 }, "per tenant");
  t = 60_000;
  assert.deepEqual(lim.headroom("t"), { remaining: 1, resetInMs: 20_000 }, "the first start has rolled out of the window");
  t = 80_000;
  assert.equal(lim.headroom("t").remaining, 3);
});

test("two callers back to back share the minute: the second gets what is left, then a refusal with the wait", async () => {
  let t = 0;
  const lim = new TenantLimiter({ perMinute: 10, concurrent: 5, maxWaitMs: 5_000, now: () => t });
  for (let i = 0; i < 7; i++) await lim.run("t", async () => i);
  t = 1_000;
  const left = lim.headroom("t").remaining;
  assert.equal(left, 3);
  for (let i = 0; i < left; i++) await lim.run("t", async () => i);
  const err = (await lim.run("t", async () => 0).catch((e: unknown) => e)) as LimiterBusyError;
  assert.ok(err instanceof LimiterBusyError);
  assert.equal(err.retryInMs, 59_000);
});

// ── Token helpers ───────────────────────────────────────────────────────────

test("a token is live until a minute before it expires", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(tokenLive(new Date(now + 5 * 60_000), now), true);
  assert.equal(tokenLive(new Date(now + 30_000), now), false);
});

test("the token file is owner-only, replaced in place, and unreadable files read as null", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-shared-"));
  const path = join(dir, "nested", "tokens.json");
  assert.equal(readJsonFile(path), null);
  writePrivateJsonFile(path, { a: 1 });
  writePrivateJsonFile(path, { a: 2 });
  assert.deepEqual(readJsonFile(path), { a: 2 });
  if (process.platform !== "win32") {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "nested")).mode & 0o777, 0o700);
  }
});

test("the config directory follows the platform's convention", () => {
  assert.equal(configDir({ XDG_CONFIG_HOME: "/x/cfg" }, "linux"), join("/x/cfg", "sentry-ai-mcp"));
  assert.equal(configDir({ APPDATA: "C:\\Users\\jane\\AppData\\Roaming" }, "win32"), join("C:\\Users\\jane\\AppData\\Roaming", "sentry-ai-mcp"));
  assert.match(configDir({}, "darwin"), /\.config[\\/]sentry-ai-mcp$/);
});

test("single flight shares one run per key", async () => {
  const flight = singleFlight<number>();
  let runs = 0;
  const work = async () => {
    runs += 1;
    await new Promise((r) => setTimeout(r, 10));
    return runs;
  };
  const [a, b] = await Promise.all([flight("k", work), flight("k", work)]);
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(await flight("k", work), 2);
});

test("a fingerprint is stable, short and not the secret", () => {
  assert.equal(fingerprint("secret-value"), fingerprint("secret-value"));
  assert.notEqual(fingerprint("secret-value"), fingerprint("other-value"));
  assert.equal(fingerprint("secret-value").includes("secret"), false);
});

test("a flag is on only when it says so plainly", () => {
  for (const v of ["true", "TRUE", "1", "yes", " true "]) assert.equal(envFlag({ F: v }, "F"), true, v);
  for (const v of [undefined, "", "false", "0", "on", "tru", "enabled"]) assert.equal(envFlag({ F: v }, "F"), false, String(v));
  assert.equal(envValue({ A: "  x " }, "A"), "x");
  assert.equal(envValue({ A: "   " }, "A"), undefined);
});

// ── The token store and the access token source ─────────────────────────────

const tmpFile = () => join(mkdtempSync(join(tmpdir(), "mcp-store-")), "tokens.json");

test("the store prefers its file, unless the environment refresh token was changed", () => {
  const path = tmpFile();
  assert.equal(createTokenStore({ path }).read(), null);
  const seeded = createTokenStore({ path, envRefreshToken: "env-one" });
  assert.equal(seeded.read()?.refresh_token, "env-one");
  seeded.write({ access_token: "a1", refresh_token: "rotated", expires_in: 300 }, 1_000);
  assert.deepEqual(seeded.read(), { access_token: "a1", refresh_token: "rotated", expires_at: 301_000, seed: fingerprint("env-one") });
  // Same environment token: the rotated one in the file wins.
  assert.equal(createTokenStore({ path, envRefreshToken: "env-one" }).read()?.refresh_token, "rotated");
  // A new environment token (a new consent) wins over the old file.
  assert.equal(createTokenStore({ path, envRefreshToken: "env-two" }).read()?.refresh_token, "env-two");
  // No environment token at all: the file stands.
  assert.equal(createTokenStore({ path }).read()?.refresh_token, "rotated");
});

test("the access token source reuses a live token, refreshes once when it is stale or rejected", async () => {
  const path = tmpFile();
  const store = createTokenStore({ path });
  let t = 0;
  let refreshes = 0;
  const source = createAccessTokenSource({
    store,
    now: () => t,
    notConnected: () => new Error("not connected"),
    refresh: async (held) => {
      refreshes += 1;
      await new Promise((r) => setTimeout(r, 5));
      return store.write({ access_token: `access-${refreshes}`, refresh_token: `${held}+`, expires_in: 300 }, t);
    },
  });
  await assert.rejects(source(), /not connected/);
  store.write({ access_token: "access-0", refresh_token: "r", expires_in: 300 }, t);
  assert.equal(await source(), "access-0");
  assert.equal(refreshes, 0);
  // Rejected by the API: two callers at once share one refresh.
  assert.deepEqual(await Promise.all([source({ rejected: "access-0" }), source({ rejected: "access-0" })]), ["access-1", "access-1"]);
  assert.equal(refreshes, 1);
  // Past expiry (less the skew): refresh again, with the rotated refresh token.
  t = 300_000;
  assert.equal(await source(), "access-2");
  assert.equal(store.read()?.refresh_token, "r++");
});
