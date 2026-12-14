/**
 * Pure reading of ApprovalMax requests: the shapes the API returns, and what
 * the month-end tools derive from them (age, the current step's wait, the
 * decision, the sync state, each approver's turnaround). No I/O, so every
 * rule here is unit tested.
 *
 * What the API gives, from its OpenAPI document (verified 20 Oct 2026): a
 * request carries `requestStatus`, `createdAt`, `modifiedAt`, `decisionDate`
 * and an `events` array of `{ eventType, eventDate, authorId, isSystem,
 * comment }`. There is NO list of workflow steps or of the approvers a step
 * is waiting on: who approved, rejected, submitted and synced, and when, is
 * read from the events. So "pending with whom" is not answerable from the
 * Public API; "pending since when, at which point, last touched by whom" is.
 */

export type AmStatus = string | { name?: string | null; value?: string | number | null } | null | undefined;

export type AmEvent = {
  eventType?: string | null;
  eventDate?: string | null;
  authorId?: string | null;
  isSystem?: boolean | null;
  comment?: string | null;
};

export type AmRequest = {
  companyId?: string;
  requestId: string;
  friendlyName?: string | null;
  origin?: { name?: string | null; value?: number | null } | string | null;
  currencyCode?: string | null;
  createdAt?: string | null;
  modifiedAt?: string | null;
  decisionDate?: string | null;
  requestStatus?: AmStatus;
  total?: number | null;
  events?: AmEvent[] | null;
  externalUrl?: string | null;
  contact?: string | null;
  vendorName?: string | null;
  documentNumber?: string | null;
  reference?: string | null;
  date?: string | null;
  dueDate?: string | null;
  amountDue?: number | null;
  paid?: boolean | null;
  billed?: boolean | null;
  lineItems?: unknown[] | null;
};

export type AmPage<T> = { payload?: T[] | null; continuationToken?: string | null };

export type AmUserProfile = { userId: string; firstName?: string | null; lastName?: string | null; email?: string | null; isOffboarded?: boolean | null };

/** System events carry the all-zero id as their author. */
export const SYSTEM_AUTHOR = "00000000-0000-0000-0000-000000000000";

/**
 * The status values the tools send as `requestStatus`. The OpenAPI document
 * types the parameter as an opaque `{ name, value }` and lists no values.
 * `approved` is confirmed from a live response by a third party; the others
 * follow its lower camel case and are UNVERIFIED until a host's verify step
 * probes them (the API answers 400 "unrecognized value" to a wrong one, so a
 * wrong guess fails loudly, never silently).
 */
export const REQUEST_STATUS = {
  awaiting_approval: "onApproval",
  approved: "approved",
  rejected: "rejected",
  cancelled: "cancelled",
  on_hold: "onHold",
  on_review: "onReview",
  draft: "draft",
} as const;

export type StatusChoice = keyof typeof REQUEST_STATUS;

/** The request types each tool can read, as the API's Xero-connected paths. */
export const DOCUMENT_TYPES = ["bills", "purchase-orders", "credit-notes", "batch-payments", "sales-invoices", "quotes"] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];
export const documentPath = (t: DocumentType) => `/xero/${t}`;

