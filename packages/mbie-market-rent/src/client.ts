// MBIE Tenancy Services Market Rent API (v2): rents from the bonds lodged
// with Tenancy Services, per area, dwelling type and bedroom count: the
// market evidence for a rent review or an appraisal.
//
// https://api.business.govt.nz/gateway/tenancy-services/market-rent/v2
// Key in Ocp-Apim-Subscription-Key (MBIE_MARKET_RENT_KEY). Checked live 7 Dec 2026:
//   - the API takes numeric area codes only, so names resolve through
//     areas.json (Stats NZ 2018 codes, which are MBIE's 2019 definitions);
//   - one area answers in about 2 s; a whole-country query takes 16 s or
//     fails with 500, so this layer never asks without an area code;
//   - the latest month it serves is two months back;
//   - small samples come back with null figures (privacy suppression).
// Public statistics, no personal data; answers are held in memory for six
// hours per process, never written anywhere.

import AREAS from './areas.json' with { type: 'json' };

export const MARKET_RENT_BASE = 'https://api.business.govt.nz/gateway/tenancy-services/market-rent/v2';

type Env = Record<string, string | undefined>;
const read = (env: Env, name: string) => env[name]?.trim() || undefined;

/** The API base and the subscription key, from the environment. The key is sent only to the base. */
export function marketRentConfig(env: Env = process.env) {
  return { base: read(env, 'MBIE_MARKET_RENT_BASE') ?? MARKET_RENT_BASE, key: read(env, 'MBIE_MARKET_RENT_KEY') };
}

export type AreaLevel = 'suburb' | 'district' | 'region';
export const DEFINITION: Record<AreaLevel, string> = { suburb: 'SAU2019', district: 'TA2019', region: 'REGC2019' };
export const DWELLING_TYPES = ['House', 'Flat', 'Apartment', 'Room', 'Boarding House'] as const;
export const BEDROOMS = ['1', '2', '3', '4', '5+'] as const;

export class MarketRentError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'MarketRentError';
  }
}

// ── Areas ──────────────────────────────────────────────────────────────────

const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

export interface Area {
  code: string;
  name: string;
}

/**
 * A name or code to the area(s) it could mean. A code or an exact name gives
 * one; otherwise every area whose name contains the words, so Claude can pick.
 */
export function resolveArea(level: AreaLevel, query: string): { match: Area | null; candidates: Area[] } {
  const list = (AREAS as Record<AreaLevel, [string, string][]>)[level].map(([code, name]) => ({ code, name }));
  const q = fold(query);
  if (!q) return { match: null, candidates: [] };
  const raw = query.trim();
  if (/^\d+$/.test(raw)) {
    const byCode = list.find((a) => a.code === raw.padStart(a.code.length, '0'));
    return byCode ? { match: byCode, candidates: [] } : { match: null, candidates: [] };
  }
  const exact = list.filter((a) => fold(a.name) === q || fold(a.name) === `${q} region` || fold(a.name) === `${q} district` || fold(a.name) === `${q} city`);
  if (exact.length === 1) return { match: exact[0], candidates: [] };
  const words = q.split(' ');
  const partial = exact.length ? exact : list.filter((a) => words.every((w) => fold(a.name).split(' ').some((n) => n.startsWith(w))));
  return partial.length === 1 ? { match: partial[0], candidates: [] } : { match: null, candidates: partial.slice(0, 25) };
}

// ── Periods ────────────────────────────────────────────────────────────────

