# MCP connectors for business software, by Sentry AI

Open-source [Model Context Protocol](https://modelcontextprotocol.io) (MCP) servers that let Claude, and any other MCP client, read from the business systems we work with every day. Each one is a small, read-only server that runs on your own machine over stdio, uses your own API credentials, and was first built for real finance and property work in New Zealand before being released here.

## Connectors

| System | What it is | Tools | Status |
|---|---|---|---|
| [ApprovalMax](packages/approvalmax) | Approval workflows for bills and purchase orders, connected to Xero | 7 read-only tools for approval requests, what is waiting, what was approved but did not sync, and approver turnaround | Ported from production code. Xero-connected organisations only. Not yet published to npm |
| [MBIE Market Rent](packages/mbie-market-rent) | New Zealand government rent statistics from tenancy bonds (MBIE Tenancy Services) | 1 read-only tool for weekly median, quartile and mean rents by suburb, district or region | Ported from production code. Not yet published to npm |

`packages/shared` holds the few helpers the connectors share (a rate limiter, argument checks and the local token file). It is not a connector.

**Status: beta.** Every connector is ported from code that runs in production and is tested here against mocked responses. None has yet been verified against a live account from this repository.

## Install

You need Node.js 22 or later. The packages are not on npm yet, so build them from this repository:

```sh
git clone https://github.com/sentry-ai/mcp-connectors.git
cd mcp-connectors
npm install
npm run build
```

Each connector is then a script at `packages/<name>/dist/bin.js`. Use the full path to it in the examples below, and see the connector's own README for its environment variables and one-time set-up.

### Claude Desktop

Open Settings, then Developer, then Edit Config, and add the server to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mbie-market-rent": {
      "command": "node",
      "args": ["/full/path/to/mcp-connectors/packages/mbie-market-rent/dist/bin.js"],
      "env": {
        "MBIE_MARKET_RENT_KEY": "your-subscription-key"
      }
    }
  }
}
```

Restart Claude Desktop. The same shape works for the other connectors: change the name, the path and the `env` block.

### Claude Code

```sh
claude mcp add mbie-market-rent \
  -e MBIE_MARKET_RENT_KEY=your-subscription-key \
  -- node /full/path/to/mcp-connectors/packages/mbie-market-rent/dist/bin.js
```

Add `--scope user` to make it available in every project. `claude mcp list` shows whether it connected.

### Other MCP clients

Any client that can start a stdio MCP server works: the command is `node`, the one argument is the path to `dist/bin.js`, and the configuration is environment variables.

## Security

- **Read only.** Every tool is a read. The ApprovalMax client can only send `GET` requests: there is no code path that creates, changes, approves or deletes anything. Every tool is annotated `readOnlyHint: true`.
- **Your credentials stay on your machine.** API keys and client secrets are read from environment variables. OAuth tokens are kept in a file under your user config directory that only your user can read (mode `0600`). Nothing is sent anywhere except to the vendor's own API.
- **No telemetry.** The servers do not phone home. Each tool call writes one line to stderr with the tool name, whether it worked and how long it took, and never an argument, a figure or a token.
- **What your MCP client sees.** A tool's answer goes to the client you connected (for example Claude) and is handled under your agreement with that provider. Connect a system only when you are allowed to share what it holds.

Found a security problem? Please contact Sentry AI through [sentrysolutions.ai](https://sentrysolutions.ai) before opening a public issue.

## Unofficial

These connectors are independent, community software. They are not affiliated with, endorsed by or supported by ApprovalMax, Xero, the Ministry of Business, Innovation and Employment (MBIE) or Anthropic. Product and company names are the trademarks of their owners and are used only to say what each connector talks to. You are responsible for meeting each vendor's API terms when you use them.

## Development

```sh
npm run typecheck
npm test
```

Tests run against mocked HTTP: no test calls a vendor.

## Who maintains this

[Sentry AI](https://sentrysolutions.ai) (Sentry AI Solutions Limited, New Zealand) builds and maintains these connectors. We help businesses put Claude to work on their own systems. Released under the [MIT licence](LICENSE).
