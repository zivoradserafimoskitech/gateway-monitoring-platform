// Who did what: every sign-in, every change and every refusal. An
// administrator reads their own organisation's record, a platform
// administrator everybody's.
import { useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useDebounced } from "@/hooks/use-debounced";
import { useI18n } from "@/i18n";
import { downloadCsv } from "@/lib/csv";
import { fmtTime } from "@/components/shared";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const PAGE = 100;
/** One file, in pages of the largest size the server gives. */
const EXPORT_PAGE = 2000;
const EXPORT_MAX = 100_000;

type Entry = Outputs["audit"]["list"][number];
const wentWrong = (e: Entry) => /^(FAILED|DENIED)/.test(e.summary ?? "");

/** The day in the picker, as the person at the screen means it. */
function day(text: string, plus = 0): Date | undefined {
  if (!text) return undefined;
  const [y, m, d] = text.split("-").map(Number);
  return new Date(y, m - 1, d + plus);
}

export function AuditLogCard() {
  const { t } = useI18n();
  const { isAdmin, wholePlatform } = useAccess();
  const { client } = trpc.useUtils();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [search, setSearch] = useState("");
  const [failedOnly, setFailedOnly] = useState(false);
  const [exporting, setExporting] = useState(false);
  const filter = {
    from: day(from),
    to: day(to, 1), // up to and including the day chosen
    search: useDebounced(search.trim(), 300) || undefined,
    failedOnly,
  };
  const log = trpc.audit.list.useInfiniteQuery(
    { ...filter, limit: PAGE },
    { enabled: isAdmin, getNextPageParam: (last) => (last.length === PAGE ? last.at(-1)!.id : undefined) },
  );
  const rows = log.data?.pages.flat() ?? [];

  const save = async () => {
    setExporting(true);
    try {
      const all: Entry[] = [];
      let cursor: number | undefined;
      do {
        const page = await client.audit.list.query({ ...filter, limit: EXPORT_PAGE, cursor });
        all.push(...page);
        cursor = page.length === EXPORT_PAGE ? page.at(-1)!.id : undefined;
      } while (cursor !== undefined && all.length < EXPORT_MAX);
      if (cursor !== undefined) toast.warning(t.audit.tooMany.replace("{n}", String(all.length)));
      downloadCsv(
        `audit-${new Date().toISOString().slice(0, 10)}.csv`,
        ["time_utc", "user", "action", "details", "address", "browser", ...(wholePlatform ? ["organization"] : [])],
        all.map((e) => [
          e.createdAt.toISOString(),
          e.email,
          e.procedure,
          e.summary,
          e.ip,
          e.userAgent,
          ...(wholePlatform ? [e.orgName] : []),
        ]),
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  };

  if (!isAdmin) return null;
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>{t.admin.auditTitle}</CardTitle>
          <CardDescription>{t.audit.hint}</CardDescription>
        </div>
        <Button size="sm" variant="outline" disabled={exporting || rows.length === 0} onClick={() => void save()}>
          {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} {t.common.exportCsv}
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor="audit-from" className="text-xs">{t.audit.from}</Label>
            <Input id="audit-from" type="date" className="w-40" max={to || undefined} value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="audit-to" className="text-xs">{t.audit.to}</Label>
            <Input id="audit-to" type="date" className="w-40" min={from || undefined} value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <Input className="max-w-xs" placeholder={t.audit.search} aria-label={t.audit.search} value={search} onChange={(e) => setSearch(e.target.value)} />
          <label className="flex h-9 items-center gap-2 text-sm">
            <Checkbox checked={failedOnly} onCheckedChange={(v) => setFailedOnly(v === true)} />
            {t.audit.failedOnly}
          </label>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.admin.when}</TableHead>
              <TableHead>{t.admin.who}</TableHead>
              {wholePlatform ? <TableHead>{t.orgs.one}</TableHead> : null}
              <TableHead>{t.admin.action}</TableHead>
              <TableHead>{t.admin.summary}</TableHead>
              <TableHead>{t.admin.source}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((e) => (
              <TableRow key={e.id}>
                <TableCell className="text-sm whitespace-nowrap text-muted-foreground">{fmtTime(e.createdAt)}</TableCell>
                <TableCell className="text-sm">{e.email ?? "—"}</TableCell>
                {wholePlatform ? <TableCell className="text-sm">{e.orgName ?? "—"}</TableCell> : null}
                <TableCell className="font-mono text-xs">{e.procedure}</TableCell>
                <TableCell
                  className={cn("min-w-72 text-sm whitespace-normal", wentWrong(e) ? "text-red-600 dark:text-red-400" : "text-muted-foreground")}
                >
                  <div className="line-clamp-3 break-words" title={e.summary ?? undefined}>
                    {e.summary ?? "—"}
                  </div>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {e.ip ?? "—"}
                  {e.userAgent ? (
                    <div className="max-w-48 truncate" title={e.userAgent}>
                      {e.userAgent}
                    </div>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-sm text-muted-foreground">
                  {log.isPending ? t.common.loading : t.common.noData}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
        {log.hasNextPage ? (
          <Button variant="outline" size="sm" disabled={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
            {log.isFetchingNextPage ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {t.common.more}
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
