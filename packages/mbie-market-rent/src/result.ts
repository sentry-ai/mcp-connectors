import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { MarketRentError } from './client.js';

// Compact JSON: indentation is a large share of a big answer and a model reads compact JSON just as well.
export const json = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

export const refusal = (message: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text: message }] });

/** Turn a thrown error into a sentence the model can act on, never a stack trace. */
export function failure(e: unknown): CallToolResult {
  if (e instanceof MarketRentError) return refusal(e.message);
  console.error('[market-rent] unexpected', (e as Error)?.message ?? String(e));
  return refusal(`Something went wrong: ${(e as Error)?.message ?? String(e)}`);
}

export async function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return json(await fn());
  } catch (e) {
    return failure(e);
  }
}
