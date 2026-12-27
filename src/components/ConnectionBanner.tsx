// What one sees may be old, or not all of it: the server does not answer, or
// could not put together a part of the page. Without a word an empty list of
// alarms looks like good news.
import { useCallback, useSyncExternalStore } from "react";
import { useQueryClient, type QueryCache } from "@tanstack/react-query";
import { CloudOff, RefreshCw, TriangleAlert } from "lucide-react";
import { useI18n } from "@/i18n";
import { useDebounced } from "@/hooks/use-debounced";
import { useLostSince } from "@/lib/connection";
import { serverFailed } from "@/providers/trpc";
import { fmtTime } from "@/components/shared";
import { Button } from "@/components/ui/button";

const failedParts = (cache: QueryCache) =>
  cache.getAll().filter((q) => q.isActive() && q.state.status === "error" && serverFailed(q.state.error));

export function ConnectionBanner() {
  const { t } = useI18n();
  const client = useQueryClient();
  const cache = client.getQueryCache();
  const lostSince = useLostSince();
  // One lost request is a hiccup: the next one usually gets through.
  const lost = useDebounced(lostSince, 3000) !== null && lostSince !== null;
  const reason = useSyncExternalStore(
    useCallback((changed) => cache.subscribe(changed), [cache]),
    () => failedParts(cache)[0]?.state.error?.message ?? null,
  );

  if (lost) {
    return (
      <div role="alert" className="sticky top-14 z-10 flex items-start gap-2 bg-red-700 px-4 py-2 text-sm text-white sm:px-6">
        <CloudOff className="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          <strong>{t.connection.lost}</strong> {t.connection.lostHint.replace("{time}", fmtTime(lostSince))}
        </span>
      </div>
    );
  }
  if (reason === null || lostSince !== null) return null;
  const again = () => void Promise.all(failedParts(cache).map((q) => q.fetch().catch(() => {})));
  return (
    <div
      role="alert"
      className="sticky top-14 z-10 flex flex-wrap items-center gap-2 bg-amber-100 px-4 py-2 text-sm text-amber-900 sm:px-6 dark:bg-amber-950 dark:text-amber-200"
    >
      <TriangleAlert className="h-4 w-4 shrink-0" />
      <span className="flex-1">
        <strong>{t.connection.partMissing}</strong> {reason}
      </span>
      <Button size="sm" variant="outline" className="h-7 text-foreground" onClick={again}>
        <RefreshCw className="h-3.5 w-3.5" /> {t.common.tryAgain}
      </Button>
    </div>
  );
}
