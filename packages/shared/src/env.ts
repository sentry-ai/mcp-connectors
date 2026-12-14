/** Small readers for a connector's environment variables. */

type Env = Record<string, string | undefined>;

/** A trimmed value, or undefined when it is unset or blank. */
export function envValue(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

/**
 * An explicit opt-in: true only for "true", "1" or "yes" (any case). Unset,
 * blank or anything else is false, so a typo never turns a feature on.
 */
export function envFlag(env: Env, name: string): boolean {
  return /^(true|1|yes)$/i.test(env[name]?.trim() ?? "");
}
