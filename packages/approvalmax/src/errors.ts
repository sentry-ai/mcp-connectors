/**
 * The errors an ApprovalMax tool can end in, each with the short code that
 * goes in the host's audit row. A code is a label, never a message.
 */
import { BadArgumentError, LimiterBusyError } from "@sentry-ai/mcp-shared";

export { BadArgumentError };

export class ApprovalMaxApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code = `approvalmax_${status}`) {
    super(message);
    this.name = "ApprovalMaxApiError";
    this.status = status;
    this.code = code;
  }
}

/** No stored connection reaches this company. */
export class ApprovalMaxNotConnectedError extends Error {
  readonly code = "not_connected";
  constructor(message = "ApprovalMax is not connected. An administrator connects it first.") {
    super(message);
    this.name = "ApprovalMaxNotConnectedError";
  }
}

/** The stored credential is dead: only an administrator redoing consent fixes it. */
export class ApprovalMaxReconnectError extends Error {
  readonly code = "reconnect_required";
  constructor(message: string) {
    super(message);
    this.name = "ApprovalMaxReconnectError";
  }
}

/** The company id is not one the host has enabled. Disabled companies do not exist for the tools. */
export class CompanyNotEnabledError extends Error {
  readonly code = "not_enabled";
  constructor(message = "No enabled ApprovalMax company has that id. Call approvalmax_list_companies for the ones you can read.") {
    super(message);
    this.name = "CompanyNotEnabledError";
  }
}

/** The audit code for any error a tool can throw. */
export function approvalMaxErrorCode(err: unknown): string {
  if (err instanceof BadArgumentError) return "bad_argument";
  if (err instanceof CompanyNotEnabledError) return err.code;
  if (err instanceof ApprovalMaxApiError) return err.code;
  if (err instanceof ApprovalMaxNotConnectedError) return err.code;
  if (err instanceof ApprovalMaxReconnectError) return err.code;
  if (err instanceof LimiterBusyError) return "busy";
  return "internal";
}
