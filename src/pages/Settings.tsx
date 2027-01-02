// What everybody may look at: device profiles, who gets told about alarms, and
// one's own account. What only administrators decide is under Administration.
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useTab } from "@/hooks/use-tab";
import { useI18n } from "@/i18n";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ProfileImportDialog } from "@/components/profiles/ProfileImportDialog";
import { ProfilesTable } from "@/components/profiles/ProfilesTable";
import { MfaCard } from "@/components/MfaCard";
import { ChannelsCard } from "@/components/alarms/ChannelsCard";
import { MessagesCard } from "@/components/alarms/MessagesCard";
import { PlannedWorkCard } from "@/components/alarms/PlannedWorkCard";
import { RotaCard } from "@/components/alarms/RotaCard";
import { SilencesCard } from "@/components/alarms/SilencesCard";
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
          {/* Who is told, at which hours, when not, and whether it arrived. */}
          <ChannelsCard />
          <RotaCard />
          <PlannedWorkCard />
          <SilencesCard />
          <MessagesCard />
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
