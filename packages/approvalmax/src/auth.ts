/**
 * `mcp-approvalmax auth`: the one-time consent, in two steps, with no web
 * server.
 *
 * 1. `mcp-approvalmax auth` prints the consent URL (authorization code grant
 *    with PKCE S256, the read-only scopes, a random state) and keeps the PKCE
 *    verifier in a private file beside the token file.
 * 2. ApprovalMax redirects the browser to the registered redirect URI with
 *    `?code=...&state=...`. `mcp-approvalmax auth "<that whole URL>"` (or just
 *    the code) exchanges it, saves the token set and lists the companies the
 *    grant reaches.
 *
 * The redirect URI only has to be one registered on the app: nothing needs to
 * be listening there, the code is read from the address bar. A code is single
 * use and dies after five minutes, so exchange it straight away.
 *
 * Nothing here prints a token or a secret.
 */
import { createHash, randomBytes } from "node:crypto";
import { envValue, readJsonFile, removeFile, writePrivateJsonFile } from "@sentry-ai/mcp-shared";
import { listApprovalMaxCompanies } from "./client.js";
import { approvalMaxAuthorizeUrl } from "./config.js";
import { approvalMaxAppCredentials, approvalMaxTokenFile, approvalMaxTokenStore } from "./standalone-host.js";
import { approvalMaxTokenRequest } from "./tokens.js";

type Env = Record<string, string | undefined>;
type Pending = { state: string; codeVerifier: string; createdAt: number };

export type AuthOptions = { env?: Env; fetch?: typeof fetch; out?: (line: string) => void };

/** The S256 challenge for a PKCE verifier (RFC 7636). */
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url");

/** A pasted redirect URL or a bare code, as `{ code, state }`. */
export function parseCodeArgument(arg: string): { code: string; state: string | null } {
  const raw = arg.trim();
  if (/^https?:\/\//i.test(raw)) {
    const url = new URL(raw);
    const error = url.searchParams.get("error");
    if (error) throw new Error(`ApprovalMax returned an error instead of a code: ${error.slice(0, 80)}.`);
    const code = url.searchParams.get("code");
    if (!code) throw new Error("That URL has no code parameter. Paste the whole address the browser was sent to after consent.");
    return { code, state: url.searchParams.get("state") };
  }
  if (!raw) throw new Error("No code given.");
  return { code: raw, state: null };
}

/** Run the auth command. Returns the process exit code. */
export async function runApprovalMaxAuth(args: string[], o: AuthOptions = {}): Promise<number> {
  const env = o.env ?? process.env;
  const out = o.out ?? ((line: string) => console.log(line));
  const pendingFile = `${approvalMaxTokenFile(env)}.pending`;
  try {
    const app = approvalMaxAppCredentials(env);
    const redirectUri = envValue(env, "APPROVALMAX_REDIRECT_URI");
    if (!redirectUri) throw new Error("APPROVALMAX_REDIRECT_URI must be set to a redirect URI registered on your ApprovalMax app.");
    const cfg = { ...app, redirectUri };

    if (args.length === 0) {
      const state = randomBytes(24).toString("base64url");
      const codeVerifier = randomBytes(48).toString("base64url");
      writePrivateJsonFile(pendingFile, { state, codeVerifier, createdAt: Date.now() } satisfies Pending);
      out("1. Open this address in a browser, sign in to ApprovalMax and choose the organisations to share:");
      out("");
      out(`   ${approvalMaxAuthorizeUrl(cfg, state, { codeChallenge: pkceChallenge(codeVerifier) })}`);
      out("");
      out("2. After you approve, the browser is sent to your redirect URI. Within five minutes, copy that whole address and run:");
      out("");
      out('   mcp-approvalmax auth "<the address you were sent to>"');
      return 0;
    }

    const { code, state } = parseCodeArgument(args[0]);
    const pending = readJsonFile<Pending>(pendingFile);
    if (!pending?.codeVerifier) throw new Error("No consent is in progress on this machine. Run `mcp-approvalmax auth` first, then use the address it sends you to.");
    if (state !== null && pending.state !== state) {
      throw new Error("The state in that address does not match the consent this machine started. Run `mcp-approvalmax auth` again and use the new address.");
    }
    const issued = await approvalMaxTokenRequest(app, { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: pending.codeVerifier }, { fetch: o.fetch });
    const store = approvalMaxTokenStore(env);
    store.write(issued);
    removeFile(pendingFile);
    out(`Connected. The token set is saved in ${store.path} (readable by you only).`);
    try {
      const companies = (await listApprovalMaxCompanies(issued.access_token, { fetch: o.fetch })).filter((c) => c.isDeleted !== true);
      out(companies.length ? "This connection reaches:" : "This connection reaches no company yet.");
      for (const c of companies) out(`   ${c.companyId}  ${c.name}`);
      if (companies.length > 1) out("Set APPROVALMAX_COMPANY_IDS to a comma-separated list of these ids to serve only some of them.");
    } catch (err) {
      out(`Connected, but the company list could not be read just now: ${(err as Error).message}`);
    }
    return 0;
  } catch (err) {
    out(`Not connected: ${(err as Error).message}`);
    return 1;
  }
}
