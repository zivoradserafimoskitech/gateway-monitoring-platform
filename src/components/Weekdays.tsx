// Days of the week, stored as a bit mask with Sunday as bit 0.
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";

export const ALL_DAYS = 0b1111111;

export function WeekdayPicker({ mask, onChange }: { mask: number; onChange: (mask: number) => void }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap gap-1" role="group" aria-label={t.ems.days}>
      {t.ems.dayLabels.map((label, day) => {
        const on = ((mask >> day) & 1) === 1;
        return (
          <Button
            key={label}
            type="button"
            size="sm"
            variant={on ? "default" : "outline"}
            aria-pressed={on}
            onClick={() => onChange(mask ^ (1 << day))}
          >
            {label}
          </Button>
        );
      })}
    </div>
  );
}

export function Weekdays({ mask }: { mask: number }) {
  const { t } = useI18n();
  return <>{mask === ALL_DAYS ? t.ems.everyDay : t.ems.dayLabels.filter((_, day) => (mask >> day) & 1).join(" ")}</>;
}
