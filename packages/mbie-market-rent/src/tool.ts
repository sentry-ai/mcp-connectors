// The market_rent tool: MBIE bond data for one suburb, district or region, as
// the market evidence a rent review or an appraisal checks against. Read only;
// public statistics, no personal data.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BEDROOMS, DWELLING_TYPES, THIN, latestPeriod, marketRentConfigured, marketRentStats, resolveArea, type AreaLevel } from './client.js';
import { refusal, run } from './result.js';

export const MARKET_RENT_TOOL_NAME = 'market_rent';
export const MARKET_RENT_TOOL_TITLE = 'Market rent (MBIE bond data)';
export const MARKET_RENT_TOOL_DESCRIPTION =
  'Market rent from MBIE Tenancy Services bond data: weekly median, quartiles and mean of the rents in new bonds lodged over the period, for one suburb (default), district or region, by dwelling type and bedrooms. ' +
  'Use it as the market evidence for a rent review or an appraisal. Stats NZ splits many suburbs into several areas (Riccarton East, West, South…): a name matching more than one returns the candidates, or pass `pool: true` to combine them into one figure (the rows with area "pooled"). ' +
  'Rows marked thinSample have fewer than 5 new bonds or a suppressed median: pool, widen to the district, or drop the bedroom filter before relying on them. Rows with dwellingType or bedrooms "all" are MBIE’s totals across that column.';

const NZ_TZ = 'Pacific/Auckland';
const ymdFmt = new Intl.DateTimeFormat('en-CA', { timeZone: NZ_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Today's date in New Zealand. */
export function todayNz(now: Date = new Date()): string {
  return ymdFmt.format(now);
}

const LEVELS = ['suburb', 'district', 'region'] as const;

export function registerMarketRentTool(server: McpServer) {
  server.registerTool(
    MARKET_RENT_TOOL_NAME,
    {
      title: MARKET_RENT_TOOL_TITLE,
      description: MARKET_RENT_TOOL_DESCRIPTION,
      inputSchema: {
        area: z.string().min(1).describe('Suburb, district or region name, or its Stats NZ area code'),
        level: z.enum(LEVELS).optional().default('suburb').describe('suburb (Stats NZ SA2), district (territorial authority) or region'),
        dwellingType: z.enum(DWELLING_TYPES).optional(),
        bedrooms: z.enum(BEDROOMS).optional(),
        pool: z.boolean().optional().default(false).describe('When the name matches several areas, combine them all'),
        months: z.number().int().min(1).max(24).optional().default(6).describe('How many months of bonds to pool; more months, bigger sample'),
        periodEnding: z
          .string()
          .regex(/^\d{4}-\d{2}$/)
          .optional()
          .describe('Last month of the period, YYYY-MM. Default and latest: two months before this one'),
      },
      annotations: { title: MARKET_RENT_TOOL_TITLE, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      if (!marketRentConfigured()) return refusal('Market rent needs MBIE_MARKET_RENT_KEY, which is not set in this server’s environment.');
      const level = a.level as AreaLevel;
      const { match, candidates } = resolveArea(level, a.area);
      const areas = match ? [match] : a.pool ? candidates : [];
      if (!areas.length) {
        return run(async () => ({
          found: false,
          area: a.area,
          level,
          candidates,
          next: candidates.length
            ? 'Call again with one of these names or codes, or with `pool: true` to combine them.'
            : level === 'suburb'
              ? 'No suburb by that name. Try a nearby suburb, or level "district".'
              : `No ${level} by that name.`,
        }));
      }
      const latest = latestPeriod(todayNz());
      const periodEnding = a.periodEnding && a.periodEnding < latest ? a.periodEnding : latest;
      return run(async () => {
        const r = await marketRentStats({ level, codes: areas.map((x) => x.code), periodEnding, months: a.months, dwellingType: a.dwellingType, bedrooms: a.bedrooms });
        // MBIE's `all` area row is the total across the codes asked for: the pooled figure, only meaningful for several.
        // Pooled first, then the asked-for combination, then MBIE's column totals.
        const rows = r.rows
          .filter((x) => x.area !== 'all' || areas.length > 1)
          .map((x) => (x.area === 'all' ? { ...x, area: 'pooled' } : x))
          .sort(
            (x, y) =>
              Number(x.area !== 'pooled') - Number(y.area !== 'pooled') ||
              x.area.localeCompare(y.area) ||
              Number(x.dwellingType === 'all') - Number(y.dwellingType === 'all') ||
              x.dwellingType.localeCompare(y.dwellingType) ||
              x.bedrooms.localeCompare(y.bedrooms),
          );
        return {
          found: true,
          ...(areas.length === 1 ? { area: areas[0] } : { pooled: areas }),
          level,
          periodCovered: r.periodCovered,
          months: a.months,
          ...(a.periodEnding && a.periodEnding !== periodEnding ? { note: `MBIE’s latest month is ${latest}; used that.` } : {}),
          rows,
          source: 'MBIE Tenancy Services bond data (weekly rent, dollars). A guide to market, not a valuation: compare with current listings before setting a rent.',
          ...(rows.length === 0 ? { next: 'No bonds matched. Drop the filters or widen to level "district".' } : {}),
          ...(rows.some((x) => x.thinSample) ? { thin: `Rows with thinSample have under ${THIN} new bonds or a suppressed median.` } : {}),
        };
      });
    },
  );
}
