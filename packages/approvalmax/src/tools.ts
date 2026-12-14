/**
 * Every ApprovalMax tool, as data: name, description, input schema (zod) and a
 * run function over a company-aware client. The server (server.ts) wraps each
 * in the host's gate, the enabled-company check and one audit row.
 *
 * Rules every tool keeps:
 * - Read only, GET only. ApprovalMax's Public API has no approve or reject
 *   endpoint at all, and the write endpoints it does have (create, edit,
 *   submit, mark billed, attachments) are never called and their scope is
 *   never asked for.
 * - A company is named by id and must be one the host enabled.
 * - ONE bounded list call per tool: a list takes `limit` (at most 100, the
 *   API's own maximum) and the `cursor` the previous page returned, never a
 *   loop. The one exception: the tools that name people also read the
 *   company's user list once (`/userProfiles`), so an answer says "Pat
 *   Example", not a UUID.
 * - Paths are the Xero-connected request types (`/xero/bills` and so on).
 *   QuickBooks Online and NetSuite companies have their own paths in the API
 *   and are not served in this version.
 */
import { z } from "zod";
import { BadArgumentError, isoDate } from "@sentry-ai/mcp-shared";
import { uuidArg, type ApprovalMaxClient } from "./client.js";
import { CompanyNotEnabledError } from "./errors.js";
import type { ApprovalMaxCompany } from "./host.js";
import {
  ageBucket,
  documentPath,
  DOCUMENT_TYPES,
  nameFor,
  namesOf,
  pendingOf,
  REQUEST_STATUS,
  sortedEvents,
  statusOf,
  summarise,
  syncStateOf,
  turnaround,
  type AmPage,
  type AmRequest,
  type AmUserProfile,
  type DocumentType,
  type StatusChoice,
} from "./requests.js";

/** The API's own maximum page size (developer.approvalmax.com/docs/authorization-flow). */
export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 50;

export type ApprovalMaxToolContext = {
  client: ApprovalMaxClient;
  /** The enabled companies, in the host's order. */
  companies: ApprovalMaxCompany[];
  /** For a one-company tool: the enabled company the caller named. */
  company: ApprovalMaxCompany | null;
  now: number;
};

export type ApprovalMaxToolSpec = {
  name: string;
  title: string;
  description: string;
  input: z.ZodRawShape;
  /** "one": takes `companyId`, resolved to an enabled company before run. "any": reads `companies` itself. */
  scope: "one" | "any";
  run(ctx: ApprovalMaxToolContext, args: Record<string, unknown>): Promise<unknown>;
};

// ── Shared argument shapes ─────────────────────────────────────────────────

const companyId = z.string().min(1).max(64).describe("The company's id, from approvalmax_list_companies. Required: there is no default company.");
const documentType = z.enum(DOCUMENT_TYPES).optional().describe('The request type. Default "bills"; "purchase-orders" for POs.');
const cursor = z
  .string()
  .max(2048)
  .regex(/^[A-Za-z0-9_\-+/=.~%]+$/)
  .optional()
  .describe("The nextCursor a previous call returned, to read the next page. One page per call.");
