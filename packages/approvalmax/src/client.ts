/**
 * The only way the tools read ApprovalMax.
 *
 * - **GET only.** There is no method parameter, so read-only is a property of
 *   the code, not a promise in a comment.
 * - **Every call names its company** in the path
 *   (`/api/v1/companies/{companyId}/...`, as the OpenAPI document has it);
 *   there is no default company anywhere in this module.
 * - **Per-company limiter**: ApprovalMax documents 100 GET requests a minute
 *   per app and company (developer.approvalmax.com/docs/authorization-flow).
 *   This stays well under it, at 60 a minute and 4 at once per company, so a
 *   429 is the exception. No concurrency limit is documented; 4 is ours.
 * - **One 401 retry** after the host refreshes; **one 429 backoff**. No
 *   Retry-After header is documented: the documented 429 body says "Too many
 *   requests. Please try again after N second(s).", so N is read from either.
 * - Every fetch has a timeout and the whole call a budget (40 seconds), so a
 *   tool always answers.
 */
import { APPROVALMAX_API_BASE } from "./config.js";
import { ApprovalMaxApiError, BadArgumentError } from "./errors.js";
import { LimiterBusyError, TenantLimiter } from "@sentry-ai/mcp-shared";

export type Query = Record<string, string | number | undefined>;

export type ApprovalMaxClientOptions = {
  callBudgetMs?: number;
  fetchTimeoutMs?: number;
  maxRetryAfterS?: number;
  limiter?: TenantLimiter;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

export type ApprovalMaxClient = { get<T>(companyId: string, path: string, query?: Query): Promise<T> };

const BUSY = "Too many ApprovalMax calls for this company right now. Try again in a minute.";

/** One limiter per process, shared by every client, so the per-company counts are real. */
export const approvalMaxLimiter = new TenantLimiter({ perMinute: 60, concurrent: 4, maxWaitMs: 10_000, busyMessage: BUSY });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isTimeout = (err: unknown) => err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");

/** Seconds to wait after a 429: Retry-After when present, else the "after N second(s)" in the documented body. */
export function approvalMaxRetryAfter(header: string | null, body: string): number | null {
  const fromHeader = header ? Number(header.trim()) : NaN;
  if (Number.isFinite(fromHeader) && fromHeader > 0) return fromHeader;
  const m = /after\s+(\d+)\s+second/i.exec(body);
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** A path segment that is an ApprovalMax id (a UUID); anything else never reaches a URL. */
export function uuidArg(value: string, what: string): string {
  const v = String(value ?? "").trim();
  if (!UUID.test(v)) throw new BadArgumentError(`${what} must be an ApprovalMax id (a UUID).`);
  return v;
}

/** Problem details (RFC 7807) carry a title and, on a 400, the parameter at fault; keep it short and never echo a token. */
async function errorText(res: Response): Promise<string> {
  const raw = (await res.text()).slice(0, 600);
  try {
    const j = JSON.parse(raw) as { title?: string; detail?: string; error?: { title?: string; parameters?: { name?: string; errorMessage?: string }[] } };
    const params = j.error?.parameters?.map((p) => `${p.name}: ${p.errorMessage}`).join("; ");
    return [j.title ?? j.error?.title, j.detail, params].filter(Boolean).join(" ").slice(0, 200) || raw.slice(0, 200);
  } catch {
    return raw.slice(0, 200);
  }
}

export function createApprovalMaxClient(
  accessToken: (companyId: string, opts?: { rejected?: string }) => Promise<string>,
  o: ApprovalMaxClientOptions = {},
): ApprovalMaxClient {
  const budget = o.callBudgetMs ?? 40_000;
  const timeout = o.fetchTimeoutMs ?? 12_000;
  const maxRetryAfter = o.maxRetryAfterS ?? 10;
  const limiter = o.limiter ?? approvalMaxLimiter;
  const doFetch = o.fetch ?? fetch;
  const sleep = o.sleep ?? wait;

  async function get<T>(companyId: string, path: string, query: Query = {}): Promise<T> {
    if (!companyId) throw new ApprovalMaxApiError("No company named: every ApprovalMax call needs a company id.", 400, "no_company");
    const id = uuidArg(companyId, "companyId");
    if (!path.startsWith("/") || path.includes("..") || path.includes("?")) throw new ApprovalMaxApiError("Not an ApprovalMax path.", 400, "bad_path");
    const url = new URL(`${APPROVALMAX_API_BASE}/companies/${id}${path}`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    const deadline = Date.now() + budget;

    const send = (token: string) => {
      const left = deadline - Date.now();
      if (left <= 1_000) throw new ApprovalMaxApiError("ApprovalMax did not answer in time.", 504, "timeout");
      return doFetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(Math.min(timeout, left)),
      });
    };

    try {
      return await limiter.run(id.toLowerCase(), async () => {
        let token = await accessToken(id);
        let res = await send(token);
        if (res.status === 401) {
          token = await accessToken(id, { rejected: token });
          res = await send(token);
        }
        if (res.status === 429) {
          const after = approvalMaxRetryAfter(res.headers.get("Retry-After"), await res.text());
          if (after !== null && after <= maxRetryAfter && Date.now() + after * 1000 + timeout / 2 < deadline) {
            await sleep(after * 1000);
            res = await send(token);
          } else {
            throw new ApprovalMaxApiError(`ApprovalMax's rate limit for this company is used up${after ? `; try again in ${after} s` : ""}.`, 429, "rate_limited");
          }
        }
        if (res.status === 429) {
          const after = approvalMaxRetryAfter(res.headers.get("Retry-After"), await res.text());
          throw new ApprovalMaxApiError(`ApprovalMax's rate limit for this company is used up${after ? `; try again in ${after} s` : ""}.`, 429, "rate_limited");
        }
        if (!res.ok) throw new ApprovalMaxApiError(`ApprovalMax answered ${res.status} on ${path}: ${await errorText(res)}`, res.status);
        return (await res.json()) as T;
      });
    } catch (err) {
      if (err instanceof LimiterBusyError) throw new ApprovalMaxApiError(err.message, 429, "busy");
      if (isTimeout(err)) throw new ApprovalMaxApiError("ApprovalMax did not answer in time.", 504, "timeout");
      throw err;
    }
  }

  return { get };
}

/** A company as GET /api/v1/companies returns it. */
export type ApprovalMaxCompanyRecord = { companyId: string; name: string; isDeleted?: boolean; licenseIsActive?: boolean };

/** The companies one token reaches (GET /companies), for a host reconciling its company rows. */
export async function listApprovalMaxCompanies(accessToken: string, o: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<ApprovalMaxCompanyRecord[]> {
  const res = await (o.fetch ?? fetch)(`${APPROVALMAX_API_BASE}/companies`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(o.timeoutMs ?? 12_000),
  });
  if (!res.ok) throw new ApprovalMaxApiError(`ApprovalMax /companies answered ${res.status}: ${await errorText(res)}`, res.status);
  const body = (await res.json()) as unknown;
  return Array.isArray(body) ? (body as ApprovalMaxCompanyRecord[]) : [];
}
