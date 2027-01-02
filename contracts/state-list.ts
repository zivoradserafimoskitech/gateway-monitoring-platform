// What the numbers of a state mean, as a list that people write, paste from a
// manual, and keep in a spreadsheet. One line for each number:
//
//   0    No fault
//   2032 No grid !!
//   2064 Overtemperature !!!
//   *    !
//
// The marks at the end say that it is a fault and raises an alarm: one for
// information, two for a warning, three for critical. The line with * is about
// every number that is not in the list.
import { LEVELS, ProfileError, type StateDef, type StateText } from "./profiles";

const MARKS = /(?:^|\s)(!{1,3})$/;
const LINE = /^(\*|-?\d+|0x[0-9a-f]+)(?:\s*[:=;,|\t]\s*|\s+[-–]\s+|\s+|$)(.*)$/is;

export function asStateList({ texts, others }: StateDef): string {
  const marks = (level: StateText["level"]): string => (level ? ` ${"!".repeat(LEVELS.indexOf(level) + 1)}` : "");
  return [...texts.map((t) => `${t.code} ${t.text}${marks(t.level)}`), ...(others ? [`*${marks(others)}`] : [])].join("\n");
}

/** Throws a ProfileError that says which line cannot be read. Whether the whole
 *  makes sense, checkReads finds out. */
export function readStateList(list: string, bits: boolean): StateDef {
  const def: StateDef = { ...(bits ? { bits } : {}), texts: [] };
  for (const [i, line] of list.split(/\r?\n/).entries()) {
    const said = line.trim();
    if (said === "") continue;
    const marks = MARKS.exec(said)?.[1];
    const level = marks ? LEVELS[marks.length - 1] : undefined;
    const m = LINE.exec(marks ? said.slice(0, -marks.length).trim() : said);
    if (!m) throw new ProfileError(`Line ${i + 1} does not begin with a number: ${said.slice(0, 40)}`);
    if (m[1] === "*") {
      if (level) def.others = level;
      continue;
    }
    def.texts.push({ code: Number(m[1]), text: m[2].trim(), ...(level ? { level } : {}) });
  }
  return def;
}
