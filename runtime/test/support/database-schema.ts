/**
 * The PostgreSQL schema the suite runs against. Without `GATEWAY_TEST_DATABASE_SCHEMA` the configurations name no schema,
 * so the suite exercises the default exactly as an installation that never sets one.
 */
const configuredSchema = process.env["GATEWAY_TEST_DATABASE_SCHEMA"];
export const testDatabaseSchema = configuredSchema ?? "gateway";
export const testSchemaSetting: { readonly schema?: string } = configuredSchema === undefined
  ? {}
  : { schema: configuredSchema };
