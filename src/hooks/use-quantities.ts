// How the quantities of a device are called, what they are counted in and what
// their numbers mean: for what the platform does not know by itself, as its
// profile says.
import { useMemo } from "react";
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { METRIC_NAMES, metricUnit } from "@contracts/metric-names";
import type { StateDef } from "@contracts/profiles";

export interface Quantities {
  /** Not before this are units complete. */
  loaded: boolean;
  nameOf: (key: string) => string;
  unitOf: (key: string) => string;
  statesOf: (key: string) => StateDef | undefined;
}

export function useQuantities(meterId: number): Quantities {
  const { lang } = useI18n();
  const { data } = trpc.meters.quantities.useQuery({ meterId }, { staleTime: 60_000 });
  return useMemo(() => {
    const known = new Map((data ?? []).map((q) => [q.key, q]));
    return {
      loaded: data !== undefined && lang !== undefined, // names are in its language
      nameOf: (key) => inLanguageOfPage(METRIC_NAMES[key] ?? known.get(key)?.label ?? key),
      unitOf: (key) => metricUnit(key) || (known.get(key)?.unit ?? ""),
      statesOf: (key) => known.get(key)?.states,
    };
  }, [data, lang]);
}
