// The frame of the pages outside the application: signing in, accepting an
// invitation, and what has to be settled before somebody can go on.
import type { ComponentType, ReactNode } from "react";
import { Zap } from "lucide-react";
import { useI18n } from "@/i18n";

export function AccountPage({
  icon: Icon = Zap,
  title,
  hint,
  children,
}: {
  icon?: ComponentType<{ className?: string }>;
  title: string;
  hint?: ReactNode;
  children?: ReactNode;
}) {
  const { t, lang, setLang } = useI18n();
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-muted/40 p-4">
      <div className="w-full max-w-md space-y-6 rounded-xl border bg-card p-6 shadow-sm sm:p-8">
        <div className="space-y-2">
          <h1 className="flex items-center gap-2 text-xl font-semibold">
            <Icon className="h-6 w-6 shrink-0 text-amber-500" /> {title}
          </h1>
          {hint ? <p className="text-sm text-muted-foreground">{hint}</p> : null}
        </div>
        {children}
      </div>
      <button
        type="button"
        className="text-sm text-muted-foreground hover:underline"
        onClick={() => setLang(lang === "mk" ? "en" : "mk")}
      >
        {lang === "mk" ? t.lang.en : t.lang.mk}
      </button>
    </div>
  );
}
