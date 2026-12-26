// Prices for a tariff that follows the market, pasted or from a file.
import { useState } from "react";
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { readPrices } from "@/lib/prices";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { fmtTime } from "@/components/shared";
import { Loader2, Upload } from "lucide-react";
import { toast } from "sonner";

const PER_KWH = { kWh: 1, MWh: 1 / 1000 };
const EXAMPLE = "2026-08-13 00:00;84,37;61,20\n2026-08-13 01:00;79,05;58,10";

interface Props {
  tariff: { id: number; currency: string; timezone: string };
  onDone: () => void;
}

export function PriceImport({ tariff, onDone }: Props) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  // Exchanges publish prices per MWh; contracts are written per kWh.
  const [unit, setUnit] = useState<keyof typeof PER_KWH>("MWh");
  const { prices, unread } = readPrices(text, tariff.timezone, PER_KWH[unit]);
  const starts = prices.map((p) => p.start.getTime());

  const send = trpc.ems.tariffs.importPrices.useMutation({
    onSuccess: (r) => {
      toast.success(`${t.tariff.pricesImported}: ${r.imported}`);
      onDone();
    },
    onError: (e) => toast.error(e.message),
  });

  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3">
      <p className="text-xs text-muted-foreground">
        {t.tariff.pricesHint} ({tariff.timezone})
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Label className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-background px-3 py-2 text-sm">
          <Upload className="h-4 w-4" /> {t.tariff.pricesFile}
          <input
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = ""; // the same file again, after it was corrected
              if (file) void file.text().then(setText);
            }}
          />
        </Label>
        <Select value={unit} onValueChange={(v) => setUnit(v as keyof typeof PER_KWH)}>
          <SelectTrigger className="w-32" aria-label={t.tariff.price}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.keys(PER_KWH).map((u) => (
              <SelectItem key={u} value={u}>
                {tariff.currency}/{u}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <Textarea
        rows={6}
        className="font-mono text-xs"
        aria-label={t.tariff.importPrices}
        placeholder={EXAMPLE}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {prices.length > 0 && (
        <p className="text-sm">
          {t.tariff.pricesFound}: {prices.length} · {fmtTime(new Date(Math.min(...starts)))} → {fmtTime(new Date(Math.max(...starts)))}
        </p>
      )}
      {unread.length > 0 && (
        <div className="rounded-md bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">
          <p>
            {t.tariff.pricesUnread}: {unread.length}
          </p>
          <pre className="mt-1 whitespace-pre-wrap font-mono">{unread.slice(0, 5).join("\n")}</pre>
        </div>
      )}
      <Button
        size="sm"
        disabled={prices.length === 0 || unread.length > 0 || send.isPending}
        onClick={() => send.mutate({ tariffId: tariff.id, source: "manual", prices })}
      >
        {send.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
        {t.tariff.importPrices}
      </Button>
    </div>
  );
}
