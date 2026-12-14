import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { TenantLimiter } from "@sentry-ai/mcp-shared";
import { parseCodeArgument, pkceChallenge, runApprovalMaxAuth } from "./auth.js";
import { approvalMaxRetryAfter, createApprovalMaxClient } from "./client.js";
import { APPROVALMAX_SCOPES, approvalMaxAuthorizeUrl, assertReadOnlyApprovalMaxScopes } from "./config.js";
import { ApprovalMaxApiError } from "./errors.js";
import type { ApprovalMaxAuditEntry, ApprovalMaxHost } from "./host.js";
import { decisionOf, pendingOf, syncStateOf, turnaround, type AmRequest } from "./requests.js";
import { APPROVALMAX_MCP_VERSION, createApprovalMaxServer, runApprovalMaxTool } from "./server.js";
import { createStandaloneApprovalMaxHost } from "./standalone-host.js";
import { APPROVALMAX_TOOLS, parseApprovalMaxArgs } from "./tools.js";
import { approvalMaxTokenRequest, refreshApprovalMaxWith } from "./tokens.js";

const A = "0b1c2d3e-0000-4000-8000-00000000000a";
const B = "0b1c2d3e-0000-4000-8000-00000000000b";
const OFF = "0b1c2d3e-0000-4000-8000-0000000000ff";
const R1 = "11111111-0000-4000-8000-000000000001";
const U1 = "22222222-0000-4000-8000-000000000001";
const U2 = "22222222-0000-4000-8000-000000000002";
const NOW = Date.parse("2026-10-20T00:00:00Z");

const ev = (eventType: string, eventDate: string, authorId = U1, isSystem = false) => ({ eventType, eventDate, authorId, isSystem });

function scripted(responses: (Response | (() => Response))[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (u: string | URL, init: RequestInit) => {
    calls.push({ url: String(u), init });
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
  return { f, calls };
}
const json = (b: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers });

/** A fake host over a mocked fetch: records the audit rows and every URL. */
function fakeHost(answer: (url: URL) => unknown, over: Partial<ApprovalMaxHost> = {}) {
  const audits: ApprovalMaxAuditEntry[] = [];
  const urls: URL[] = [];
  const host: ApprovalMaxHost = {
    person: { name: "Pat Example" },
    accessToken: async () => "token",
    enabledCompanies: async () => [
      { companyId: A, name: "Example Ltd" },
      { companyId: B, name: "Sample Ltd" },
    ],
    audit: (e) => void audits.push(e),
    fetch: (async (u: string | URL) => {
      const url = new URL(String(u));
      urls.push(url);
      return json(answer(url));
    }) as typeof fetch,
    ...over,
  };
  return { host, audits, urls };
}
const spec = (n: string) => APPROVALMAX_TOOLS.find((t) => t.name === n)!;
const run = (host: ApprovalMaxHost, name: string, args: Record<string, unknown>) => runApprovalMaxTool(host, spec(name), args, { limiter: new TenantLimiter() });
const body = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text);