/** The latest month MBIE serves: two before the current NZ month. */
export function latestPeriod(todayNz: string): string {
  const [y, m] = todayNz.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// ── Statistics ─────────────────────────────────────────────────────────────

interface RawRow {
  area: string;
  dwell: string;
  nBedrms: string;
  nLodged: number | null;
  nClosed: number | null;
  nCurr: number | null;
  mean: number | null;
  lq: number | null;
  med: number | null;
  uq: number | null;
}

export interface RentRow {
  area: string;
  dwellingType: string;
  bedrooms: string;
  /** Weekly rent, dollars. */
  median: number | null;
  lowerQuartile: number | null;
  upperQuartile: number | null;
  mean: number | null;
  /** New bonds lodged in the period: the sample the figures come from. */
  bondsLodged: number | null;
  activeBonds: number | null;
  thinSample: boolean;
}

/** Fewer new bonds than this and the median is a guide, not evidence. */
export const THIN = 5;

export function normaliseRow(r: RawRow): RentRow {
  const all = (v: string) => (v === 'ALL' ? 'all' : v);
  return {
    area: r.area === 'ALL' ? 'all' : r.area,
    dwellingType: all(r.dwell),
    bedrooms: all(r.nBedrms),
    median: r.med,
    lowerQuartile: r.lq,
    upperQuartile: r.uq,
    mean: r.mean,
    bondsLodged: r.nLodged,
    activeBonds: r.nCurr,
    thinSample: r.med === null || (r.nLodged ?? 0) < THIN,
  };
}

export interface RentQuery {
  level: AreaLevel;
  /** One area, or several MBIE pools into its `all` row. */
  codes: string[];
  periodEnding: string;
  months: number;
  dwellingType?: string;
  bedrooms?: string;
}

const TTL_MS = 6 * 60 * 60_000;
/** One area answers in 2 to 7 s; past this the caller is better served by a plain refusal than a longer wait. */
const TIMEOUT_MS = 15_000;
const cache = new Map<string, { at: number; value: { periodCovered: string | null; rows: RentRow[] } }>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function marketRentConfigured(): boolean {
  return !!marketRentConfig().key;
}

export async function marketRentStats(q: RentQuery): Promise<{ periodCovered: string | null; rows: RentRow[] }> {
  const cfg = marketRentConfig();
  if (!cfg.key) throw new MarketRentError(0, 'The MBIE Market Rent key is not configured (MBIE_MARKET_RENT_KEY).');
  const url = new URL(cfg.base.replace(/\/$/, '') + '/statistics');
  url.search = new URLSearchParams({
    'period-ending': q.periodEnding,
    'num-months': String(q.months),
    'area-definition': DEFINITION[q.level],
    'area-codes': q.codes.join(','),
    'include-aggregates': 'true',
    ...(q.dwellingType ? { 'dwelling-type': q.dwellingType } : {}),
    ...(q.bedrooms ? { 'num-bedrooms': q.bedrooms } : {}),
  }).toString();
  const key = url.toString();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;

  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(url, { headers: { 'Ocp-Apim-Subscription-Key': cfg.key, accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      // A slow MBIE is not retried: a second wait would only double it.
      if ((e as Error).name === 'TimeoutError') throw new MarketRentError(504, `MBIE’s Market Rent API did not answer within ${TIMEOUT_MS / 1000} s; try again, or a smaller area.`);
      throw e;
    }
    const text = await res.text();
    // stderr, never stdout: stdout carries the MCP protocol. The line holds no key and no rent figure.
    console.error('[market-rent] ' + JSON.stringify({ definition: DEFINITION[q.level], codes: q.codes.join(','), status: res.status, ms: Date.now() - started, attempt }));
    if (res.ok) {
      const body = JSON.parse(text) as { items?: RawRow[]; periodCovered?: string };
      const value = { periodCovered: body.periodCovered ?? null, rows: (body.items ?? []).map(normaliseRow) };
      cache.set(key, { at: Date.now(), value });
      return value;
    }
    // MBIE's backend times out under load and answers 500; one retry usually lands.
    if ((res.status === 429 || res.status >= 500) && attempt < 1) {
      await sleep(1500);
      continue;
    }
    throw new MarketRentError(res.status, explain(res.status, text));
  }
}

function explain(status: number, text: string): string {
  if (status === 401 || status === 403) return 'MBIE did not accept the Market Rent key (MBIE_MARKET_RENT_KEY).';
  if (status === 429) return 'MBIE is rate limiting the Market Rent API; try again shortly.';
  // MBIE's error bodies are not always valid JSON (a missing comma), so pull the messages out as text.
  const msgs = [...text.matchAll(/"message"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
  if (msgs.length && status < 500) return `MBIE refused the query: ${msgs.join(' ')}`;
  return status >= 500 ? 'MBIE’s Market Rent API timed out or failed (500); try again shortly.' : `MBIE’s Market Rent API answered ${status}.`;
}

/** Drop every cached answer (tests). */
export function clearMarketRentCache(): void {
  cache.clear();
}
