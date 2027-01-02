// What a device says right now: what matters most of its kind as tiles, and
// below them everything else that it reports. What did not come together with
// the others is shown as old, with the time that it is from; what the device
// could not say, with the reason.
import type { ReactNode } from "react";
import type { Outputs } from "@/providers/trpc";
import { useQuantities } from "@/hooks/use-quantities";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { fmt, fmtTime } from "@/components/shared";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { isOld } from "@/lib/readings";
import { cn } from "@/lib/utils";
import type { DeviceType } from "@contracts/devices";
import { statesIn, type Level } from "@contracts/profiles";

type Reading = Outputs["meters"]["readings"][number];

/** One metric, or several that are read together. */
type Tile = string | { label: "voltage" | "current" | "dcInput" | "battery" | "cells"; number?: number; keys: string[] };

const dc = (number: number): Tile => ({ label: "dcInput", number, keys: [`dcVoltageMppt${number}`, `dcCurrentMppt${number}`] });
const phases = (quantity: string) => [1, 2, 3].map((n) => `${quantity}L${n}`);

const TILES: Record<DeviceType, Tile[]> = {
  meter: [
    "activePowerKw",
    { label: "voltage", keys: phases("voltage") },
    { label: "current", keys: phases("current") },
    "powerFactor",
    "frequencyHz",
    "reactivePowerKvar",
    "apparentPowerKva",
    "energyImportKwh",
    "energyExportKwh",
    "demandKw",
  ],
  inverter: ["activePowerKw", "energyTodayKwh", "energyTotalKwh", "dcPowerKw", dc(1), dc(2), dc(3), dc(4), "heatsinkTempC", "statusCode", "faultCode"],
  bess: [
    "batteryPowerKw",
    "socPercent",
    "sohPercent",
    { label: "battery", keys: ["batteryVoltageV", "batteryCurrentA"] },
    { label: "cells", keys: ["cellTempMinC", "cellTempMaxC"] },
    "chargeEnergyTotalKwh",
    "dischargeEnergyTotalKwh",
    "cyclesCount",
    "faultCode",
  ],
  weather: ["irradianceWm2", "ambientTempC", "moduleTempC", "windSpeedMs"],
};

const WIDTH = { 3: "lg:grid-cols-3", 4: "lg:grid-cols-4", 5: "lg:grid-cols-4 xl:grid-cols-5" };
/** As many beside each other as leave at most one place empty in the last row. */
const columnsFor = (tiles: number) => (tiles < 5 ? 5 : (([5, 4, 3] as const).find((n) => (n - (tiles % n)) % n <= 1) ?? 5));

const DIGITS: Record<string, number> = { "": 3, kW: 2, kvar: 2, kVA: 2, Hz: 2 };
const STILL_KW = 0.05;
const SERIOUS: Record<Level, string | undefined> = {
  info: undefined,
  warning: "text-amber-700 dark:text-amber-400",
  critical: "text-red-600 dark:text-red-400",
};
const LEVELS = Object.keys(SERIOUS) as Level[];