const SUBMIT = new Set(["requesterSubmitted"]);
/** An approver's own approval (one approver of a step, or the one that completed it). */
const APPROVER_APPROVED = new Set(["approverApproved", "approverApprovedStepApproved", "approverApprovedRequestApproved", "editorEditedStepApproved", "editorEditedRequestApproved"]);
const APPROVER_REJECTED = new Set(["approverRejected"]);
/** Events after which the request waits at a new point in its workflow. */
const STEP_START = new Set([
  "requesterSubmitted",
  "approverApprovedStepApproved",
  "editorEditedStepApproved",
  "stepSkipped",
  "participantsWereChangedStepChanged",
  "requesterUpdatedStepChanged",
  "requesterReopenedStepChanged",
  "approverRevokedStepChanged",
  "requesterReopened",
  "requesterReopenedWithReset",
  "requesterUpdatedWithReset",
  "takenOffHold",
]);
const APPROVED_FINAL = new Set(["approverApprovedRequestApproved", "editorEditedRequestApproved", "forcedApproval", "stepSkippedRequestApproved", "approvedInXero", "approvedExternally"]);
const REJECTED_FINAL = new Set(["approverRejected", "forcedReject", "stepSkippedRequestRejected", "rejectedExternally"]);
/** The document reached the ledger: pushed by ApprovalMax, or decided in the ledger itself. */
const SYNCED = new Set(["pushedToSource", "approvedInXero", "approvedExternally", "documentOpenedStatusSynced", "documentClosedStatusSynced"]);
const SYNC_FAILED = new Set(["documentStatusSyncFailed", "markingAsBilledSyncFailedInXero"]);
const SYNC_SKIPPED = new Set(["pushingSkipped"]);

/** The status as one lower-case word, whichever shape the API used. */
export function statusOf(s: AmStatus): string | null {
  if (s === null || s === undefined) return null;
  if (typeof s === "string") return s;
  const v = s.value ?? s.name;
  return v === null || v === undefined ? null : String(v);
}

const ms = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};
const days = (fromMs: number | null, nowMs: number) => (fromMs === null ? null : Math.max(0, Math.floor((nowMs - fromMs) / 86_400_000)));
const hours = (a: number, b: number) => Math.round(((b - a) / 3_600_000) * 10) / 10;

/** Events in time order (the API's own order is not documented). */
export function sortedEvents(r: Pick<AmRequest, "events">): AmEvent[] {
  return [...(r.events ?? [])].filter((e) => ms(e.eventDate) !== null).sort((a, b) => ms(a.eventDate)! - ms(b.eventDate)!);
}

const human = (e: AmEvent) => !e.isSystem && Boolean(e.authorId) && e.authorId !== SYSTEM_AUTHOR;

/** The final decision, from the last deciding event: who, when, and the comment left with it. */
export function decisionOf(r: AmRequest): { outcome: "approved" | "rejected"; at: string | null; byUserId: string | null; event: string; comment: string | null } | null {
  const ev = sortedEvents(r);
  for (let i = ev.length - 1; i >= 0; i--) {
    const e = ev[i];
    const t = e.eventType ?? "";
    if (APPROVED_FINAL.has(t) || REJECTED_FINAL.has(t)) {
      return {
        outcome: APPROVED_FINAL.has(t) ? "approved" : "rejected",
        at: e.eventDate ?? null,
        byUserId: human(e) ? e.authorId! : null,
        event: t,
        comment: e.comment ? e.comment.slice(0, 300) : null,
      };
    }
  }
  return null;
}

/**
 * Whether an approved request reached the ledger, read from its events:
 * "synced" (pushed, or decided in the ledger itself), "sync_failed" (the last
 * sync event is a failure), "push_skipped", or "no_sync_event". A heuristic
 * over documented event names, not a field the API has: confirm it against a
 * live company before relying on it at close.
 */
export function syncStateOf(r: AmRequest): "synced" | "sync_failed" | "push_skipped" | "no_sync_event" {
  let state: "synced" | "sync_failed" | "push_skipped" | "no_sync_event" = "no_sync_event";
  for (const e of sortedEvents(r)) {
    const t = e.eventType ?? "";
    if (SYNCED.has(t)) state = "synced";
    else if (SYNC_FAILED.has(t)) state = "sync_failed";
    else if (SYNC_SKIPPED.has(t) && state !== "synced") state = "push_skipped";
  }
  return state;
}