describe("the client", () => {
  it("GETs under the company's path with a bearer token, and nothing else", async () => {
    const { f, calls } = scripted([json({ payload: [], continuationToken: null })]);
    const c = createApprovalMaxClient(async () => "tok", { fetch: f, limiter: new TenantLimiter() });
    await c.get(A, "/xero/bills", { requestStatus: "approved", limit: 10, cursor: undefined });
    expect(calls[0].url).toBe(`https://public-api.approvalmax.com/api/v1/companies/${A}/xero/bills?requestStatus=approved&limit=10`);
    expect(calls[0].init.method).toBe("GET");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("refuses a company id that is not a UUID and a path that climbs", async () => {
    const c = createApprovalMaxClient(async () => "tok", { fetch: scripted([]).f, limiter: new TenantLimiter() });
    await expect(c.get("../admin", "/xero/bills")).rejects.toThrow(/UUID/);
    await expect(c.get(A, "/../companies")).rejects.toBeInstanceOf(ApprovalMaxApiError);
  });

  it("on a 401 asks the host for a fresh token once, naming the rejected one", async () => {
    const seen: (string | undefined)[] = [];
    const { f, calls } = scripted([json({}, 401), json([])]);
    const c = createApprovalMaxClient(async (_id, o) => (seen.push(o?.rejected), o?.rejected ? "fresh" : "stale"), { fetch: f, limiter: new TenantLimiter() });
    await c.get(A, "/userProfiles");
    expect(seen).toEqual([undefined, "stale"]);
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe("Bearer fresh");
  });

  it("backs off once on a 429, reading the wait from the documented body, then fails plainly", async () => {
    const slept: number[] = [];
    const tooMany = () => new Response("Too many requests. Please try again after 2 second(s).", { status: 429 });
    const ok = scripted([tooMany(), json([])]);
    await createApprovalMaxClient(async () => "t", { fetch: ok.f, limiter: new TenantLimiter(), sleep: async (ms) => void slept.push(ms) }).get(A, "/userProfiles");
    expect(slept).toEqual([2000]);
    const twice = scripted([tooMany(), tooMany()]);
    const err = (await createApprovalMaxClient(async () => "t", { fetch: twice.f, limiter: new TenantLimiter(), sleep: async () => {} })
      .get(A, "/userProfiles")
      .catch((e: unknown) => e)) as ApprovalMaxApiError;
    expect(err.code).toBe("rate_limited");
    expect(approvalMaxRetryAfter("7", "")).toBe(7);
    expect(approvalMaxRetryAfter(null, "nothing")).toBeNull();
  });

  it("reports a problem-details 400 by its parameter, short", async () => {
    const bad = json({ status: 400, error: { title: "Invalid input", parameters: [{ name: "requestStatus", errorMessage: "unrecognized value 'X' for 'RequestStatus'" }] } }, 400);
    const err = (await createApprovalMaxClient(async () => "t", { fetch: scripted([bad]).f, limiter: new TenantLimiter() })
      .get(A, "/xero/bills")
      .catch((e: unknown) => e)) as ApprovalMaxApiError;
    expect(err.status).toBe(400);
    expect(err.message).toContain("requestStatus: unrecognized value");
  });
});

describe("scopes and tokens", () => {
  it("asks for read and a refresh token only, and refuses every write scope", () => {
    expect(APPROVALMAX_SCOPES).toContain("https://www.approvalmax.com/scopes/public_api/read");
    expect(() => assertReadOnlyApprovalMaxScopes(APPROVALMAX_SCOPES)).not.toThrow();
    expect(() => assertReadOnlyApprovalMaxScopes([...APPROVALMAX_SCOPES, "https://www.approvalmax.com/scopes/public_api/write"])).toThrow(/Not read-only/);
    expect(() => assertReadOnlyApprovalMaxScopes([...APPROVALMAX_SCOPES, "https://www.approvalmax.com/scopes/mcp/act"])).toThrow(/Not read-only/);
    expect(() => assertReadOnlyApprovalMaxScopes(["https://www.approvalmax.com/scopes/public_api/read"])).toThrow(/offline_access/);
    const url = new URL(approvalMaxAuthorizeUrl({ clientId: "id", clientSecret: "s", redirectUri: "https://x.example/cb" }, "st", { codeChallenge: "abc" }));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe(APPROVALMAX_SCOPES.join(" "));
  });

  it("sends the client credentials in the body and refuses a set with no refresh token", async () => {
    const { f, calls } = scripted([json({ access_token: "a", refresh_token: "r", expires_in: 3600 }), json({ access_token: "a", expires_in: 3600 })]);
    await approvalMaxTokenRequest({ clientId: "id", clientSecret: "sec" }, { grant_type: "refresh_token", refresh_token: "old" }, { fetch: f });
    const sent = new URLSearchParams(String(calls[0].init.body));
    expect(sent.get("client_id")).toBe("id");
    expect(sent.get("grant_type")).toBe("refresh_token");
    await expect(approvalMaxTokenRequest({ clientId: "id", clientSecret: "sec" }, {}, { fetch: f })).rejects.toThrow(/no refresh token/);
  });

  it("refreshApprovalMaxWith shouts when a rotated set could not be stored", async () => {
    const lines: string[] = [];
    await expect(
      refreshApprovalMaxWith(
        async () => ({ access_token: "a", refresh_token: "r", expires_in: 3600 }),
        async () => {
          throw new Error("db down");
        },
        (l) => void lines.push(l),
      ),
    ).rejects.toThrow("db down");
    expect(lines[0]).toMatch(/could not be stored/);
  });
});

describe("argument validation", () => {
  it("refuses unknown arguments, bad types, out-of-range limits and odd cursors", () => {
    expect(parseApprovalMaxArgs(spec("approvalmax_requests"), { companyId: A, status: "rejected", limit: 100 }).success).toBe(true);
    expect(parseApprovalMaxArgs(spec("approvalmax_requests"), { companyId: A, limit: 101 }).success).toBe(false);
    expect(parseApprovalMaxArgs(spec("approvalmax_requests"), { companyId: A, status: "paid" }).success).toBe(false);
    expect(parseApprovalMaxArgs(spec("approvalmax_requests"), { companyId: A, method: "POST" }).success).toBe(false);
    expect(parseApprovalMaxArgs(spec("approvalmax_requests"), { companyId: A, cursor: "abc def" }).success).toBe(false);
    expect(parseApprovalMaxArgs(spec("approvalmax_requests"), { companyId: A, documentType: "journals" }).success).toBe(false);
    expect(parseApprovalMaxArgs(spec("approvalmax_requests"), {}).success).toBe(false);
    expect(parseApprovalMaxArgs(spec("approvalmax_approved_not_synced"), { companyId: A }).success).toBe(false);
    expect(parseApprovalMaxArgs(spec("approvalmax_list_companies"), {}).success).toBe(true);
  });

  it("refuses a bad date and a bad request id before any call", async () => {
    const { host, urls, audits } = fakeHost(() => ({ payload: [] }));
    const r1 = await run(host, "approvalmax_requests", { companyId: A, createdFrom: "2026-02-30" });
    expect(r1.isError).toBe(true);
    const r2 = await run(host, "approvalmax_request_detail", { companyId: A, requestId: "../../x" });
    expect(r2.isError).toBe(true);
    expect(urls).toEqual([]);
    expect(audits.map((a) => a.errorCode)).toEqual(["bad_argument", "bad_argument"]);
  });
});

describe("enabled companies only", () => {
  it("refuses a company the host has not enabled, without calling ApprovalMax, and audits the id", async () => {
    const { host, urls, audits } = fakeHost(() => ({ payload: [] }));
    const r = await run(host, "approvalmax_requests", { companyId: OFF });
    expect(r.isError).toBe(true);
    expect(body(r).error).toMatch(/approvalmax_list_companies/);
    expect(urls).toEqual([]);
    expect(audits).toEqual([expect.objectContaining({ tool: "approvalmax_requests", companyId: OFF, ok: false, errorCode: "not_enabled" })]);
  });

  it("lists only the enabled companies, with no call", async () => {
    const { host, urls } = fakeHost(() => []);
    const r = body(await run(host, "approvalmax_list_companies", {}));
    expect(r.companies.map((c: { name: string }) => c.name)).toEqual(["Example Ltd", "Sample Ltd"]);
    expect(urls).toEqual([]);
  });

  it("the gate refuses before anything else and is audited as forbidden", async () => {
    const { host, urls, audits } = fakeHost(() => [], { authorise: () => "Not on the list." });
    const r = await run(host, "approvalmax_users", { companyId: A });
    expect(body(r).error).toBe("Not on the list.");
    expect(urls).toEqual([]);
    expect(audits[0].errorCode).toBe("forbidden");
  });

  it("one audit row per call, with the tool and company only, and the footer", async () => {
    const { host, audits } = fakeHost(() => ({ payload: [{ requestId: R1, total: 10, requestStatus: { name: "Approved", value: "approved" } }], continuationToken: "next.1" }));
    const r = await run(host, "approvalmax_requests", { companyId: A, status: "approved", reference: "INV-9" });
    expect(body(r).nextCursor).toBe("next.1");
    expect(body(r).requests[0].status).toBe("approved");
    expect(r.content[1].text).toMatch(/Read from ApprovalMax for Pat Example/);
    expect(audits).toEqual([{ tool: "approvalmax_requests", companyId: A, ok: true, errorCode: null, ms: expect.any(Number) }]);
  });
});

describe("the month-end reads", () => {
  const pending: AmRequest = {
    requestId: R1,
    createdAt: "2026-10-01T00:00:00Z",
    requestStatus: "onApproval",
    events: [ev("requesterSubmitted", "2026-10-02T00:00:00Z"), ev("approverApprovedStepApproved", "2026-10-08T00:00:00Z", U2)],
  };

  it("a pending request's age, its wait at the current point and who last acted", () => {
    const p = pendingOf(pending, NOW);
    expect(p.ageDays).toBe(18);
    expect(p.daysAtCurrentPoint).toBe(12);
    expect(p.approvalsSoFar).toBe(1);
    expect(p.lastActionBy).toBe(U2);
  });

  it("awaiting approval sends onApproval, names people, and sorts the longest wait first", async () => {
    const fresh = { ...pending, requestId: "r2", events: [ev("requesterSubmitted", "2026-10-19T00:00:00Z")] };
    const { host, urls } = fakeHost((u) =>
      u.pathname.endsWith("/userProfiles") ? [{ userId: U2, firstName: "Sam", lastName: "Approver" }] : { payload: [fresh, pending], continuationToken: null },
    );
    // The server ages requests from Date.now(), so hold the clock at NOW: on the
    // real date "fresh" drifts out of the 0-2 day bucket (red from 22 Oct 2026).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    let r;
    try {
      r = body(await run(host, "approvalmax_awaiting_approval", { companyId: A }));
    } finally {
      vi.useRealTimers();
    }
    expect(urls[0].searchParams.get("requestStatus")).toBe("onApproval");
    expect(urls[0].pathname).toBe(`/api/v1/companies/${A}/xero/bills`);
    expect(r.requests.map((x: { requestId: string }) => x.requestId)).toEqual([R1, "r2"]);
    expect(r.requests[0].lastActionBy).toBe("Sam Approver");
    expect(r.byDaysAtCurrentPoint).toEqual({ "over 10 days": 1, "0-2 days": 1 });
  });

  it("the decision and the sync state come from the events", () => {
    const rejected: AmRequest = { requestId: R1, events: [ev("requesterSubmitted", "2026-10-02T00:00:00Z"), { ...ev("approverRejected", "2026-10-03T00:00:00Z", U2), comment: "Wrong GL code" }] };
    expect(decisionOf(rejected)).toMatchObject({ outcome: "rejected", byUserId: U2, comment: "Wrong GL code" });
    const base = [ev("requesterSubmitted", "2026-10-02T00:00:00Z"), ev("approverApprovedRequestApproved", "2026-10-03T00:00:00Z")];
    expect(syncStateOf({ requestId: R1, events: base })).toBe("no_sync_event");
    expect(syncStateOf({ requestId: R1, events: [...base, ev("pushedToSource", "2026-10-03T00:01:00Z", "", true)] })).toBe("synced");
    expect(syncStateOf({ requestId: R1, events: [...base, ev("pushedToSource", "2026-10-03T00:01:00Z"), ev("documentStatusSyncFailed", "2026-10-04T00:00:00Z")] })).toBe("sync_failed");
  });

  it("approved-not-synced needs fromDate, sends decidedAtOrAfter and keeps only the unsynced", async () => {
    const synced = { requestId: "s", requestStatus: "approved", events: [ev("pushedToSource", "2026-10-03T00:00:00Z")] };
    const stuck = { requestId: "n", requestStatus: "approved", events: [ev("approverApprovedRequestApproved", "2026-10-03T00:00:00Z")] };
    const { host, urls } = fakeHost(() => ({ payload: [synced, stuck] }));
    expect((await run(host, "approvalmax_approved_not_synced", { companyId: A })).isError).toBe(true);
    const r = body(await run(host, "approvalmax_approved_not_synced", { companyId: A, fromDate: "2026-10-01", documentType: "purchase-orders" }));
    expect(urls[0].pathname).toContain("/xero/purchase-orders");
    expect(urls[0].searchParams.get("decidedAtOrAfter")).toBe("2026-10-01T00:00:00Z");
    expect(r.requests.map((x: { requestId: string }) => x.requestId)).toEqual(["n"]);
  });

  it("turnaround times each approver from the request reaching their step", () => {
    const r: AmRequest = {
      requestId: R1,
      events: [
        ev("requesterSubmitted", "2026-10-01T00:00:00Z"),
        ev("approverApprovedStepApproved", "2026-10-01T10:00:00Z", U1),
        ev("approverApprovedRequestApproved", "2026-10-03T10:00:00Z", U2),
      ],
    };
    expect(turnaround([r])).toEqual([
      { userId: U2, decisions: 1, rejections: 0, medianHours: 48, maxHours: 48 },
      { userId: U1, decisions: 1, rejections: 0, medianHours: 10, maxHours: 10 },
    ]);
  });
});

// ── Over the MCP transport ─────────────────────────────────────────────────

describe("the server over the MCP transport", () => {
  it("serves the seven tools, every one marked read only, with its version and instructions", async () => {
    const server = createApprovalMaxServer(fakeHost(() => []).host, { limiter: new TenantLimiter() });
    const client = new Client({ name: "test", version: "1" });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(x), client.connect(y)]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(APPROVALMAX_TOOLS.map((t) => t.name).sort());
    expect(tools).toHaveLength(7);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false)).toBe(true);
    expect(client.getServerVersion()).toMatchObject({ name: "ApprovalMax", version: APPROVALMAX_MCP_VERSION });
    expect(client.getInstructions()).toMatch(/approvalmax_list_companies/);
    const listed = (await client.callTool({ name: "approvalmax_list_companies", arguments: {} })) as { content: { text: string }[] };
    expect(JSON.parse(listed.content[0].text).count).toBe(2);
  });
});

