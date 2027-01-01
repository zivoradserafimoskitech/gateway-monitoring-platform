// Times of day as minutes from midnight, the way windows are stored.

export function hhmmToMin(s: string): number {
  const [h, m] = s.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

export function minToHhmm(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/** The zone of the person at the screen, who is almost always describing
 *  their own site or working hours. */
export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** What a `datetime-local` input takes: the time on this person's clock. */
export function toLocalInput(at: Date): string {
  return new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** The date on this person's calendar, the way a `date` input has it. */
export const localDay = (at = new Date()): string => toLocalInput(at).slice(0, 10);

/** And back; null as long as it is not a full date and time. */
export function fromLocalInput(text: string): Date | null {
  const at = new Date(text);
  return text === "" || Number.isNaN(at.getTime()) ? null : at;
}