export function DeviceValues({ type, reading }: { type: DeviceType; reading: Reading }) {
  const { t } = useI18n();
  const d = t.devices;
  const { nameOf, unitOf, statesOf } = useQuantities(reading.meterId);
  const { values, rejected } = reading;
  const shown = (key: string, value: number) => (statesOf(key) ? String(value) : fmt(value, DIGITS[unitOf(key)] ?? 1));

  /** What the number of a state means, as far as its profile knows. */
  const state = (key: string): { said: string; className?: string } | null => {
    const def = rejected[key] ? undefined : statesOf(key);
    if (!def) return null;
    const now = statesIn(def, values[key]);
    const said = now.map(({ code, text }) => (text ? inLanguageOfPage(text) : def.bits ? d.bit.replace("{n}", String(code)) : null)).filter((s) => s !== null);
    if (now.length > 0 && said.length === 0) return null; // a number that nobody has put into words
    const level = LEVELS.filter((l) => now.some((s) => s.level === l)).at(-1);
    return { said: said.join(", ") || d.noneOfThem, className: level && SERIOUS[level] };
  };

  // One that never had a value is no more than a name, in the lines at the end.
  const had = (key: string) => values[key] !== undefined || rejected[key]?.reason === "range";
  const never = (reason: "none" | "refused") =>
    Object.keys(rejected)
      .filter((key) => !had(key) && rejected[key].reason === reason)
      .map(nameOf)
      .sort((a, b) => a.localeCompare(b));

  const tiles = TILES[type]
    .map((tile) => (typeof tile === "string" ? { label: nameOf(tile), keys: [tile] } : { label: d.values[tile.label].replace("{n}", String(tile.number)), keys: tile.keys }))
    .map(({ label, keys }) => ({ label, keys: keys.filter(had) }))
    .filter(({ keys }) => keys.length > 0);
  const among = new Set(tiles.flatMap((tile) => tile.keys));
  const others = [...new Set([...Object.keys(values), ...Object.keys(rejected)])]
    .filter((key) => had(key) && !among.has(key))
    .map((key) => ({ key, name: nameOf(key) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const text = (key: string) => (rejected[key] ? "—" : shown(key, values[key]));
  /** What is wrong with the first of them, if anything is. */
  const remark = (keys: string[]): ReactNode => {
    const missing = keys.find((key) => rejected[key]);
    if (missing) {
      const { reason, value } = rejected[missing];
      const why = d.reasons[reason].replace("{value}", value === null ? "" : `${shown(missing, value)} ${unitOf(missing)}`.trim());
      return <span className={cn("block text-xs font-normal", reason === "none" ? "text-muted-foreground" : "text-amber-700 dark:text-amber-400")}>{why}</span>;
    }
    const old = keys.find((key) => isOld(reading, key));
    return old && <span className="block text-xs font-normal text-muted-foreground">{fmtTime(new Date(reading.times[old]))}</span>;
  };
  const power = values.batteryPowerKw;
  const lines = [
    { title: d.neverHad.none, names: never("none"), className: "text-muted-foreground" },
    { title: d.neverHad.refused, names: never("refused"), className: "text-amber-700 dark:text-amber-400" },
  ].filter(({ names }) => names.length > 0);

  return (
    <>
      {tiles.length > 0 && (
        <div className={cn("grid grid-cols-2 gap-3 sm:gap-4", WIDTH[columnsFor(tiles.length)])}>
          {tiles.map(({ label, keys }) => {
            const wrong = remark(keys);
            const is = state(keys[0]);
            return (
              <Card key={label} className="gap-1.5 py-4">
                <CardHeader className="px-4">
                  <CardTitle className="text-xs font-medium text-muted-foreground">{label}</CardTitle>
                </CardHeader>
                <CardContent className="px-4">
                  {is ? (
                    <p className={cn("text-base font-semibold leading-snug break-words", wrong ? "text-muted-foreground" : is.className)}>
                      {is.said} <span className="text-xs font-normal text-muted-foreground">{text(keys[0])}</span>
                    </p>
                  ) : (
                    <p className={cn("text-xl font-semibold", wrong && "text-muted-foreground")}>
                      {keys.map(text).join(" / ")} <span className="text-xs font-normal text-muted-foreground">{[...new Set(keys.map(unitOf))].join(" / ")}</span>
                    </p>
                  )}
                  {wrong || (keys[0] === "batteryPowerKw" && <p className="text-xs text-muted-foreground">{power > STILL_KW ? d.discharging : power < -STILL_KW ? d.charging : d.idle}</p>)}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
      {others.length + lines.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{d.otherValues}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {others.length > 0 && (
              <dl className="grid gap-x-8 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-3">
                {others.map(({ key, name }) => {
                  const wrong = remark([key]);
                  const is = state(key);
                  return (
                    <div key={key} className="flex items-baseline justify-between gap-3 border-b border-border py-1">
                      <dt className="min-w-0 break-words text-muted-foreground" title={key}>
                        {name}
                      </dt>
                      <dd className={cn("text-right", is ? "min-w-0 break-words" : "shrink-0", wrong ? "text-muted-foreground" : ["font-medium", is?.className])}>
                        {is && `${is.said} `}
                        {is ? <span className="text-xs font-normal text-muted-foreground">{text(key)}</span> : text(key)}{" "}
                        <span className="text-xs font-normal text-muted-foreground">{unitOf(key)}</span>
                        {wrong}
                      </dd>
                    </div>
                  );
                })}
              </dl>
            )}
            {lines.map(({ title, names, className }) => (
              <p key={title} className={cn("text-xs", className)}>
                {title}: {names.join(", ")}
              </p>
            ))}
          </CardContent>
        </Card>
      )}
    </>
  );
}
