/**
 * The token endpoint, and the one helper every host's refresh goes through.
 *
 * From developer.approvalmax.com/docs/authorization-flow (verified 20 Oct
 * 2026): the access token lives one hour; the refresh token is a 30-day
 * sliding window with no absolute maximum and it ROTATES (every refresh
 * returns a new pair, both to be saved; the previous refresh token keeps
 * working for a one-hour grace period if the response is lost). An
 * authorization code is single use and dies after five minutes. The client
 * credentials go in the POST body (`client_secret_post`), as the docs show.
 *
 * So the host holds a lock around `refreshApprovalMaxWith`, and
 * a connection unused for 30 days needs consent again: a host that wants it
 * kept alive refreshes on a schedule well inside that window.
 */
import { APPROVALMAX_REVOKE_URL, APPROVALMAX_TOKEN_URL, type ApprovalMaxAppConfig } from "./config.js";
import { ApprovalMaxReconnectError } from "./errors.js";

export type ApprovalMaxTokenResponse = { access_token: string; refresh_token: string; expires_in: number; scope?: string; id_token?: string; token_type?: string };

/** The documented sliding lifetime of a refresh token: 30 days from its last use. */
export const APPROVALMAX_REFRESH_WINDOW_DAYS = 30;

/** POST to the token endpoint (a code exchange or a refresh). Never logs or returns the body on failure beyond the short OAuth error. */
export async function approvalMaxTokenRequest(
  app: Pick<ApprovalMaxAppConfig, "clientId" | "clientSecret">,
  params: Record<string, string>,
  o: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<ApprovalMaxTokenResponse> {
  const res = await (o.fetch ?? fetch)(APPROVALMAX_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ ...params, client_id: app.clientId, client_secret: app.clientSecret }),
    signal: AbortSignal.timeout(o.timeoutMs ?? 12_000),
  });
  if (!res.ok) {
    // An OAuth error body is {"error":"invalid_grant"} and carries no secret.
    const body = (await res.text()).slice(0, 120);
    throw new ApprovalMaxReconnectError(`ApprovalMax refused the token request (HTTP ${res.status}: ${body}). An administrator reconnects ApprovalMax.`);
  }
  return checkApprovalMaxTokens((await res.json()) as ApprovalMaxTokenResponse);
}

/** A token set the host can live on, or an ApprovalMaxReconnectError naming what is missing. */
export function checkApprovalMaxTokens(t: ApprovalMaxTokenResponse): ApprovalMaxTokenResponse {
  if (!t?.access_token || !t.refresh_token || !t.expires_in) {
    throw new ApprovalMaxReconnectError("ApprovalMax issued no refresh token: offline_access is missing from the granted scopes.");
  }
  return t;
}

/**
 * Exchange and persist, inside the host's lock: `request` performs the token
 * call (usually `approvalMaxTokenRequest(app, { grant_type: "refresh_token", refresh_token })`),
 * `persist` stores the new set. Returns the new set once it is stored.
 */
export async function refreshApprovalMaxWith(
  request: () => Promise<ApprovalMaxTokenResponse>,
  persist: (tokens: ApprovalMaxTokenResponse) => Promise<void>,
  log: (line: string) => void = console.error,
): Promise<ApprovalMaxTokenResponse> {
  const tokens = checkApprovalMaxTokens(await request());
  try {
    await persist(tokens);
  } catch (err) {
    log("[approvalmax] the refresh succeeded but the new token set could not be stored; the old refresh token works for about an hour, then this connection needs consent again");
    throw err;
  }
  return tokens;
}

/**
 * Revoke a refresh token (RFC 7009). The endpoint is listed in the identity
 * server's discovery document; ApprovalMax's developer docs do not describe
 * it, and say instead that disabling or deleting the connection in the
 * Connections List (my.approvalmax.com, user profile) makes the token
 * inactive. So the host still tells the administrator to remove it there.
 * True when the server confirmed.
 */
export async function revokeApprovalMaxToken(
  app: Pick<ApprovalMaxAppConfig, "clientId" | "clientSecret">,
  refreshToken: string,
  o: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<boolean> {
  const res = await (o.fetch ?? fetch)(APPROVALMAX_REVOKE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: app.clientId, client_secret: app.clientSecret }),
    signal: AbortSignal.timeout(o.timeoutMs ?? 12_000),
  });
  return res.ok;
}
