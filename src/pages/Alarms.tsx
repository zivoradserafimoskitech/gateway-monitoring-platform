import { trpc } from "@/providers/trpc";
import { useTab } from "@/hooks/use-tab";
import { useI18n } from "@/i18n";
import { AlarmsTable } from "@/components/alarms/AlarmsTable";
import { RulesTable } from "@/components/alarms/RulesTable";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const STATES = ["active", "acknowledged", "resolved"] as const;

export default function Alarms() {
  const { t } = useI18n();
  const tab = useTab("active");
  const counts = trpc.alarms.counts.useQuery(undefined, { refetchInterval: 5000 });
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold tracking-tight">{t.alarms.title}</h1>
      <Tabs {...tab}>
        <TabsList className="h-auto flex-wrap">
          {STATES.map((s) => (
            <TabsTrigger key={s} value={s}>
              {t.alarms.tabs[s]}
              {s !== "resolved" && counts.data?.[s] ? ` (${counts.data[s]})` : ""}
            </TabsTrigger>
          ))}
          <TabsTrigger value="rules">{t.alarms.rules}</TabsTrigger>
        </TabsList>
        {STATES.map((s) => (
          <TabsContent key={s} value={s}>
            <AlarmsTable status={s} />
          </TabsContent>
        ))}
        <TabsContent value="rules">
          <RulesTable />
        </TabsContent>
      </Tabs>
    </div>
  );
}
