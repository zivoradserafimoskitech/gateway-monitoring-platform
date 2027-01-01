// What an energy report says, on the page, in a file and in the mail that brings
// it. tests/reports.test.ts sees to it that every text has a translation.
import type { Language } from "./server-texts";

const mk: Record<string, string> = {
  // Tables and columns
  "The site": "Локацијата",
  Sites: "Локации",
  "All sites together": "Сите локации заедно",
  Devices: "Уреди",
  "Day by day": "Ден по ден",
  "Month by month": "Месец по месец",
  Data: "Податоци",
  Total: "Вкупно",
  Site: "Локација",
  Device: "Уред",
  Day: "Ден",
  Month: "Месец",
  Kind: "Вид",
  "Part of": "Дел од",
  "From the grid": "Од мрежата",
  "To the grid": "Во мрежата",
  Produced: "Произведено",
  Charged: "Наполнето",
  Discharged: "Испразнето",
  Used: "Потрошено",
  "Own use": "Сопствена употреба",
  "Self-sufficiency": "Самодоволност",
  Peak: "Врвна моќност",
  "Peak at": "Кога",
  "Power factor": "Фактор на моќност",
  "Time with data": "Време со податоци",
  Remarks: "Забелешки",
  // Kinds of devices
  "Energy meter": "Броило",
  "PV inverter": "Соларен инвертер",
  "Battery storage": "Батерија",
  "Weather station": "Метеостаница",
  // What the marks mean
  "Roughly: for part of the time there are no readings": "Приближно: за дел од времето нема читања",
  "The counter started anew: another meter, or a cleared memory": "Броилото почнало одново: друго броило или избришана меморија",
  "No meter is chosen as the one at the grid connection of: {}": "Не е избрано кое броило е на приклучокот на: {}",
  "Of each device there are only the sums here: its days would fill too many pages. They are in the Excel file.":
    "За секој уред тука се само збировите: деновите би зафатиле премногу страници. Ги има во датотеката за Excel.",
  // Headings of files and mails
  "Energy report": "Извештај за енергија",
  "All sites": "Сите локации",
  "Time zone: {}": "Временска зона: {}",
  "Made on {}": "Изработен на {}",
  "Page {} of {}": "Страница {} од {}",
  "The details are in the attached file.": "Деталите се во прикачената датотека.",
};

const texts: Partial<Record<Language, Record<string, string>>> = { mk };

/** A text of a report in a language, with the next of `parts` for each {}. */
export function reportText(text: string, lang: Language, ...parts: Array<string | number>): string {
  let i = 0;
  return (texts[lang]?.[text] ?? text).replace(/\{\}/g, () => String(parts[i++]));
}
