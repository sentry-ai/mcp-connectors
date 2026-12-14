/**
 * What a host implements to serve the ApprovalMax MCP. The core owns the
 * tools, the HTTP client and the per-company limiter; the host owns storage,
 * the lock around a refresh, which companies are enabled, who the caller is
 * and where the audit row goes. `standalone-host.ts` is the host this package
 * ships: credentials from the environment, tokens in a local file.
 */

/** An ApprovalMax company the host has enabled for the tools. */
export type ApprovalMaxCompany = {
  companyId: string;
  name: string;
};

/** One audit row per tool call: the tool and the company, never another argument or a figure. */
export type ApprovalMaxAuditEntry = {
  tool: string;
  companyId: string | null;
  ok: boolean;
  errorCode: string | null;
  ms: number;
};

/** Who is calling, for the footer and the credit on every answer. */
export type ApprovalMaxPerson = { name: string; email?: string | null };

export interface ApprovalMaxHost {
  /**
   * A live access token for the connection that reaches this company. The
   * host stores the token set,
   * refreshes it under its own lock when it is near expiry, and persists the
   * rotated refresh token (`refreshApprovalMaxWith` does the exchange and the
   * checks). `rejected` is the token ApprovalMax just answered 401 to: when it
   * is still the stored one, refresh.
   */
  accessToken(companyId: string, opts?: { rejected?: string }): Promise<string>;
  /** The companies an administrator enabled. Every other company id is refused. */
  enabledCompanies(): Promise<ApprovalMaxCompany[]>;
  /** Write one audit row. A failure to write must never block the answer, so the core catches it. */
  audit(entry: ApprovalMaxAuditEntry): Promise<void> | void;
  person: ApprovalMaxPerson;
  /**
   * Re-checked before every tool call (an allow-list, failing closed): a
   * refusal sentence, or null to proceed.
   */
  authorise?(): string | null | Promise<string | null>;
  /** The server's name on initialize when served alone. */
  serverName?: string;
  /** Replaces the default instructions sent on initialize. */
  instructions?: string;
  /** For tests: a fetch to use in place of the global one. */
  fetch?: typeof fetch;
}