// ── The standalone host: environment in, a private token file out ──────────

const tokenFile = () => join(mkdtempSync(join(tmpdir(), "mcp-approvalmax-")), "tokens.json");
const APP = { APPROVALMAX_CLIENT_ID: "id", APPROVALMAX_CLIENT_SECRET: "sec" };
const COMPANIES = [
  { companyId: A, name: "Example Ltd" },
  { companyId: B, name: "Sample Ltd" },
  { companyId: OFF, name: "Closed Ltd", isDeleted: true },
];

describe("the standalone host", () => {
  it("says plainly when nothing is connected or the app credentials are missing", async () => {
    const none = createStandaloneApprovalMaxHost({ env: { ...APP, APPROVALMAX_TOKEN_FILE: tokenFile() } });
    await expect(none.accessToken(A)).rejects.toThrow(/mcp-approvalmax auth/);
    await expect(none.enabledCompanies()).rejects.toThrow(/mcp-approvalmax auth/);
    const noApp = createStandaloneApprovalMaxHost({ env: { APPROVALMAX_TOKEN_FILE: tokenFile(), APPROVALMAX_REFRESH_TOKEN: "seed" } });
    await expect(noApp.accessToken(A)).rejects.toThrow(/APPROVALMAX_CLIENT_ID and APPROVALMAX_CLIENT_SECRET/);
  });

  it("refreshes from the environment refresh token, stores the rotated set owner-only, and reads the companies once", async () => {
    const path = tokenFile();
    const s = scripted([json({ access_token: "a1", refresh_token: "r2", expires_in: 3600 }), json(COMPANIES)]);
    const host = createStandaloneApprovalMaxHost({ env: { ...APP, APPROVALMAX_TOKEN_FILE: path, APPROVALMAX_REFRESH_TOKEN: "seed-refresh" }, fetch: s.f, log: () => {} });
    expect(await host.enabledCompanies()).toEqual([
      { companyId: A, name: "Example Ltd" },
      { companyId: B, name: "Sample Ltd" },
    ]);
    expect(await host.enabledCompanies()).toHaveLength(2);
    expect(await host.accessToken(A)).toBe("a1");
    expect(s.calls.map((c) => c.url)).toEqual(["https://identity.approvalmax.com/connect/token", "https://public-api.approvalmax.com/api/v1/companies"]);
    expect(String(s.calls[0].init.body)).toContain("refresh_token=seed-refresh");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ access_token: "a1", refresh_token: "r2" });
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("narrows the companies to APPROVALMAX_COMPANY_IDS and refuses a malformed id at start", async () => {
    const s = scripted([json({ access_token: "a1", refresh_token: "r2", expires_in: 3600 }), json(COMPANIES)]);
    const host = createStandaloneApprovalMaxHost({ env: { ...APP, APPROVALMAX_TOKEN_FILE: tokenFile(), APPROVALMAX_REFRESH_TOKEN: "seed", APPROVALMAX_COMPANY_IDS: ` ${B.toUpperCase()} , ${OFF}` }, fetch: s.f, log: () => {} });
    expect(await host.enabledCompanies()).toEqual([{ companyId: B, name: "Sample Ltd" }]);
    expect(() => createStandaloneApprovalMaxHost({ env: { ...APP, APPROVALMAX_COMPANY_IDS: "not-a-uuid" } })).toThrow(/APPROVALMAX_COMPANY_IDS/);
  });

  it("the audit line names the tool and the company only", async () => {
    const lines: string[] = [];
    const host = createStandaloneApprovalMaxHost({ env: { ...APP, APPROVALMAX_TOKEN_FILE: tokenFile() }, log: (l) => lines.push(l) });
    await host.audit({ tool: "approvalmax_requests", companyId: A, ok: true, errorCode: null, ms: 5 });
    expect(JSON.parse(lines[0])).toEqual({ audit: "approvalmax", tool: "approvalmax_requests", companyId: A, ok: true, errorCode: null, ms: 5 });
  });
});

