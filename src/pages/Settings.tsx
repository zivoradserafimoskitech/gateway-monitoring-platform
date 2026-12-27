// What everybody may look at: device profiles, who gets told about alarms, and
// one's own account. What only administrators decide is under Administration.
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useTab } from "@/hooks/use-tab";
import { useI18n } from "@/i18n";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ProfileImportDialog } from "@/components/ProfileImportDialog";
import { ProfilesTable } from "@/components/ProfilesTable";
import { MfaCard } from "@/components/MfaCard";
import { NotificationChannelsCard } from "@/components/NotificationChannelsCard";
import { MaintenanceWindowsCard } from "@/components/MaintenanceWindowsCard";
import { OnCallRotaCard } from "@/components/OnCallRotaCard";
import { AlarmSuppressionCard } from "@/components/AlarmSuppressionCard";
import { DeliveryHistoryCard } from "@/components/DeliveryHistoryCard";
import { ChangePasswordCard } from "@/components/ChangePasswordCard";

export default function Settings() {
  const { t } = useI18n();
  const { user, canConfigure } = useAccess();
  const profiles = trpc.profiles.list.useQuery();
  const tab = useTab("profiles");

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold tracking-tight">{t.settings.title}</h1>
      <Tabs {...tab}>
        <TabsList className="h-auto flex-wrap">
          <TabsTrigger value="profiles">{t.settings.tabProfiles}</TabsTrigger>
          <TabsTrigger value="notifications">{t.settings.tabNotifications}</TabsTrigger>
          {user ? <TabsTrigger value="account">{t.settings.tabAccount}</TabsTrigger> : null}
        </TabsList>
        <TabsContent value="profiles" className="space-y-4 pt-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <p className="max-w-3xl text-sm text-muted-foreground">{t.settings.profilesHint}</p>
            {/* Wave 5 / T2: adding a vendor profile is data entry, not a code change */}
            {canConfigure ? <ProfileImportDialog /> : null}
          </div>
          <ProfilesTable profiles={profiles.data ?? []} />
        </TabsContent>
        <TabsContent value="notifications" className="space-y-6 pt-4">
          <NotificationChannelsCard />
          {/* §8: suppression windows and the delivery trail belong next to the
              channels they act on — all three answer "who gets told, when, and
              did it actually arrive". */}
          <MaintenanceWindowsCard />
          {/* §9.8: the narrow cousin of a maintenance window — one rule or one
              device silenced with a reason, while the alarm still gets raised
              and recorded. */}
          <AlarmSuppressionCard />
          {/* §9.8: and who is actually awake to receive what is left. */}
          <OnCallRotaCard />
          <DeliveryHistoryCard />
        </TabsContent>
        {user ? (
          <TabsContent value="account" className="space-y-6 pt-4">
            <p className="text-sm text-muted-foreground">
              {user.name} · {user.email} · {t.roles[user.role]}
            </p>
            {!user.hasPassword ? <p className="text-sm">{t.auth.ssoAccount}</p> : null}
            <ChangePasswordCard />
            <MfaCard />
          </TabsContent>
        ) : null}
      </Tabs>
    </div>
  );
}
