/**
 * The ApprovalMax MCP: read-only approval tools. A host implements
 * `ApprovalMaxHost` (host.ts); `createStandaloneApprovalMaxHost` is the one
 * this package ships, and `createApprovalMaxServer(host)` builds the MCP
 * server over it.
 */
export * from "./auth.js";
export * from "./client.js";
export * from "./config.js";
export * from "./errors.js";
export * from "./host.js";
export * from "./requests.js";
export * from "./server.js";
export * from "./standalone-host.js";
export * from "./tokens.js";
export * from "./tools.js";