describe("the auth command", () => {
  it("reads a code from a pasted redirect address or on its own", () => {
    expect(parseCodeArgument("https://app.example.com/callback?code=abc&state=xyz")).toEqual({ code: "abc", state: "xyz" });
    expect(parseCodeArgument(" abc ")).toEqual({ code: "abc", state: null });
    expect(() => parseCodeArgument("https://app.example.com/callback?error=access_denied")).toThrow(/access_denied/);
  });

  it("computes the S256 challenge of RFC 7636's own example", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("prints a PKCE consent address, then exchanges the code with the verifier and saves the set without printing a token", async () => {
    const path = tokenFile();
    const env = { ...APP, APPROVALMAX_TOKEN_FILE: path, APPROVALMAX_REDIRECT_URI: "https://app.example.com/callback" };
    const out: string[] = [];
    expect(await runApprovalMaxAuth([], { env, out: (l) => out.push(l) })).toBe(0);
    const consent = new URL(out.find((l) => l.includes("/connect/authorize"))!.trim());
    expect(consent.searchParams.get("code_challenge_method")).toBe("S256");
    expect(consent.searchParams.get("scope")).toBe(APPROVALMAX_SCOPES.join(" "));
    const state = consent.searchParams.get("state")!;

    const none = scripted([]);
    expect(await runApprovalMaxAuth(["https://app.example.com/callback?code=c&state=forged"], { env, fetch: none.f, out: (l) => out.push(l) })).toBe(1);
    expect(none.calls).toHaveLength(0);

    const s = scripted([json({ access_token: "ACCESS-SECRET", refresh_token: "REFRESH-SECRET", expires_in: 3600 }), json(COMPANIES)]);
    expect(await runApprovalMaxAuth([`https://app.example.com/callback?code=c1&state=${state}`], { env, fetch: s.f, out: (l) => out.push(l) })).toBe(0);
    const sent = new URLSearchParams(String(s.calls[0].init.body));
    expect(sent.get("grant_type")).toBe("authorization_code");
    expect(pkceChallenge(sent.get("code_verifier")!)).toBe(consent.searchParams.get("code_challenge"));
    expect(JSON.parse(readFileSync(path, "utf8")).refresh_token).toBe("REFRESH-SECRET");
    const printed = out.join("\n");
    expect(printed).toContain(`${A}  Example Ltd`);
    expect(printed).not.toContain("Closed Ltd");
    expect(printed).not.toMatch(/ACCESS-SECRET|REFRESH-SECRET|\bsec\b/);
    // The verifier is single use: a second exchange has nothing to send.
    expect(await runApprovalMaxAuth(["c2"], { env, fetch: none.f, out: (l) => out.push(l) })).toBe(1);
  });
});

/** The package imports only the MCP SDK, zod, Node, its siblings and the shared helpers. */
describe("the ApprovalMax package keeps to its dependencies", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const files = readdirSync(dir).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f));
  const allowed = /^(zod|node:[\w/]+|@modelcontextprotocol\/sdk\/server\/(mcp|stdio)\.js|\.\/[\w-]+\.js|@sentry-ai\/mcp-shared)$/;
  it.each(files)("%s imports only what the package declares", (file) => {
    const specs = [...readFileSync(join(dir, file), "utf8").matchAll(/(?:from|import)\s+["']([^"']+)["']/g)].map((m) => m[1]);
    expect(specs.filter((s) => !allowed.test(s))).toEqual([]);
  });
});

describe("the README", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const readme = readFileSync(join(dir, "..", "README.md"), "utf8");
  it("names every tool", () => {
    for (const t of APPROVALMAX_TOOLS) expect(readme, t.name).toContain(`\`${t.name}\``);
  });
  it("documents every environment variable the package reads", () => {
    const used = new Set<string>();
    for (const f of readdirSync(dir).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f))) {
      for (const m of readFileSync(join(dir, f), "utf8").matchAll(/["`]\$?\{?(APPROVALMAX_[A-Z_]+)["`]/g)) used.add(m[1]);
    }
    const vars = [...used].sort();
    expect(vars).toEqual(["APPROVALMAX_CLIENT_ID", "APPROVALMAX_CLIENT_SECRET", "APPROVALMAX_COMPANY_IDS", "APPROVALMAX_REDIRECT_URI", "APPROVALMAX_REFRESH_TOKEN", "APPROVALMAX_TOKEN_FILE", "APPROVALMAX_USER_NAME"]);
    for (const v of vars) expect(readme, v).toContain(`\`${v}\``);
  });
});
