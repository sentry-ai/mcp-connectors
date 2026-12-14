/**
 * The ApprovalMax MCP server, read only: every tool in tools.ts over a host's
 * storage, gate and audit. `createApprovalMaxServer(host)` builds the server;
 * the caller connects it to a transport (bin.ts uses stdio).
 *
 * Per call: the host's gate (`authorise`, failing closed), the
 * enabled-company check, the tool, and exactly one audit row (tool and
 * company id, never another argument). An unexpected error answers a plain
 * sentence and keeps its detail out of the reply.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { READ_ONLY_ANNOTATIONS } from "@sentry-ai/mcp-shared";
import { createApprovalMaxClient, type ApprovalMaxClientOptions } from "./client.js";
import { approvalMaxErrorCode } from "./errors.js";
import type { ApprovalMaxCompany, ApprovalMaxHost } from "./host.js";
import { APPROVALMAX_TOOLS, enabledCompany, type ApprovalMaxToolSpec } from "./tools.js";

/** The tool surface's own version, reported on initialize. Bump it when a tool, its arguments or its answer shape changes. */
export const APPROVALMAX_MCP_VERSION = "1.0.0";

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

/** The default instructions on initialize. */
export const APPROVALMAX_INSTRUCTIONS =
  "Read-only access to ApprovalMax, where bills and purchase orders wait for approval before they post to the ledger. Call approvalmax_list_companies first: every other tool needs a company id and there is no default. Lists are one page per call: follow nextCursor for more. Nothing here can approve, reject, submit or change a request.";

/** The line under every answer: whose read it was, and that it cannot act. */
export const approvalMaxFooter = (name: string) => `Read from ApprovalMax for ${name}. Read only: nothing here approves, rejects or changes a request.`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Run one tool for a host: gate, company, body, one audit row. Exported so a host (or a test) can call a tool without the transport. */
export async function runApprovalMaxTool(host: ApprovalMaxHost, spec: ApprovalMaxToolSpec, args: Record<string, unknown>, clientOptions: ApprovalMaxClientOptions = {}): Promise<Result> {
  const started = Date.now();
  let companyId: string | null = null;
  let code: string | null = null;
  let result: Result;
  try {
    const refusal = host.authorise ? await host.authorise() : null;
    if (refusal) {
      code = "forbidden";
      result = fail(refusal);
    } else {
      const companies: ApprovalMaxCompany[] = await host.enabledCompanies();
      let company: ApprovalMaxCompany | null = null;
      if (spec.scope === "one") {
        const named = typeof args.companyId === "string" ? args.companyId.trim() : "";
        // A well-formed id is audited even when it is refused; junk never is.
        companyId = UUID.test(named) ? named : null;
        company = enabledCompany(companies, named);
        companyId = company.companyId;
      }
      const client = createApprovalMaxClient((id, o) => host.accessToken(id, o), { fetch: host.fetch, ...clientOptions });
      const data = await spec.run({ client, companies, company, now: Date.now() }, args);
      result = { content: [{ type: "text", text: JSON.stringify(data, null, 2) }, { type: "text", text: approvalMaxFooter(host.person.name) }] };
    }
  } catch (err) {
    code = approvalMaxErrorCode(err);
    if (code === "internal") console.error(`[approvalmax] ${spec.name} failed: ${(err as Error)?.message?.slice(0, 200)}`);
    result = fail(code === "internal" ? "Something went wrong reading ApprovalMax. Try again; if it persists, tell an administrator." : (err as Error).message);
  }
  try {
    await host.audit({ tool: spec.name, companyId, ok: code === null, errorCode: code, ms: Date.now() - started });
  } catch (err) {
    console.error(`[approvalmax] audit row not written for ${spec.name}: ${(err as Error)?.message?.slice(0, 120)}`);
  }
  return result;
}

const fail = (message: string): Result => ({ content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true });

/** Put every ApprovalMax tool on `server`. */
export function registerApprovalMaxTools(server: McpServer, host: ApprovalMaxHost, clientOptions?: ApprovalMaxClientOptions): void {
  for (const spec of APPROVALMAX_TOOLS) {
    server.registerTool(
      spec.name,
      { title: spec.title, description: spec.description, inputSchema: spec.input, annotations: { title: spec.title, ...READ_ONLY_ANNOTATIONS } },
      async (args: Record<string, unknown>) => runApprovalMaxTool(host, spec, args ?? {}, clientOptions),
    );
  }
}

/** An MCP server with every ApprovalMax tool on it, ready to connect to a transport. */
export function createApprovalMaxServer(host: ApprovalMaxHost, clientOptions?: ApprovalMaxClientOptions): McpServer {
  const server = new McpServer({ name: host.serverName ?? "ApprovalMax", version: APPROVALMAX_MCP_VERSION }, { instructions: host.instructions ?? APPROVALMAX_INSTRUCTIONS });
  registerApprovalMaxTools(server, host, clientOptions);
  return server;
}