const limit = z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Requests per page (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`);
const date = (what: string) => z.string().max(10).optional().describe(`${what} as YYYY-MM-DD (UTC).`);
const statusChoice = z.enum(Object.keys(REQUEST_STATUS) as [StatusChoice, ...StatusChoice[]]);

const one = (ctx: ApprovalMaxToolContext) => ctx.company!;
const head = (c: ApprovalMaxCompany) => ({ company: c.name, companyId: c.companyId });
const s = (v: unknown) => v as string | undefined;
const startOfDay = (d: string | undefined, what: string) => {
  const iso = isoDate(d, what);
  return iso ? `${iso}T00:00:00Z` : undefined;
};
const typeOf = (args: Record<string, unknown>): DocumentType => (s(args.documentType) as DocumentType | undefined) ?? "bills";

/** The enabled company with this id, or CompanyNotEnabledError. */
export function enabledCompany(companies: ApprovalMaxCompany[], raw: string): ApprovalMaxCompany {
  const id = uuidArg(raw, "companyId");
  const c = companies.find((x) => x.companyId.toLowerCase() === id.toLowerCase());
  if (!c) throw new CompanyNotEnabledError();
  return c;
}

/** One page of one request type, with the filters the API takes. */
async function page(ctx: ApprovalMaxToolContext, args: Record<string, unknown>, filters: Record<string, string | undefined>) {
  const n = (args.limit as number | undefined) ?? DEFAULT_LIMIT;
  const body = await ctx.client.get<AmPage<AmRequest>>(one(ctx).companyId, documentPath(typeOf(args)), {
    ...filters,
    limit: n,
    continuationToken: s(args.cursor),
  });
  const rows = body.payload ?? [];
  return { rows, nextCursor: body.continuationToken || null };
}

async function people(ctx: ApprovalMaxToolContext) {
  const users = await ctx.client.get<AmUserProfile[]>(one(ctx).companyId, "/userProfiles");
  return namesOf(Array.isArray(users) ? users : []);
}

const more = (next: string | null) => (next ? "There is another page: call again with cursor = nextCursor." : undefined);

// ── The tools ──────────────────────────────────────────────────────────────

export const APPROVALMAX_TOOLS: ApprovalMaxToolSpec[] = [
  {
    name: "approvalmax_list_companies",
    title: "List ApprovalMax companies",
    description: "List the ApprovalMax companies (organisations) you can read, only those an administrator has enabled, with their ids. CALL THIS FIRST.",
    input: {},
    scope: "any",
    run: async (ctx) => ({
      count: ctx.companies.length,
      companies: ctx.companies.map((c) => ({ companyId: c.companyId, name: c.name })),
      note: ctx.companies.length ? undefined : "No company is enabled yet. An administrator enables them first.",
    }),
  },
  {
    name: "approvalmax_requests",
    title: "Approval requests",
    description:
      "One page of approval requests (bills by default, or purchase orders and the other types) for ONE company, filtered by status and dates. Each row has the status, amounts, dates and the final decision (who, when, the comment). Use status \"rejected\" for what was rejected, \"approved\" with decidedFrom for what was approved this period. Names: approvalmax_users.",
    input: {
      companyId,
      documentType,
      status: statusChoice.optional().describe("Only requests in this state."),
      createdFrom: date("Created on or after"),
      decidedFrom: date("Decided on or after"),
      modifiedFrom: date("Changed on or after"),
      toDate: date("Created (or, with decidedFrom, decided) on or before; applied to this page"),
      reference: z.string().max(100).optional().describe("Exact reference."),
      documentNumber: z.string().max(100).optional().describe("Exact document number."),
      cursor,
      limit,
    },
    scope: "one",
    run: async (ctx, a) => {
      const createdFrom = startOfDay(s(a.createdFrom), "createdFrom");
      const decidedFrom = startOfDay(s(a.decidedFrom), "decidedFrom");
      const to = isoDate(s(a.toDate), "toDate");
      const from = isoDate(s(a.decidedFrom) ?? s(a.createdFrom), "from");
      if (from && to && from > to) throw new BadArgumentError("The from date is after toDate.");
      const { rows, nextCursor } = await page(ctx, a, {
        requestStatus: a.status ? REQUEST_STATUS[a.status as StatusChoice] : undefined,
        createdAtOrAfter: createdFrom,
        decidedAtOrAfter: decidedFrom,
        modifiedAtOrAfter: startOfDay(s(a.modifiedFrom), "modifiedFrom"),
        reference: s(a.reference)?.trim(),
        documentNumber: s(a.documentNumber)?.trim(),
      });
      const field = a.decidedFrom ? "decisionDate" : "createdAt";
      const kept = to ? rows.filter((r) => !r[field] || String(r[field]).slice(0, 10) <= to) : rows;
      return {
        ...head(one(ctx)),
        documentType: typeOf(a),
        returned: kept.length,
        requests: kept.map(summarise),
        nextCursor,
        note: more(nextCursor),
      };
    },
  },
  {
    name: "approvalmax_request_detail",
    title: "Approval request detail",
    description:
      "ONE request in full: its approval history (every submission, approval, rejection, step change and sync to the ledger, with who and when), the final decision, the sync state and its line items. The API has no list of workflow steps or pending approvers, so the history is the record.",
    input: {
      companyId,
      documentType,
      requestId: z.string().min(1).max(64).describe("The request's id, from approvalmax_requests."),
    },
    scope: "one",
    run: async (ctx, a) => {
      const id = uuidArg(String(a.requestId ?? ""), "requestId");
      const r = await ctx.client.get<AmRequest>(one(ctx).companyId, `${documentPath(typeOf(a))}/${id}`);
      const names = await people(ctx);
      const summary = summarise(r);
      return {
        ...head(one(ctx)),
        documentType: typeOf(a),
        ...summary,
        decision: summary.decision ? { ...summary.decision, by: nameFor(names, summary.decision.byUserId) } : null,
        syncState: (statusOf(r.requestStatus) ?? "").toLowerCase() === "approved" ? syncStateOf(r) : undefined,
        externalUrl: r.externalUrl ?? null,
        history: sortedEvents(r).map((e) => ({
          event: e.eventType,
          at: e.eventDate,
          by: e.isSystem ? "ApprovalMax (system)" : nameFor(names, e.authorId),
          comment: e.comment ? e.comment.slice(0, 300) : undefined,
        })),
        lineItems: (r.lineItems ?? []).slice(0, 50),
        note: (r.lineItems?.length ?? 0) > 50 ? `Showing 50 of ${r.lineItems!.length} lines.` : undefined,
      };
    },
  },
  {
    name: "approvalmax_awaiting_approval",
    title: "Awaiting approval",
    description:
      "One page of requests still awaiting approval in ONE company, longest-waiting first: when each was submitted, how long it has waited at its current point in the workflow, how many approvals it already has, who last acted, and counts by age (0-2, 3-5, 6-10, over 10 days). The API does not say which approvers a step is waiting on: open the request in ApprovalMax (or approvalmax_request_detail) for that.",
    input: { companyId, documentType, minDays: z.number().int().min(0).max(365).optional().describe("Only requests waiting at least this many days at their current point."), cursor, limit },
    scope: "one",
    run: async (ctx, a) => {
      const { rows, nextCursor } = await page(ctx, a, { requestStatus: REQUEST_STATUS.awaiting_approval });
      const names = await people(ctx);
      const min = (a.minDays as number | undefined) ?? 0;
      const items = rows
        .map((r) => ({ r, p: pendingOf(r, ctx.now) }))
        .filter(({ p }) => (p.daysAtCurrentPoint ?? 0) >= min)
        .sort((x, y) => (y.p.daysAtCurrentPoint ?? -1) - (x.p.daysAtCurrentPoint ?? -1));
      const byAge: Record<string, number> = {};
      for (const { p } of items) byAge[ageBucket(p.daysAtCurrentPoint)] = (byAge[ageBucket(p.daysAtCurrentPoint)] ?? 0) + 1;
      return {
        ...head(one(ctx)),
        documentType: typeOf(a),
        returned: items.length,
        byDaysAtCurrentPoint: byAge,
        requests: items.map(({ r, p }) => {
          const { decision: _d, decisionDate: _dd, ...row } = summarise(r);
          return { ...row, ...p, lastActionBy: nameFor(names, p.lastActionBy) };
        }),
        nextCursor,
        note: more(nextCursor),
      };
    },
  },
  {
    name: "approvalmax_approved_not_synced",
    title: "Approved but not in the ledger",
    description:
      "One page of requests in ONE company approved on or after fromDate whose events show no sync to the ledger (or a failed or skipped one). Read from the request's own events (pushed to Xero, approved in Xero, sync failed), not a field the API has: confirm a surprising row with approvalmax_request_detail.",
    input: { companyId, documentType, fromDate: z.string().max(10).describe("Approved on or after, as YYYY-MM-DD (UTC): usually the period start."), cursor, limit },
    scope: "one",
    run: async (ctx, a) => {
      const from = startOfDay(s(a.fromDate), "fromDate");
      if (!from) throw new BadArgumentError("fromDate is required.");
      const { rows, nextCursor } = await page(ctx, a, { requestStatus: REQUEST_STATUS.approved, decidedAtOrAfter: from });
      const flagged = rows.map((r) => ({ r, state: syncStateOf(r) })).filter((x) => x.state !== "synced");
      return {
        ...head(one(ctx)),
        documentType: typeOf(a),
        approvedRead: rows.length,
        notSynced: flagged.length,
        requests: flagged.map(({ r, state }) => ({ ...summarise(r), syncState: state, externalUrl: r.externalUrl ?? null })),
        nextCursor,
        note: more(nextCursor),
      };
    },
  },
  {
    name: "approvalmax_approver_turnaround",
    title: "Approver turnaround",
    description:
      "Who is the bottleneck: for one page of requests in ONE company decided on or after fromDate, each approver's decisions and their median and longest wait (calendar hours from the request reaching their step to their decision), slowest first.",
    input: {
      companyId,
      documentType,
      fromDate: z.string().max(10).describe("Decided on or after, as YYYY-MM-DD (UTC)."),
      status: z.enum(["approved", "rejected"]).optional().describe('Which decided requests to read. Default "approved".'),
      cursor,
      limit,
    },
    scope: "one",
    run: async (ctx, a) => {
      const from = startOfDay(s(a.fromDate), "fromDate");
      if (!from) throw new BadArgumentError("fromDate is required.");
      const status = (s(a.status) as "approved" | "rejected" | undefined) ?? "approved";
      const { rows, nextCursor } = await page(ctx, a, { requestStatus: REQUEST_STATUS[status], decidedAtOrAfter: from });
      const names = await people(ctx);
      return {
        ...head(one(ctx)),
        documentType: typeOf(a),
        requestsRead: rows.length,
        approvers: turnaround(rows).map((t) => ({ approver: nameFor(names, t.userId), ...t })),
        nextCursor,
        note: [more(nextCursor), "Calendar hours, not working hours; one page of requests, so add pages for the whole period."].filter(Boolean).join(" "),
      };
    },
  },
  {
    name: "approvalmax_users",
    title: "ApprovalMax users",
    description: "The people in ONE company's ApprovalMax (id, name, email, whether offboarded): who the user ids in other answers are.",
    input: { companyId },
    scope: "one",
    run: async (ctx) => {
      const users = await ctx.client.get<AmUserProfile[]>(one(ctx).companyId, "/userProfiles");
      const list = Array.isArray(users) ? users : [];
      return {
        ...head(one(ctx)),
        count: list.length,
        users: list.map((u) => ({ userId: u.userId, name: [u.firstName, u.lastName].filter(Boolean).join(" ") || null, email: u.email ?? null, offboarded: Boolean(u.isOffboarded) })),
      };
    },
  },
];

/** Validate a tool's arguments exactly as the MCP server does. */
export function parseApprovalMaxArgs(spec: ApprovalMaxToolSpec, args: unknown) {
  return z.object(spec.input).strict().safeParse(args ?? {});
}
