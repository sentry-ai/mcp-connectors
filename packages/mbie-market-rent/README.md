# MBIE Market Rent MCP server: connect Claude to MBIE Market Rent

> **Status: beta.** Ported from code that runs in production, and tested here against mocked responses. Not yet verified against a live account from this repository. Please open an issue if something does not match the vendor's API.

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server that lets Claude, or any MCP client, look up New Zealand market rents from the Market Rent API published by MBIE Tenancy Services. The figures come from the bonds lodged with Tenancy Services: weekly median, lower and upper quartile and mean rent, by suburb, district or region, dwelling type and number of bedrooms.

## What you can ask

- "What is the market rent for a three-bedroom house in Titirangi South?"
- "Is $650 a week above the upper quartile for two-bedroom flats in Riccarton?"
- "Compare median rents for one-bedroom apartments in Wellington City and Auckland over the last 12 months."
- "How many new bonds is that median based on? Is the sample big enough to rely on?"
- "What was the median rent for houses in the Waikato region a year ago compared with now?"
- "Give me the lower quartile, median and upper quartile for four-bedroom houses in Tauranga for a rent review."

## Tools

| Tool | What it returns |
|---|---|
| `market_rent` | Weekly rent statistics from new bonds lodged over a period (6 months by default, up to 24), for one suburb, district or region: median, lower quartile, upper quartile and mean in dollars, the number of bonds lodged and active, by dwelling type and bedrooms. Rows with a thin sample are flagged. A name that matches several areas returns the candidates, or pools them into one figure on request. |

Arguments: `area` (a name or a Stats NZ area code), `level` (`suburb`, `district` or `region`), `dwellingType` (`House`, `Flat`, `Apartment`, `Room`, `Boarding House`), `bedrooms` (`1`, `2`, `3`, `4`, `5+`), `pool`, `months` and `periodEnding` (`YYYY-MM`).

## Set-up

1. **Get a subscription key from MBIE.** The Market Rent API is offered through MBIE's API portal on business.govt.nz (at the time of writing, the product page is <https://portal.api.business.govt.nz/api/market-rent>). Sign in, subscribe to the Market Rent API and copy your subscription key. MBIE may ask for more information before approving a subscription: see the portal's own documentation.
2. **Build the server** (from the repository root): `npm install && npm run build`.
3. **Add the server to your MCP client.** For Claude Desktop, in `claude_desktop_config.json`:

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

   For Claude Code:

   ```sh
   claude mcp add mbie-market-rent \
     -e MBIE_MARKET_RENT_KEY=your-subscription-key \
     -- node /full/path/to/mcp-connectors/packages/mbie-market-rent/dist/bin.js
   ```

## Configuration

| Variable | Required | What it does |
|---|---|---|
| `MBIE_MARKET_RENT_KEY` | Yes | Your subscription key. It is sent in the `Ocp-Apim-Subscription-Key` header to the API and nowhere else. |
| `MBIE_MARKET_RENT_BASE` | No | The API base address. Default `https://api.business.govt.nz/gateway/tenancy-services/market-rent/v2`. |

## Limits and what it does not do

- **One area at a time.** Every query names a suburb, district or region. Whole-country queries are slow or fail at MBIE's end, so the tool never sends one.
- **Two months behind.** The latest month the API serves is two months before the current one. A later `periodEnding` is replaced with the latest available and the answer says so.
- **Thin samples.** MBIE withholds figures for small samples. Rows with fewer than 5 new bonds, or with a withheld median, are marked `thinSample`: widen the area, pool, add months or drop the bedroom filter before relying on them.
- **Area names follow Stats NZ.** Suburbs are Stats NZ statistical areas, so one everyday suburb name can match several areas ("Riccarton East", "Riccarton West" and so on). The tool lists the candidates, or combines them with `pool: true`. The area list is bundled with the package and does not update itself.
- **Bonds, not listings.** The figures reflect tenancies where a bond was lodged. They are a guide to the market, not a valuation and not asking rents.
- **Timing and retries.** A query times out after 15 seconds. A `429` or a server error is retried once. Answers are held in memory for six hours, so repeating a question does not call MBIE again.
- **Read only.** The API is statistics only. There is nothing to write.

## Privacy

- The API returns aggregate statistics. No tenant, landlord, address or individual bond is ever returned.
- The server stores nothing on disk. Each query writes one line to stderr with the area codes, the HTTP status and the duration. It never logs the key.
- Answers go to the MCP client you connected.

## Unofficial

This is independent software by [Sentry AI](https://sentrysolutions.ai). It is not affiliated with, endorsed by or supported by the Ministry of Business, Innovation and Employment (MBIE) or Tenancy Services. The data belongs to its publishers, and use of the Market Rent API is subject to MBIE's own terms. Area names and codes are sourced from Stats NZ geographic classifications. MBIE publishes these figures as an indication only: they should not be used to determine the market rent of a particular property. Released under the MIT licence.
