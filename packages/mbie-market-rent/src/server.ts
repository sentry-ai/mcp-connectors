// The MBIE Market Rent MCP server: one read-only tool over public statistics.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerMarketRentTool } from './tool.js';

/** The tool surface's own version, reported on initialize. Bump it when the tool, its arguments or its answer shape changes. */
export const MARKET_RENT_MCP_VERSION = '1.0.0';

export const MARKET_RENT_INSTRUCTIONS =
  'Read-only market rent statistics for New Zealand from MBIE Tenancy Services bond data: weekly median, quartiles and mean by suburb, district or region, dwelling type and bedrooms. ' +
  'The latest month served is two months back. Figures are a guide to market, not a valuation. Public statistics: no tenant, landlord or address is ever returned.';

/** An MCP server with the market_rent tool on it, ready to connect to a transport. */
export function createMarketRentServer(): McpServer {
  const server = new McpServer({ name: 'MBIE Market Rent', version: MARKET_RENT_MCP_VERSION }, { instructions: MARKET_RENT_INSTRUCTIONS });
  registerMarketRentTool(server);
  return server;
}
