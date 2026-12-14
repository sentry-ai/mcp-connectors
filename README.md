# MCP connectors for business software, by Sentry AI

Open-source [Model Context Protocol](https://modelcontextprotocol.io) (MCP) servers that let Claude, and any other MCP client, read from the business systems we work with every day. Each one is a small, read-only server that runs on your own machine over stdio, uses your own API credentials, and was first built for real finance and property work in New Zealand before being released. Each connector now lives in its own repository, with its own README, set-up steps and issues: this repository is the index.

## Connectors

Guides: [Claude connectors and MCP servers explained](https://sentrysolutions.ai/claude-connectors), [connect Claude to ApprovalMax](https://sentrysolutions.ai/claude-connectors/approvalmax), [NZ market rent data in Claude](https://sentrysolutions.ai/claude-connectors/nz-market-rent) and [connect Claude to Xero](https://sentrysolutions.ai/claude-connectors/xero).

| System | What it is | Tools | Repository |
|---|---|---|---|
| ApprovalMax | Approval workflows for bills and purchase orders, connected to Xero | 7 read-only tools for approval requests, what is waiting, what was approved but did not sync, and approver turnaround. Xero-connected organisations only | [sentry-ai/approvalmax-mcp-server](https://github.com/sentry-ai/approvalmax-mcp-server) |
| NZ Market Rent (MBIE) | New Zealand government rent statistics from tenancy bonds (MBIE Tenancy Services) | 1 read-only tool for weekly median, quartile and mean rents by suburb, district or region | [sentry-ai/nz-market-rent-mcp-server](https://github.com/sentry-ai/nz-market-rent-mcp-server) |

**Status: beta.** Every connector is ported from code that runs in production and is tested against mocked responses. None has yet been verified against a live account from its repository. None is published to npm yet: each repository's README has the steps to build it from source and add it to Claude Desktop, Claude Code or another MCP client.

## Security

- **Read only.** Every tool is a read and is annotated `readOnlyHint: true`. No connector creates, changes, approves or deletes anything.
- **Your credentials stay on your machine.** API keys and client secrets are read from environment variables. OAuth tokens are kept in a file under your user config directory that only your user can read (mode `0600`). Nothing is sent anywhere except to the vendor's own API.
- **No telemetry.** The servers do not phone home. Each tool call writes one line to stderr, and never a figure or a token.
- **What your MCP client sees.** A tool's answer goes to the client you connected (for example Claude) and is handled under your agreement with that provider. Connect a system only when you are allowed to share what it holds.

Found a security problem? Please contact Sentry AI through [sentrysolutions.ai](https://sentrysolutions.ai) before opening a public issue.

## Unofficial

These connectors are independent, community software. They are not affiliated with, endorsed by or supported by ApprovalMax, Xero, the Ministry of Business, Innovation and Employment (MBIE) or Anthropic. Product and company names are the trademarks of their owners and are used only to say what each connector talks to. You are responsible for meeting each vendor's API terms when you use them.

## Who maintains this

[Sentry AI](https://sentrysolutions.ai) (Sentry AI Solutions Limited, New Zealand) builds and maintains these connectors. We help businesses put Claude to work on their own systems. Released under the MIT licence.
