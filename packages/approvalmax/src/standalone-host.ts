/**
 * The host this package ships: one ApprovalMax connection, for one person, on
 * their own machine.
 *
 * - The app credentials come from the environment (APPROVALMAX_CLIENT_ID,
 *   APPROVALMAX_CLIENT_SECRET) and are never written anywhere.
 * - The token set lives in a private file (0600) under the user's config
 *   directory, written by `mcp-approvalmax auth` or grown from
 *   APPROVALMAX_REFRESH_TOKEN on the first refresh. ApprovalMax refresh tokens
 *   ROTATE, so after the first refresh the file is the only place the live one
 *   exists.
 * - The companies are the ones the grant reaches (GET /companies, read once
 *   and held for ten minutes), less any marked deleted, and narrowed to
 *   APPROVALMAX_COMPANY_IDS when that is set.
 * - The audit row is one JSON line on stderr: the tool, the company id, ok or
 *   the error code, and the time taken. Never another argument or a figure.
 */
import { join } from "node:path";
import { configDir, createAccessTokenSource, createTokenStore, envValue, type TokenStore } from "@sentry-ai/mcp-shared";
import { listApprovalMaxCompanies, uuidArg } from "./client.js";
import type { ApprovalMaxAppConfig } from "./config.js";
import { ApprovalMaxApiError, ApprovalMaxNotConnectedError } from "./errors.js";
import type { ApprovalMaxCompany, ApprovalMaxHost } from "./host.js";
import { approvalMaxTokenRequest, refreshApprovalMaxWith } from "./tokens.js";

type Env = Record<string, string | undefined>;

export type StandaloneApprovalMaxOptions = {
  env?: Env;
  /** For tests: a fetch to use in place of the global one. */
  fetch?: typeof fetch;
  /** Where the audit line goes. Default stderr (stdout belongs to the MCP transport). */
  log?: (line: string) => void;
  now?: () => number;
};

/** How long the company list is held before it is read again. */
export const COMPANY_LIST_TTL_MS = 10 * 60_000;

/** Where the token set is kept: APPROVALMAX_TOKEN_FILE, or `approvalmax-tokens.json` in the config directory. */
export function approvalMaxTokenFile(env: Env = process.env): string {
  return envValue(env, "APPROVALMAX_TOKEN_FILE") ?? join(configDir(env), "approvalmax-tokens.json");
}

export function approvalMaxTokenStore(env: Env = process.env): TokenStore {
  return createTokenStore({ path: approvalMaxTokenFile(env), envRefreshToken: envValue(env, "APPROVALMAX_REFRESH_TOKEN") });
}

/** The client id and secret, or an ApprovalMaxNotConnectedError naming what is missing. */
export function approvalMaxAppCredentials(env: Env = process.env): Pick<ApprovalMaxAppConfig, "clientId" | "clientSecret"> {
  const clientId = envValue(env, "APPROVALMAX_CLIENT_ID");
  const clientSecret = envValue(env, "APPROVALMAX_CLIENT_SECRET");
  const missing = [!clientId && "APPROVALMAX_CLIENT_ID", !clientSecret && "APPROVALMAX_CLIENT_SECRET"].filter(Boolean);
  if (missing.length) throw new ApprovalMaxNotConnectedError(`ApprovalMax is not configured: ${missing.join(" and ")} must be set in this server's environment.`);
  return { clientId: clientId!, clientSecret: clientSecret! };
}

/** APPROVALMAX_COMPANY_IDS as lower-case UUIDs, or null when it is unset (every company the grant reaches). */
export function approvalMaxCompanyAllowList(env: Env = process.env): Set<string> | null {
  const raw = envValue(env, "APPROVALMAX_COMPANY_IDS");
  if (!raw) return null;
  return new Set(raw.split(",").map((v) => v.trim()).filter(Boolean).map((v) => uuidArg(v, "APPROVALMAX_COMPANY_IDS").toLowerCase()));
}

export function createStandaloneApprovalMaxHost(o: StandaloneApprovalMaxOptions = {}): ApprovalMaxHost {
  const env = o.env ?? process.env;
  const log = o.log ?? ((line: string) => console.error(line));
  const now = o.now ?? Date.now;
  // Parsed here so a malformed id fails at start, not mid-answer.
  const allow = approvalMaxCompanyAllowList(env);
  const store = approvalMaxTokenStore(env);
  const token = createAccessTokenSource({
    store,
    now: o.now,
    notConnected: () => new ApprovalMaxNotConnectedError("ApprovalMax is not connected. Run `mcp-approvalmax auth` once to give consent, or set APPROVALMAX_REFRESH_TOKEN."),
    refresh: (held) => {
      const app = approvalMaxAppCredentials(env);
      return refreshApprovalMaxWith(
        () => approvalMaxTokenRequest(app, { grant_type: "refresh_token", refresh_token: held }, { fetch: o.fetch }),
        async (tokens) => void store.write(tokens, o.now?.()),
      );
    },
  });

  let companies: { at: number; list: ApprovalMaxCompany[] } | null = null;
  async function enabledCompanies(): Promise<ApprovalMaxCompany[]> {
    if (companies && now() - companies.at < COMPANY_LIST_TTL_MS) return companies.list;
    let access = await token();
    let records;
    try {
      records = await listApprovalMaxCompanies(access, { fetch: o.fetch });
    } catch (err) {
      if (!(err instanceof ApprovalMaxApiError) || err.status !== 401) throw err;
      access = await token({ rejected: access });
      records = await listApprovalMaxCompanies(access, { fetch: o.fetch });
    }
    const list = records
      .filter((c) => c && typeof c.companyId === "string" && c.isDeleted !== true)
      .filter((c) => !allow || allow.has(c.companyId.toLowerCase()))
      .map((c) => ({ companyId: c.companyId, name: c.name }));
    companies = { at: now(), list };
    return list;
  }

  return {
    accessToken: (_companyId, opts) => token(opts),
    enabledCompanies,
    audit: (entry) => log(JSON.stringify({ audit: "approvalmax", ...entry })),
    person: { name: envValue(env, "APPROVALMAX_USER_NAME") ?? "the local user" },
    fetch: o.fetch,
  };
}
