import "dotenv/config";

function required(name: string): string {
  const value = process.env[name];
  if (!value && process.env.NODE_ENV === "production") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value ?? "";
}

function intWithDefault(name: string, def: number): number {
  const v = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : def;
}

export const env = {
  isProduction: process.env.NODE_ENV === "production",
  databaseUrl: required("DATABASE_URL"),
  // How old a reading may be for a control decision. What people look at has
  // no such limit: it says how old it is.
  controlTelemetryMaxAgeMs: intWithDefault("CONTROL_TELEMETRY_MAX_AGE_MS", 120_000),
  // How long samples are kept, unless an organisation says otherwise. Quarters
  // of an hour are kept for good.
  telemetryRawDays: intWithDefault("TELEMETRY_RAW_DAYS", 90),
  // How long it is on record what happened and who did it: states of devices,
  // alarms, commands and the audit log.
  recordsKeepDays: intWithDefault("RECORDS_KEEP_DAYS", 3 * 365),
};
