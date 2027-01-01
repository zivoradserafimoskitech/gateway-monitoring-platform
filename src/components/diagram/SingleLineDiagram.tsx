// The single-line diagram of a site: the grid above, its breaker and meter, and
// below them the busbar with a branch for every device. Made of text and lines
// that the page lays out, so that it can also be read on a phone.
import type { ReactNode } from "react";
import { Link } from "react-router";
import { BatteryCharging, BellRing, Factory, Gauge, Sun, type LucideIcon } from "lucide-react";
import { useI18n } from "@/i18n";
import { fmt } from "@/components/shared";
import { cn } from "@/lib/utils";

export interface DiagramDevice {
  id: number;
  name: string;
  model: string;
  deviceType: string;
  online: boolean;
  alarm: boolean;
  /** kW into the site: what it takes from the grid, produces or gives back.
   *  Of a meter behind the grid connection, what passes through it. */
  powerKw: number | null;
  /** What else there is to say about it. */
  more: string | null;
  /** The devices that it consists of. */
  parts: Array<{ id: number; name: string }>;
}

/** Less than this is nothing, and flows no way. */
const STILL_KW = 0.05;
const directionOf = (kw: number | null): "in" | "out" | null => (kw === null || Math.abs(kw) < STILL_KW ? null : kw > 0 ? "in" : "out");

const ICON: Record<string, LucideIcon> = { inverter: Sun, bess: BatteryCharging, meter: Gauge };

const WIRE = "bg-muted-foreground/60";
const stateOf = (d: DiagramDevice) => (d.alarm ? "border-red-600" : d.online ? "border-emerald-600" : "border-muted-foreground/60");

/** The upright line on the left, as tall as what stands beside it. */
function Feed({ thick = false, children, beside }: { thick?: boolean; children?: ReactNode; beside?: ReactNode }) {
  return (
    <div className="relative flex min-h-12 items-center gap-4">
      <div className={cn("absolute inset-y-0 left-6 -translate-x-1/2", thick ? "w-1.5 bg-foreground/70" : cn("w-0.5", WIRE))} />
      <div className="relative flex w-12 shrink-0 justify-center">{children}</div>
      <div className="min-w-0 py-1">{beside}</div>
    </div>
  );
}

const Breaker = ({ state }: { state: string }) => <span aria-hidden className={cn("block size-4 border-2 bg-card", state)} />;

function Arrow({ to, className }: { to: "up" | "down" | "left" | "right"; className?: string }) {
  const turn = { right: "", down: "rotate-90", left: "rotate-180", up: "-rotate-90" }[to];
  return (
    <svg aria-hidden viewBox="0 0 10 10" className={cn("size-3 fill-foreground/70", turn, className)}>
      <path d="M1 0 L10 5 L1 10 Z" />
    </svg>
  );
}

function Branch({ state, flow, last, children }: { state: string; flow: "in" | "out" | null; last: boolean; children: ReactNode }) {
  return (
    <li className="relative flex items-center py-2 pl-24">
      <div className={cn("absolute top-0 left-6 w-1.5 -translate-x-1/2 bg-foreground/70", last ? "bottom-1/2" : "bottom-0")} />
      <div className={cn("absolute top-1/2 left-6 h-0.5 w-[4.5rem] -translate-y-1/2", WIRE)} />
      <div className="absolute top-1/2 left-12 -translate-x-1/2 -translate-y-1/2">
        <Breaker state={state} />
      </div>
      {flow && (
        <div className="absolute top-1/2 left-[3.75rem] -translate-y-1/2">
          <Arrow to={flow === "in" ? "left" : "right"} />
        </div>
      )}
      {children}
    </li>
  );
}

/** What it is, and what it says: beside each other where there is room. */
const Box = ({ state, icon: Icon, what, says }: { state: string; icon: LucideIcon; what: ReactNode; says: ReactNode }) => (
  <div className={cn("flex w-full min-w-0 items-center gap-3 rounded-lg border-2 bg-card px-3 py-2", state)}>
    <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
    <div className="flex min-w-0 flex-1 flex-col gap-x-3 gap-y-1 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">{what}</div>
      <div className="sm:shrink-0 sm:text-right">{says}</div>
    </div>
  </div>
);

/** Colour alone says nothing to some people. */
function State({ of: d }: { of: DiagramDevice }) {
  const { t } = useI18n();
  if (d.alarm) {
    return (
      <span className="inline-flex items-center gap-1 text-red-700 dark:text-red-400">
        <BellRing aria-hidden className="size-3" /> {t.diagram.alarmActive}
      </span>
    );
  }
  return d.online ? null : <span>{t.common.offline}</span>;
}

