import { lazy } from "react";
import { Routes, Route, useLocation } from "react-router";
import { CloudOff } from "lucide-react";
import { Toaster } from "@/components/ui/sonner";
import { Button } from "@/components/ui/button";
import { AccountPage } from "@/components/account/AccountPage";
import { Layout } from "@/components/Layout";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useI18n } from "@/i18n";
import { trpc } from "@/providers/trpc";
import NotFound from "@/pages/NotFound";
import Login from "@/pages/Login";
import AcceptInvite from "@/pages/AcceptInvite";
import ResetPassword from "@/pages/ResetPassword";
import Settle from "@/pages/Settle";

// Each in a file of its own: a phone on mobile data fetches what it opens.
const Dashboard = lazy(() => import("@/pages/Dashboard"));
const Gateways = lazy(() => import("@/pages/Gateways"));
const GatewayDetail = lazy(() => import("@/pages/GatewayDetail"));
const Meters = lazy(() => import("@/pages/Meters"));
const MeterDetail = lazy(() => import("@/pages/MeterDetail"));
const Alarms = lazy(() => import("@/pages/Alarms"));
const Events = lazy(() => import("@/pages/Events"));
const Reports = lazy(() => import("@/pages/Reports"));
const SiteDiagram = lazy(() => import("@/pages/SiteDiagram"));
const Ems = lazy(() => import("@/pages/Ems"));
const Ota = lazy(() => import("@/pages/Ota"));
const Settings = lazy(() => import("@/pages/Settings"));
const Commissioning = lazy(() => import("@/pages/Commissioning"));
const Admin = lazy(() => import("@/pages/Admin"));

export default function App() {
  return (
    <>
      <Screen />
      <Toaster richColors position="bottom-right" />
    </>
  );
}

/** Who is there decides what there is to see. */
function Screen() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const me = trpc.auth.me.useQuery(undefined, { staleTime: 60_000, refetchInterval: 5 * 60_000 });

  if (me.isPending) {
    return <div className="flex min-h-screen items-center justify-center text-muted-foreground">…</div>;
  }
  if (!me.data) {
    return (
      <AccountPage icon={CloudOff} title={t.common.serverGone} hint={t.common.serverGoneHint}>
        <Button className="w-full" onClick={() => void me.refetch()}>
          {t.common.tryAgain}
        </Button>
      </AccountPage>
    );
  }
  // Links from a mail: whoever follows them may have no session, or no account.
  if (/^\/invite(\/|$)/.test(pathname)) return <AcceptInvite />;
  if (pathname === "/reset") return <ResetPassword />;
  const { authRequired, user } = me.data;
  if (authRequired && !user) return <Login />;
  // The server lets nothing else through until this is settled.
  if (user && (user.pending !== null || (user.orgId === null && !user.platformAdmin))) return <Settle me={user} />;

  return (
    // The boundary resets on navigation: a page that threw must not keep the
    // error state once the user has moved somewhere else.
    <ErrorBoundary resetKey={pathname}>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<Dashboard />} />
          <Route path="/gateways" element={<Gateways />} />
          <Route path="/gateways/:id" element={<GatewayDetail />} />
          <Route path="/meters" element={<Meters />} />
          <Route path="/meters/:id" element={<MeterDetail />} />
          <Route path="/alarms" element={<Alarms />} />
          <Route path="/events" element={<Events />} />
          <Route path="/ems" element={<Ems />} />
          <Route path="/ota" element={<Ota />} />
          <Route path="/reports" element={<Reports />} />
          <Route path="/sites/:id/diagram" element={<SiteDiagram />} />
          {/* §9.10: the installer's workflow, not a widget — it is how a
              site gets from "hardware on a wall" to "handed over". */}
          <Route path="/commissioning" element={<Commissioning />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/admin" element={<Admin />} />
          {/* An unknown path used to render the dashboard, which hid broken
              links behind a page that looked fine. */}
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </ErrorBoundary>
  );
}
