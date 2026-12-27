// §8: every unknown path silently rendered the dashboard, so a mistyped or
// stale link looked like a working page showing the wrong thing.
import { Link } from "react-router";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Compass } from "lucide-react";

/** Also for a page about something that is not there: say what, and where to go. */
export default function NotFound({ hint, back }: { hint?: string; back?: { to: string; label: string } }) {
  const { t } = useI18n();
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 text-center">
      <Compass className="h-10 w-10 text-muted-foreground" />
      <h1 className="text-2xl font-bold tracking-tight">{hint ? t.common.goneTitle : t.common.notFoundTitle}</h1>
      <p className="max-w-md text-sm text-muted-foreground">{hint ?? t.common.notFoundHint}</p>
      <Button asChild variant="outline">
        <Link to={back?.to ?? "/"}>{back?.label ?? t.common.backToDashboard}</Link>
      </Button>
    </div>
  );
}