const Name = ({ of: d }: { of: DiagramDevice }) => (
  <Link to={`/meters/${d.id}`} className="block text-sm font-medium break-words hover:underline">
    {d.name}
  </Link>
);

export function SingleLineDiagram({
  grid,
  branches,
  used,
}: {
  /** The meter at the grid connection. */
  grid: DiagramDevice | null;
  branches: DiagramDevice[];
  /** What is used there; null when that is not known. */
  used: { kw: number; roughly: boolean } | null;
}) {
  const { t } = useI18n();
  const d = t.diagram;
  const kw = (value: number | null) => (value === null ? "—" : `${fmt(Math.abs(value), 1)} kW`);
  const flow = directionOf(grid?.powerKw ?? null);
  const wayOf = (b: DiagramDevice): string | null => {
    const way = directionOf(b.powerKw);
    if (b.deviceType === "bess") return b.powerKw === null ? null : way === "in" ? t.devices.discharging : way === "out" ? t.devices.charging : t.devices.idle;
    return null;
  };

  return (
    <div className="mx-auto max-w-2xl">
      <Feed beside={<p className="text-sm font-medium">{d.grid}</p>}>
        <span aria-hidden className="flex size-10 items-center justify-center rounded-full border-2 border-foreground/70 bg-card">
          <svg viewBox="0 0 24 12" className="w-6 fill-none stroke-foreground/70 stroke-2">
            <path d="M1 6 q 5 -10 11 0 q 6 10 11 0" />
          </svg>
        </span>
      </Feed>
      <Feed>
        <Breaker state={grid ? stateOf(grid) : "border-muted-foreground/60"} />
      </Feed>
      <Feed>{flow && <Arrow to={flow === "in" ? "down" : "up"} />}</Feed>
      {grid ? (
        <Feed
          beside={
            <>
              <Name of={grid} />
              <p className="text-lg leading-tight font-semibold">
                {kw(grid.powerKw)}
                {flow && <span className="ml-2 text-sm font-normal text-muted-foreground">{flow === "in" ? t.dashboard.fromGrid : t.dashboard.toGrid}</span>}
              </p>
              <p className="text-xs text-muted-foreground">
                <State of={grid} />
              </p>
            </>
          }
        >
          <span aria-hidden className={cn("flex size-10 items-center justify-center rounded-full border-2 bg-card text-sm font-semibold", stateOf(grid))}>
            kWh
          </span>
        </Feed>
      ) : (
        <Feed beside={<p className="text-sm text-muted-foreground">{d.noGridMeter}</p>} />
      )}
      <Feed />

      <ul aria-label={d.busbar}>
        {branches.map((b, i) => (
          <Branch key={b.id} state={stateOf(b)} flow={b.deviceType === "meter" ? null : directionOf(b.powerKw)} last={i === branches.length - 1 && !used}>
            <Box
              state={stateOf(b)}
              icon={ICON[b.deviceType] ?? Gauge}
              what={
                <>
                  <Name of={b} />
                  <p className="text-xs break-words text-muted-foreground">{b.model}</p>
                  {b.parts.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      {b.parts.map((p, j) => (
                        <span key={p.id}>
                          {j > 0 && ", "}
                          <Link to={`/meters/${p.id}`} className="hover:underline">
                            {p.name}
                          </Link>
                        </span>
                      ))}
                    </p>
                  )}
                </>
              }
              says={
                <>
                  <p className="text-base font-semibold">{kw(b.powerKw)}</p>
                  <p className="text-xs text-muted-foreground">{[wayOf(b), b.more].filter(Boolean).join(" · ")}</p>
                  <p className="text-xs text-muted-foreground">
                    <State of={b} />
                  </p>
                </>
              }
            />
          </Branch>
        ))}
        {used && (
          <Branch state="border-muted-foreground/60" flow={used.kw >= STILL_KW ? "out" : null} last>
            <Box
              state="border-muted-foreground/60"
              icon={Factory}
              what={
                <>
                  <p className="text-sm font-medium">{t.dashboard.used}</p>
                  {used.roughly && <p className="text-xs text-muted-foreground">{t.dashboard.roughly}</p>}
                </>
              }
              says={
                <p className="text-base font-semibold">
                  {used.roughly && "≈ "}
                  {fmt(used.kw, 1)} kW
                </p>
              }
            />
          </Branch>
        )}
      </ul>
    </div>
  );
}