/** Where a pending request stands: submitted when, waiting at its current point since when, last touched by whom. */
export function pendingOf(r: AmRequest, nowMs: number) {
  const ev = sortedEvents(r);
  let submitted: number | null = null;
  let stepSince: number | null = null;
  let approvals = 0;
  let last: AmEvent | null = null;
  for (const e of ev) {
    const t = e.eventType ?? "";
    if (SUBMIT.has(t)) submitted = ms(e.eventDate);
    if (STEP_START.has(t)) stepSince = ms(e.eventDate);
    if (APPROVER_APPROVED.has(t)) approvals += 1;
    if (human(e)) last = e;
  }
  const since = submitted ?? ms(r.createdAt);
  const step = stepSince ?? since;
  return {
    submittedAt: since === null ? null : new Date(since).toISOString(),
    ageDays: days(since, nowMs),
    atCurrentPointSince: step === null ? null : new Date(step).toISOString(),
    daysAtCurrentPoint: days(step, nowMs),
    approvalsSoFar: approvals,
    lastActionBy: last?.authorId ?? null,
    lastAction: last?.eventType ?? null,
    lastActionAt: last?.eventDate ?? null,
  };
}

/** The bucket a waiting time falls in, for the month-end view. */
export function ageBucket(d: number | null): "0-2 days" | "3-5 days" | "6-10 days" | "over 10 days" | "unknown" {
  if (d === null) return "unknown";
  if (d <= 2) return "0-2 days";
  if (d <= 5) return "3-5 days";
  if (d <= 10) return "6-10 days";
  return "over 10 days";
}

/**
 * Each approver's turnaround over a set of decided requests: for every
 * approve or reject they made, the hours since the request arrived at that
 * point in its workflow (its submission, or the previous step's completion).
 * Calendar hours, not working hours. The slowest median is the bottleneck.
 */
export function turnaround(requests: AmRequest[]) {
  const by = new Map<string, number[]>();
  const rejections = new Map<string, number>();
  for (const r of requests) {
    let clock: number | null = null;
    for (const e of sortedEvents(r)) {
      const t = e.eventType ?? "";
      const at = ms(e.eventDate)!;
      const decided = APPROVER_APPROVED.has(t) || APPROVER_REJECTED.has(t);
      if (decided && human(e) && clock !== null) {
        const list = by.get(e.authorId!) ?? [];
        list.push(hours(clock, at));
        by.set(e.authorId!, list);
        if (APPROVER_REJECTED.has(t)) rejections.set(e.authorId!, (rejections.get(e.authorId!) ?? 0) + 1);
      }
      if (STEP_START.has(t)) clock = at;
    }
  }
  return [...by.entries()]
    .map(([userId, hs]) => {
      const sorted = [...hs].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 ? sorted[mid] : Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 10) / 10;
      return { userId, decisions: hs.length, rejections: rejections.get(userId) ?? 0, medianHours: median, maxHours: sorted[sorted.length - 1] };
    })
    .sort((a, b) => b.medianHours - a.medianHours);
}

/** The fields an accountant reads in a list, never the line items. */
export function summarise(r: AmRequest) {
  const decision = decisionOf(r);
  return {
    requestId: r.requestId,
    name: r.friendlyName ?? null,
    documentNumber: r.documentNumber ?? null,
    reference: r.reference ?? null,
    contact: r.contact ?? r.vendorName ?? null,
    status: statusOf(r.requestStatus),
    currency: r.currencyCode ?? null,
    total: r.total ?? null,
    amountDue: r.amountDue ?? null,
    date: r.date ?? null,
    dueDate: r.dueDate ?? null,
    createdAt: r.createdAt ?? null,
    decisionDate: r.decisionDate ?? null,
    decision: decision ? { outcome: decision.outcome, byUserId: decision.byUserId, at: decision.at, comment: decision.comment } : null,
  };
}

/** "First Last" for each user id, for naming people in an answer. */
export function namesOf(users: AmUserProfile[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const u of users) {
    const name = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
    m.set(u.userId.toLowerCase(), name || u.email || u.userId);
  }
  return m;
}

export const nameFor = (names: Map<string, string>, id: string | null | undefined) =>
  !id ? null : id === SYSTEM_AUTHOR ? "ApprovalMax (system)" : (names.get(id.toLowerCase()) ?? id);
