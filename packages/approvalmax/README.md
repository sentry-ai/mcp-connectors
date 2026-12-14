# ApprovalMax MCP server: connect Claude to ApprovalMax

> **Status: beta.** Ported from code that runs in production, and tested here against mocked responses. Not yet verified against a live account from this repository. Please open an issue if something does not match the vendor's API.

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server that lets Claude, or any MCP client, read approval requests from [ApprovalMax](https://approvalmax.com), where bills and purchase orders wait for sign-off before they post to Xero. It shows what is waiting, who decided what and when, what was approved but never reached the ledger, and which approvers are the bottleneck. It cannot approve, reject or change anything.

## What you can ask

- "Which bills are still awaiting approval, and which have waited longest?"
- "What was rejected this month, by whom, and what did they say?"
- "Which bills approved since 1 October have not synced to Xero?"
- "Who is the slowest approver on purchase orders this quarter?"
- "Show me the full approval history for this bill."
- "List the purchase orders approved last week with their amounts."

## Tools

Seven tools, all read only.

| Tool | What it returns |
|---|---|
| `approvalmax_list_companies` | The ApprovalMax organisations this connection can read, with the id every other tool takes. Call it first. |
| `approvalmax_requests` | One page of approval requests for one organisation (bills by default), filtered by status and dates: status, amounts, dates and the final decision (who, when, the comment). |
| `approvalmax_request_detail` | One request in full: its approval history (every submission, approval, rejection, step change and sync to the ledger, with who and when), the final decision, the sync state and up to 50 line items. |
| `approvalmax_awaiting_approval` | One page of requests still awaiting approval, longest wait first: when each was submitted, how long it has waited at its current step, approvals so far, who last acted, and counts by age band. |
| `approvalmax_approved_not_synced` | One page of requests approved on or after a date whose history shows no sync to the ledger, or a failed or skipped one. |
| `approvalmax_approver_turnaround` | For one page of decided requests: each approver's number of decisions and rejections, and their median and longest time to decide, slowest first. |
| `approvalmax_users` | The people in one organisation's ApprovalMax: id, name, email and whether they are offboarded. |

Document types: `bills` (default), `purchase-orders`, `credit-notes`, `batch-payments`, `sales-invoices` and `quotes`.

## Set-up

1. **Get API credentials from ApprovalMax.** Register an app in the ApprovalMax developer portal at <https://developer.approvalmax.com> to get a client id and client secret, and register a redirect URI on it. Access to the Public API and the portal may need to be enabled for your ApprovalMax account: see the vendor's developer documentation.
2. **Build the server** (from the repository root): `npm install && npm run build`.
3. **Give consent once.** With `APPROVALMAX_CLIENT_ID`, `APPROVALMAX_CLIENT_SECRET` and `APPROVALMAX_REDIRECT_URI` set in your shell:

   ```sh
   node packages/approvalmax/dist/bin.js auth
   ```

   It prints an address. Open it, sign in to ApprovalMax and choose the organisations to share. ApprovalMax then sends your browser to the redirect URI with a code in the address. Nothing has to be running at that address: copy the whole address from the address bar and, within five minutes, run:

   ```sh
   node packages/approvalmax/dist/bin.js auth "<the address you were sent to>"
   ```

   The token set is saved to a file only your user can read, and the organisations the connection reaches are listed with their ids.
4. **Add the server to your MCP client.** For Claude Desktop, in `claude_desktop_config.json`:

   ```json
   {
     "mcpServers": {
       "approvalmax": {
         "command": "node",
         "args": ["/full/path/to/mcp-connectors/packages/approvalmax/dist/bin.js"],
         "env": {
           "APPROVALMAX_CLIENT_ID": "your-client-id",
           "APPROVALMAX_CLIENT_SECRET": "your-client-secret"
         }
       }
     }
   }
   ```

   For Claude Code:

   ```sh
   claude mcp add approvalmax \
     -e APPROVALMAX_CLIENT_ID=your-client-id \
     -e APPROVALMAX_CLIENT_SECRET=your-client-secret \
     -- node /full/path/to/mcp-connectors/packages/approvalmax/dist/bin.js
   ```

The scopes requested at consent are `openid`, `offline_access` and ApprovalMax's Public API read scope. The write scope is never requested, and the code refuses to build a consent address that includes it.

## Configuration

| Variable | Required | What it does |
|---|---|---|
| `APPROVALMAX_CLIENT_ID` | Yes | Your ApprovalMax app's client id. |
| `APPROVALMAX_CLIENT_SECRET` | Yes | Your ApprovalMax app's client secret. |
| `APPROVALMAX_REDIRECT_URI` | For `auth` only | A redirect URI registered on your app. It must match exactly. |
| `APPROVALMAX_COMPANY_IDS` | No | A comma-separated list of organisation ids (UUIDs) to serve. Unset serves every organisation the consent reaches. |
| `APPROVALMAX_REFRESH_TOKEN` | No | A refresh token you already hold, used instead of running `auth`. ApprovalMax refresh tokens rotate on every use, so this value is only good for the first refresh: after that the token file holds the live one. Prefer `auth`. |
| `APPROVALMAX_USER_NAME` | No | The name in the line under each answer ("Read from ApprovalMax for ..."). Default `the local user`. |
| `APPROVALMAX_TOKEN_FILE` | No | Where the token set is kept. Default `~/.config/sentry-ai-mcp/approvalmax-tokens.json` (`$XDG_CONFIG_HOME` is honoured; `%APPDATA%\sentry-ai-mcp\` on Windows). Written with mode `0600`. |

## Limits and what it does not do

- **Read only.** The client sends `GET` requests and nothing else. It cannot approve, reject, submit, edit or create a request, mark a purchase order as billed or add an attachment.
- **Xero-connected organisations only.** The tools read ApprovalMax's Xero request types. QuickBooks Online and NetSuite organisations use different API paths and are not served in this version.
- **One page per call.** A list returns at most 100 requests (50 by default) and a `nextCursor` for the next page. Turnaround and age counts describe the page that was read, not the whole history.
- **No pending approver names.** The API does not say which approvers a step is waiting on. The tools show how long a request has waited and who last acted. Open the request in ApprovalMax for the rest.
- **Sync state is inferred.** "Approved but not synced" is read from each request's event history, not from a field the API provides. Confirm a surprising row with `approvalmax_request_detail`.
- **Rate limits.** ApprovalMax documents 100 read requests a minute per app and organisation. This server holds itself to 60 a minute and 4 at once, counted per running process. A `429` gets one retry after the wait ApprovalMax asks for, then a plain error.
- **Tokens expire if unused.** The refresh token lasts 30 days from its last use. If the server is not used for 30 days, run `auth` again.
- **One process at a time is safest.** Because the refresh token rotates, two copies of the server sharing one token file can occasionally race. The server re-reads the file before refreshing to make that rare.

## Privacy

- Answers include business records (suppliers, amounts, line items, comments) and the names and email addresses of ApprovalMax users. They go to the MCP client you connected. If that is Claude, they are processed under your agreement with Anthropic.
- The server keeps no approval data. It stores only the OAuth token set, in the token file. To disconnect, delete that file and remove the connection in ApprovalMax (the Connections List in your ApprovalMax user profile).
- Each tool call writes one line to stderr: tool, organisation id, success or error code, and duration. No other argument and no figure.

## Unofficial

This is independent software by [Sentry AI](https://sentrysolutions.ai). It is not affiliated with, endorsed by or supported by ApprovalMax or Xero. "ApprovalMax" and "Xero" are trademarks of their owners. Use of the ApprovalMax API is subject to ApprovalMax's own terms. Released under the MIT licence.
