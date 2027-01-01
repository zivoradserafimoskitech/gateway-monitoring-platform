// A time zone, by the names that all computers use. There are some four hundred,
// so one types a part of the name and chooses from what fits.
import { useId } from "react";
import { Input } from "@/components/ui/input";
import { isTimeZone } from "@contracts/tz";

const ZONES = ["UTC", ...Intl.supportedValuesOf("timeZone")];

export function TimezoneInput({ id, value, onChange }: { id: string; value: string; onChange: (zone: string) => void }) {
  const list = useId();
  return (
    <>
      <Input id={id} list={list} value={value} aria-invalid={!isTimeZone(value)} autoComplete="off" onChange={(e) => onChange(e.target.value.trim())} />
      <datalist id={list}>
        {ZONES.map((zone) => (
          <option key={zone} value={zone} />
        ))}
      </datalist>
    </>
  );
}
