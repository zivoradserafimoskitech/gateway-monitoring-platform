// What the administrators of an organisation decide — people, how they sign
// in, keys and links to other systems, the record, the data — and what a
// platform administrator does for all of them. This page only decides what to
// show; the server decides what is allowed.
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useTab } from "@/hooks/use-tab";
import { useI18n } from "@/i18n";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AuditLogCard } from "@/components/admin/AuditLogCard";
import { DeviceRegistrationsCard } from "@/components/admin/DeviceRegistrationsCard";
import { PeopleCard } from "@/components/admin/PeopleCard";
import { PollerStatusCard } from "@/components/admin/PollerStatusCard";
import { SignInPolicyCard } from "@/components/admin/SignInPolicyCard";
import { UnclaimedDevicesCard } from "@/components/admin/UnclaimedDevicesCard";
import { ApiKeysCard } from "@/components/ApiKeysCard";
import { DataExportCard } from "@/components/DataExportCard";
import { OrganizationsCard } from "@/components/OrganizationsCard";
import { OrgLifecycleCard } from "@/components/OrgLifecycleCard";
import { SsoProvidersCard } from "@/components/SsoProvidersCard";
import { WebhookDeliveriesCard } from "@/components/WebhookDeliveriesCard";
import { WebhooksCard } from "@/components/WebhooksCard";

export default function Admin() {
  const { t } = useI18n();
  const { user, isAdmin, wholePlatform } = useAccess();
  const tab = useTab("people");
  const platformAdmin = wholePlatform || user?.platformAdmin === true;
  // Hardware nobody can see until somebody says whose it is: the number tells
  // that there is work here without opening the tab.
  const unclaimed = trpc.orgs.unclaimedDevices.useQuery(undefined, { enabled: platformAdmin, refetchInterval: 60_000 });

  if (!isAdmin) {
    return (
      <div className="space-y-2">
        <h1 className="text-2xl font-bold tracking-tight">{t.admin.title}</h1>
        <p className="text-sm text-muted-foreground">{t.admin.forbidden}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{t.admin.title}</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">{t.admin.hint}</p>
      </div>
      <Tabs {...tab}>
        <TabsList className="h-auto flex-wrap">
          <TabsTrigger value="people">{t.people.title}</TabsTrigger>
          <TabsTrigger value="sign-in">{t.admin.tabSignIn}</TabsTrigger>
          <TabsTrigger value="systems">{t.admin.tabSystems}</TabsTrigger>
          <TabsTrigger value="audit">{t.admin.auditTitle}</TabsTrigger>
          <TabsTrigger value="data">{t.admin.tabData}</TabsTrigger>
          {wholePlatform ? <TabsTrigger value="orgs">{t.orgs.title}</TabsTrigger> : null}
          <TabsTrigger value="devices" className="gap-1.5">
            {t.nav.meters}
            {unclaimed.data && unclaimed.data.total > 0 ? (
              <span className="rounded-full bg-amber-100 px-1.5 text-xs text-amber-700">{unclaimed.data.total}</span>
            ) : null}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="people" className="pt-4">
          <PeopleCard />
        </TabsContent>
        <TabsContent value="sign-in" className="space-y-6 pt-4">
          <SignInPolicyCard />
          <SsoProvidersCard />
        </TabsContent>
        <TabsContent value="systems" className="space-y-6 pt-4">
          <ApiKeysCard />
          <WebhooksCard />
          <WebhookDeliveriesCard />
        </TabsContent>
        <TabsContent value="audit" className="pt-4">
          <AuditLogCard />
        </TabsContent>
        <TabsContent value="data" className="pt-4">
          <DataExportCard />
        </TabsContent>
        {wholePlatform ? (
          <TabsContent value="orgs" className="space-y-6 pt-4">
            <OrganizationsCard />
            <OrgLifecycleCard />
          </TabsContent>
        ) : null}
        <TabsContent value="devices" className="space-y-6 pt-4">
          <UnclaimedDevicesCard />
          <DeviceRegistrationsCard />
          <PollerStatusCard />
        </TabsContent>
      </Tabs>
    </div>
  );
}
