export type EnvironmentVariables = Readonly<Record<string, string | undefined>>;
/** Names the variable that the configuration asks for and the environment does not have; never carries a value. */
export class MissingEnvironmentVariableError extends Error
{
  constructor(readonly variable: string)
  {
    super(`Environment variable ${variable} is missing or empty`);
    this.name = "MissingEnvironmentVariableError";
  }
}
/**
 * Replaces every `{"env": "NAME"}` in a parsed JSON configuration with the value of that environment variable.
 * An object with any other key is left as it is, for the configuration schema to judge.
 */
export function resolveEnvironmentValues(input: unknown, environment: EnvironmentVariables): unknown
{
  if (Array.isArray(input))
  {
    return input.map((value: unknown) => resolveEnvironmentValues(value, environment));
  }
  if (typeof input !== "object" || input === null) return input;
  const entries: [string, unknown][] = Object.entries(input);
  const [first] = entries;
  if (entries.length === 1 && first?.[0] === "env" && typeof first[1] === "string")
  {
    const value = environment[first[1]];
    if (!value) throw new MissingEnvironmentVariableError(first[1]);
    return value;
  }
  return Object.fromEntries(
    entries.map(([key, value]) => [key, resolveEnvironmentValues(value, environment)]),
  );
}
