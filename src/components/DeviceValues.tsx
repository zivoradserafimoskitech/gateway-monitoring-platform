// What a device says right now: what matters most of its kind as tiles, and
// below them everything else that it reports. What did not come together with
// the others is shown as old, with the time that it is from.
import type { Outputs } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { fmt, fmtTime } from "@/components/shared";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { isOld } from "@/lib/readings";
import { cn } from "@/lib/utils";
import type { DeviceType } from "@contracts/devices";
import { metricName, metricUnit } from "@contracts/metric-names";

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
const shown = (key: string, value: number) => fmt(value, DIGITS[metricUnit(key)] ?? 1);
const STILL_KW = 0.05;

export function DeviceValues({ type, reading }: { type: DeviceType; reading: Reading }) {
  const { t } = useI18n();
  const d = t.devices;
  const { values } = reading;

  const tiles = TILES[type]
    .map((tile) => (typeof tile === "string" ? { label: inLanguageOfPage(metricName(tile)), keys: [tile] } : { label: d.values[tile.label].replace("{n}", String(tile.number)), keys: tile.keys }))
    .map(({ label, keys }) => ({ label, keys: keys.filter((k) => values[k] !== undefined) }))
    .filter(({ keys }) => keys.length > 0);
  const among = new Set(tiles.flatMap((tile) => tile.keys));
  const others = Object.keys(values)
    .filter((key) => !among.has(key))
    .map((key) => ({ key, name: inLanguageOfPage(metricName(key)) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const from = (key: string) => <span className="block text-xs font-normal text-muted-foreground">{fmtTime(new Date(reading.times[key]))}</span>;
  const power = values.batteryPowerKw;

  return (
    <>
      {tiles.length > 0 && (
        <div className={cn("grid grid-cols-2 gap-3 sm:gap-4", WIDTH[columnsFor(tiles.length)])}>
          {tiles.map(({ label, keys }) => {
            const old = keys.find((key) => isOld(reading, key));
            return (
              <Card key={label} className="gap-1.5 py-4">
                <CardHeader className="px-4">
                  <CardTitle className="text-xs font-medium text-muted-foreground">{label}</CardTitle>
                </CardHeader>
                <CardContent className="px-4">
                  <p className={cn("text-xl font-semibold", old && "text-muted-foreground")}>
                    {keys.map((key) => shown(key, values[key])).join(" / ")}{" "}
                    <span className="text-xs font-normal text-muted-foreground">{[...new Set(keys.map(metricUnit))].join(" / ")}</span>
                  </p>
                  {old ? from(old) : keys[0] === "batteryPowerKw" && <p className="text-xs text-muted-foreground">{power > STILL_KW ? d.discharging : power < -STILL_KW ? d.charging : d.idle}</p>}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
      {others.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{d.otherValues}</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-x-8 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-3">
              {others.map(({ key, name }) => {
                const old = isOld(reading, key);
                return (
                  <div key={key} className="flex items-baseline justify-between gap-3 border-b border-border py-1">
                    <dt className="min-w-0 break-words text-muted-foreground" title={key}>
                      {name}
                    </dt>
                    <dd className={cn("shrink-0 text-right", old ? "text-muted-foreground" : "font-medium")}>
                      {shown(key, values[key])} <span className="text-xs font-normal text-muted-foreground">{metricUnit(key)}</span>
                      {old && from(key)}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </CardContent>
        </Card>
      )}
    </>
  );
}
