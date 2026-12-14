/**
 * The ApprovalMax app's fixed facts: endpoints, the one scope list, and the
 * small pure helpers every host's OAuth routes use.
 *
 * Verified (20 Oct 2026) against ApprovalMax's own published documents:
 * - the OpenAPI document behind developer.approvalmax.com (OpenAPI 3.0.4,
 *   "ApprovalMax.PublicApi.Web 1.0"): every path under `/api/v1`, the
 *   `Bearer` scheme as OAuth 2.0 authorization code with exactly the four
 *   scopes below plus `.../public_api/write`;
 * - the identity server's discovery document
 *   (https://identity.approvalmax.com/.well-known/openid-configuration): the
 *   authorize, token and revocation endpoints, `client_secret_basic` and
 *   `client_secret_post`, PKCE `S256`.
 *
 * The API host `https://public-api.approvalmax.com` is the one the developer
 * portal's explorer names. The app is registered at developer.approvalmax.com.
 *
 * Pure: no framework and no database.
 */

export const APPROVALMAX_AUTHORIZE_URL = "https://identity.approvalmax.com/connect/authorize";
export const APPROVALMAX_TOKEN_URL = "https://identity.approvalmax.com/connect/token";
export const APPROVALMAX_REVOKE_URL = "https://identity.approvalmax.com/connect/revocation";
export const APPROVALMAX_API_BASE = "https://public-api.approvalmax.com/api/v1";

export const APPROVALMAX_READ_SCOPE = "https://www.approvalmax.com/scopes/public_api/read";

/**
 * The one list of scopes: read the Public API, keep a refresh token. Nothing
 * in this module writes to ApprovalMax and no write scope may be added
 * (`assertReadOnlyApprovalMaxScopes` enforces it): the API does offer writes
 * (create, edit and submit a request, mark a purchase order billed, add an
 * attachment) under `.../public_api/write`, and none of them is asked for.
 *
 * - `offline_access`: without it no refresh token is issued.
 * - `openid`: lets the token name its user (`sub`), which keys the host's
 *   connection row. It grants no API access.
 */
export const APPROVALMAX_SCOPES = ["openid", "offline_access", APPROVALMAX_READ_SCOPE] as const;

/** Scopes this connector refuses to hold: every write, and ApprovalMax's own MCP scopes that can act or submit. */
const WRITE_SCOPE = /\/(write|act|submit)$|\/public_api$|\/connections_api$|\/identity_api$/;

/** Throw when a scope list asks for anything that can write, or lacks `offline_access`. */
export function assertReadOnlyApprovalMaxScopes(scopes: readonly string[]): void {
  if (!scopes.includes("offline_access")) {
    throw new Error("The ApprovalMax scopes lack offline_access: no refresh token would be issued and the connection would die with its first access token.");
  }
  const writable = scopes.filter((s) => s !== "openid" && s !== "offline_access" && (WRITE_SCOPE.test(s) || !s.endsWith("/read")));
  if (writable.length) throw new Error(`Not read-only ApprovalMax scopes: ${writable.join(", ")}. This connector reads approvals and never writes them.`);
}

export type ApprovalMaxAppConfig = { clientId: string; clientSecret: string; redirectUri: string };

type Env = Record<string, string | undefined>;
const processEnv = (): Env => (typeof process === "undefined" ? {} : process.env);

/**
 * The redirect URI: APPROVALMAX_REDIRECT_URI, or `<origin><callbackPath>`. It
 * must match one registered on the ApprovalMax app exactly.
 */
export function approvalMaxRedirectUri(origin: string, env: Env = processEnv(), callbackPath = "/api/approvalmax/callback"): string {
  return env.APPROVALMAX_REDIRECT_URI?.trim() || `${origin.replace(/\/$/, "")}${callbackPath}`;
}

/** The app credentials, or what is missing. Never returns a partial config. */
export function approvalMaxConfig(origin: string, env: Env = processEnv()): { ok: true; config: ApprovalMaxAppConfig } | { ok: false; missing: string[] } {
  const clientId = env.APPROVALMAX_CLIENT_ID?.trim();
  const clientSecret = env.APPROVALMAX_CLIENT_SECRET?.trim();
  const missing = [!clientId && "APPROVALMAX_CLIENT_ID", !clientSecret && "APPROVALMAX_CLIENT_SECRET"].filter((v): v is string => Boolean(v));
  if (missing.length) return { ok: false, missing };
  return { ok: true, config: { clientId: clientId!, clientSecret: clientSecret!, redirectUri: approvalMaxRedirectUri(origin, env) } };
}

/**
 * The consent URL for the full scope list, with PKCE (S256) when the host
 * passes a challenge: the identity server supports it, and it costs nothing.
 */
export function approvalMaxAuthorizeUrl(cfg: ApprovalMaxAppConfig, state: string, o: { codeChallenge?: string; scopes?: readonly string[] } = {}): string {
  const scopes = o.scopes ?? APPROVALMAX_SCOPES;
  assertReadOnlyApprovalMaxScopes(scopes);
  const params = new URLSearchParams({ response_type: "code", client_id: cfg.clientId, redirect_uri: cfg.redirectUri, scope: scopes.join(" "), state });
  if (o.codeChallenge) {
    params.set("code_challenge", o.codeChallenge);
    params.set("code_challenge_method", "S256");
  }
  return `${APPROVALMAX_AUTHORIZE_URL}?${params.toString()}`;
}

/**
 * The user a token belongs to (`sub` in the access token, a JWT issued by the
 * identity server). Read without verifying the signature: the token came
 * straight from the token endpoint over TLS, and the id only keys the host's
 * row. Null when the token is not a JWT (then the host keys on the id token).
 */
export function approvalMaxUserIdOf(token: string): string | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    const id = claims.sub;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}
