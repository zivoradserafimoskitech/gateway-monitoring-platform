// What something is about: everything there is, one site, or one device.
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";

export type About = { siteId: number } | { meterId: number } | Record<string, never>;

const ALL = "all";
const asText = (about: About): string => ("siteId" in about ? `site ${about.siteId}` : "meterId" in about ? `device ${about.meterId}` : ALL);
function asAbout(text: string): About {
  const [kind, id] = text.split(" ");
  return kind === "site" ? { siteId: Number(id) } : kind === "device" ? { meterId: Number(id) } : {};
}

export function AboutSelect({ id, all, value, onChange }: { id: string; all: string; value: About; onChange: (about: About) => void }) {
  const { t } = useI18n();
  const meters = trpc.meters.list.useQuery();
  const sites = trpc.sites.list.useQuery();
  return (
    <div className="w-full space-y-1.5 sm:w-64">
      <Label htmlFor={id}>{t.reports.about}</Label>
      <Select value={asText(value)} onValueChange={(text) => onChange(asAbout(text))}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="max-h-80">
          <SelectItem value={ALL}>{all}</SelectItem>
          {(sites.data ?? []).length > 0 && (
            <SelectGroup>
              <SelectLabel>{t.common.sites}</SelectLabel>
              {(sites.data ?? []).map((s) => (
                <SelectItem key={s.id} value={`site ${s.id}`}>
                  {s.name}
                </SelectItem>
              ))}
            </SelectGroup>
          )}
          <SelectGroup>
            <SelectLabel>{t.nav.meters}</SelectLabel>
            {(meters.data ?? []).map((m) => (
              <SelectItem key={m.id} value={`device ${m.id}`}>
                {m.name}
                {m.siteName && <span className="text-xs text-muted-foreground"> · {m.siteName}</span>}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>
  );
}
