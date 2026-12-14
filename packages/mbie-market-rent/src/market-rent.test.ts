// market_rent as Claude calls it, with MBIE's HTTP mocked. Figures are
// invented, in the shape MBIE's v2 statistics endpoint returned on 7 Dec 2026.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll as after, beforeEach, test } from 'vitest';
import { clearMarketRentCache, latestPeriod, marketRentConfig, MARKET_RENT_BASE, normaliseRow, resolveArea } from './client.js';
import { createMarketRentServer } from './server.js';
import { todayNz } from './tool.js';

const env = process.env as Record<string, string | undefined>;
const saved = { ...env };
const realFetch = globalThis.fetch;
let calls: URL[] = [];
let status = 200;

const row = (area: string, dwell: string, nBedrms: string, med: number | null, nLodged: number) => ({
  area, dwell, nBedrms, nLodged, nClosed: 1, nCurr: 40, mean: med, lq: med && med - 50, med, uq: med && med + 50, sd: 40, brr: 4, lmean: 6, lsd: 0.2, slq: 1, suq: 1,
});

beforeEach(() => {
  clearMarketRentCache();
  calls = [];
  status = 200;
  env.MBIE_MARKET_RENT_KEY = 'test-key';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url);
    assert.equal((init?.headers as Record<string, string>)['Ocp-Apim-Subscription-Key'], 'test-key');
    if (status !== 200) return new Response('{"errorMessage":"x"}', { status });
    return Response.json({
      items: [
        row('ALL', 'ALL', 'ALL', 640, 60),
        row('Riccarton', 'ALL', 'ALL', 640, 60),
        row('Riccarton', 'House', '3', 650, 20),
        row('Riccarton', 'House', '5+', null, 2),
      ],
      periodCovered: '2026-5-1/2026-10-31',
      areaDefinition: 'SAU2019',
    });
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = realFetch;
  for (const k of Object.keys(env)) if (!(k in saved)) delete env[k];
  Object.assign(env, saved);
});

async function call(args: Record<string, unknown>) {
  const server = createMarketRentServer();
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const res = (await client.callTool({ name: 'market_rent', arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: !!res.isError, body: res.isError ? res.content[0].text : JSON.parse(res.content[0].text) };
}

test('names resolve to MBIE area codes: exact, partial, by code, and ambiguous', () => {
  assert.deepEqual(resolveArea('suburb', 'Titirangi South').match, { code: '136700', name: 'Titirangi South' });
  assert.equal(resolveArea('district', 'auckland').match?.code, '076');
  assert.equal(resolveArea('district', '76').match?.name, 'Auckland');
  assert.equal(resolveArea('region', 'Auckland').match?.name, 'Auckland Region');
  assert.equal(resolveArea('region', 'hawkes bay').match?.name, "Hawke's Bay Region");
  const amb = resolveArea('suburb', 'Riccarton');
  assert.ok(amb.match || amb.candidates.length > 1);
  assert.equal(resolveArea('suburb', 'Nowhere Special').match, null);
});

test('the latest period is two months back, across a year end', () => {
  assert.equal(latestPeriod('2026-12-07'), '2026-10');
  assert.equal(latestPeriod('2027-01-15'), '2026-11');
  assert.equal(latestPeriod('2027-02-01'), '2026-12');
});

test('a thin or suppressed row is flagged', () => {
  assert.equal(normaliseRow(row('X', 'House', '3', 600, 4)).thinSample, true);
  assert.equal(normaliseRow(row('X', 'House', '3', null, 30)).thinSample, true);
  assert.equal(normaliseRow(row('X', 'House', '3', 600, 5)).thinSample, false);
});

test('market_rent asks MBIE for one area code with the filters and returns weekly figures', async () => {
  const { isError, body } = await call({ area: 'Titirangi South', dwellingType: 'House', bedrooms: '3' });
  assert.equal(isError, false);
  assert.equal(calls.length, 1);
  const q = calls[0].searchParams;
  assert.equal(q.get('area-definition'), 'SAU2019');
  assert.equal(q.get('area-codes'), '136700');
  assert.equal(q.get('dwelling-type'), 'House');
  assert.equal(q.get('num-bedrooms'), '3');
  assert.match(q.get('period-ending')!, /^\d{4}-\d{2}$/);
  assert.equal(body.found, true);
  assert.equal(body.rows[0].dwellingType, 'House');
  assert.equal(body.rows.at(-1).dwellingType, 'all');
  assert.ok(body.rows.every((r: { area: string }) => r.area !== 'all'));
  assert.equal(body.rows.find((r: { bedrooms: string }) => r.bedrooms === '5+').thinSample, true);
});

test('an ambiguous or unknown name asks Claude to choose, without calling MBIE', async () => {
  const { body } = await call({ area: 'Nowhere Special' });
  assert.equal(body.found, false);
  assert.equal(calls.length, 0);
});

test('without the key, market_rent refuses plainly', async () => {
  delete env.MBIE_MARKET_RENT_KEY;
  const { isError, body } = await call({ area: 'Titirangi South' });
  assert.equal(isError, true);
  assert.match(body, /MBIE_MARKET_RENT_KEY/);
});

test('a 500 is retried once, then reported as a sentence', async () => {
  status = 500;
  const { isError, body } = await call({ area: 'Titirangi South' });
  assert.equal(isError, true);
  assert.equal(calls.length, 2);
  assert.match(body, /timed out or failed/);
});

test('pool combines every matching area into MBIE’s total row', async () => {
  const listed = await call({ area: 'Riccarton' });
  assert.equal(listed.body.found, false);
  assert.ok(listed.body.candidates.length > 1);
  assert.equal(calls.length, 0);

  const { body } = await call({ area: 'Riccarton', pool: true, dwellingType: 'House', bedrooms: '3' });
  assert.equal(body.found, true);
  assert.equal(calls[0].searchParams.get('area-codes')!.split(',').length, listed.body.candidates.length);
  assert.equal(body.pooled.length, listed.body.candidates.length);
  assert.equal(body.rows[0].area, 'pooled');
});

test('the server lists one read-only tool', async () => {
  const server = createMarketRentServer();
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ['market_rent']);
  assert.equal(tools[0].annotations?.readOnlyHint, true);
  assert.equal(tools[0].annotations?.destructiveHint, false);
});

test('a 401 names the key variable and is not retried', async () => {
  status = 401;
  const { isError, body } = await call({ area: 'Titirangi South' });
  assert.equal(isError, true);
  assert.equal(calls.length, 1);
  assert.match(body, /MBIE_MARKET_RENT_KEY/);
});

test('an answer is held in memory, so the same question asks MBIE once', async () => {
  await call({ area: 'Titirangi South' });
  await call({ area: 'Titirangi South' });
  assert.equal(calls.length, 1);
});

test('the base and key come from the environment, and today is a New Zealand date', () => {
  assert.deepEqual(marketRentConfig({}), { base: MARKET_RENT_BASE, key: undefined });
  assert.deepEqual(marketRentConfig({ MBIE_MARKET_RENT_KEY: ' k ', MBIE_MARKET_RENT_BASE: 'https://example.com/v2' }), { base: 'https://example.com/v2', key: 'k' });
  // 11:30 UTC on 31 December is already 1 January in New Zealand.
  assert.equal(todayNz(new Date('2026-12-31T11:30:00Z')), '2027-01-01');
});

test('the README names the tool and both environment variables', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const word of ['`market_rent`', '`MBIE_MARKET_RENT_KEY`', '`MBIE_MARKET_RENT_BASE`']) assert.ok(readme.includes(word), word);
});
