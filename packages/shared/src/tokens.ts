/**
 * Token housekeeping a standalone connector needs: when an access token is
 * still good to send, a small JSON file for the refreshed token set, and a
 * single-flight so one process never runs two refreshes at once.
 *
 * The file is written with mode 0600 inside a 0700 directory under the user's
 * config directory, replaced atomically (write a temporary file, then rename),
 * and never logged.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Refresh this long before the access token expires. */
export const EXPIRY_SKEW_MS = 60_000;

/** Whether an access token expiring at `expiresAt` is still good to send. */
export const tokenLive = (expiresAt: Date, now = Date.now()) => expiresAt.getTime() - now > EXPIRY_SKEW_MS;

type Env = Record<string, string | undefined>;

/**
 * The directory a connector keeps its files in: `%APPDATA%` on Windows,
 * otherwise `$XDG_CONFIG_HOME` or `~/.config`, then `sentry-ai-mcp`.
 */
export function configDir(env: Env = process.env, platform: string = process.platform): string {
  const base = platform === "win32" ? env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming") : env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "sentry-ai-mcp");
}

/** Read a JSON file, or null when it is missing or unreadable. Never throws and never logs its content. */
export function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Write a JSON file readable by its owner only (0600, in a 0700 directory), atomically. */
export function writePrivateJsonFile(path: string, value: unknown): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  // An existing file keeps its old mode through writeFileSync, so set it outright.
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** Delete a file if it exists. */
export function removeFile(path: string): void {
  rmSync(path, { force: true });
}

/** A short fingerprint of a secret, so a file can say which credential it came from without holding it twice. */
export const fingerprint = (secret: string) => createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 16);

/**
 * One run at a time per key: a second caller with the same key waits for the
 * first run's result instead of starting its own. A refresh token that rotates
 * must never be exchanged twice at once.
 */
export function singleFlight<T>(): (key: string, fn: () => Promise<T>) => Promise<T> {
  const running = new Map<string, Promise<T>>();
  return (key, fn) => {
    const held = running.get(key);
    if (held) return held;
    const p = fn().finally(() => running.delete(key));
    running.set(key, p);
    return p;
  };
}

// ── A token set kept on this machine ────────────────────────────────────────

/** What a token endpoint returns, as far as a store needs it. */
export type IssuedTokens = { access_token: string; refresh_token: string; expires_in: number; scope?: string };

/** The token set as it sits in the file. `seed` fingerprints the environment refresh token it grew from, if any. */
export type StoredTokens = { access_token: string; refresh_token: string; expires_at: number; scope?: string; seed: string | null };

export type TokenStore = {
  readonly path: string;
  /** The set to use now, or null when there is neither a file nor a refresh token in the environment. */
  read(): StoredTokens | null;
  /** Persist a freshly issued set. */
  write(tokens: IssuedTokens, now?: number): StoredTokens;
  clear(): void;
};

/**
 * A token set in a private file, optionally seeded from a refresh token in
 * the environment.
 *
 * The file wins once it exists: a refresh may rotate the refresh token, and
 * the rotated one lives only in the file. The exception is a file that grew
 * from a DIFFERENT environment refresh token than the one set now: then the
 * environment was changed on purpose (a new consent) and it wins.
 */
export function createTokenStore(o: { path: string; envRefreshToken?: string }): TokenStore {
  const envToken = o.envRefreshToken?.trim() || undefined;
  const seed = envToken ? fingerprint(envToken) : null;
  const valid = (t: StoredTokens | null): t is StoredTokens => !!t && typeof t.refresh_token === "string" && t.refresh_token.length > 0;
  return {
    path: o.path,
    read() {
      const file = readJsonFile<StoredTokens>(o.path);
      const fromFile = valid(file) ? file : null;
      if (envToken && (!fromFile || (fromFile.seed && fromFile.seed !== seed))) {
        return { access_token: "", refresh_token: envToken, expires_at: 0, seed };
      }
      return fromFile;
    },
    write(tokens, now = Date.now()) {
      const stored: StoredTokens = { access_token: tokens.access_token, refresh_token: tokens.refresh_token, expires_at: now + tokens.expires_in * 1000, scope: tokens.scope, seed };
      writePrivateJsonFile(o.path, stored);
      return stored;
    },
    clear() {
      removeFile(o.path);
    },
  };
}

/**
 * A live access token from a store: the stored one while it is good and was
 * not just rejected, otherwise one refresh (single flight). Before refreshing
 * it reads the file again, so a second process that already refreshed is
 * followed rather than raced.
 *
 * `refresh` exchanges the held refresh token and PERSISTS the new set itself
 * (the connector's own refresh helper does both), then returns it.
 */
export function createAccessTokenSource(o: {
  store: TokenStore;
  refresh: (heldRefreshToken: string) => Promise<{ access_token: string }>;
  notConnected: () => Error;
  now?: () => number;
}): (opts?: { rejected?: string }) => Promise<string> {
  const flight = singleFlight<string>();
  const now = o.now ?? Date.now;
  const usable = (t: StoredTokens, rejected?: string) => !!t.access_token && t.access_token !== rejected && tokenLive(new Date(t.expires_at), now());
  return async (opts = {}) => {
    const held = o.store.read();
    if (!held) throw o.notConnected();
    if (usable(held, opts.rejected)) return held.access_token;
    return flight("refresh", async () => {
      const again = o.store.read() ?? held;
      if (usable(again, opts.rejected)) return again.access_token;
      return (await o.refresh(again.refresh_token)).access_token;
    });
  };
}
