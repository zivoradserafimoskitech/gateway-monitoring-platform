// Every message a person can get from the server has a translation, and no
// translation is of a message that is gone. The messages are read from the
// source, so that whoever adds one is told here.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { GRID_RULES } from "../api/setup/seed";
import { deviceFaultText, deviceOfflineText, gatewayOfflineText, gridAlarmText, ruleAlarmText, setpointAlarmText } from "../contracts/alarm-texts";
import { alarmTexts } from "../contracts/alarm-texts.mk";
import { METRIC_NAMES, metricName } from "../contracts/metric-names";
import { messages, things } from "../contracts/server-texts.mk";
import { sentence, serverMessage } from "../contracts/server-texts";

const sources = ["api", "contracts"].flatMap((dir) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    // The catalogues themselves do not count: they hold every text.
    .filter((f) => f.endsWith(".ts") && !/\.(test|mk)\.ts$/.test(f))
    .map((f) => ({ file: join(dir, f), text: readFileSync(join(dir, f), "utf8") })),
);

/** Thrown for a person to read. OidcError is for the log: the sign-in screen
 *  only says that it did not work. */
const FOR_PEOPLE = new Set(["TRPCError", "ControlError", "NoLinkError", "BlockedEgressError", "DeviceHostError", "FormulaError", "ProfileError"]);

const named = new Map(sources.flatMap((s) => [...s.text.matchAll(/^(?:export )?const ([A-Z_]+) = "((?:[^"\\]|\\.)*)";/gm)]).map((m) => [m[1], m[2]]));

/** The text of an expression, with {} for what is only known when it runs. */
function texts(n: ts.Expression): string[] {
  if (ts.isStringLiteralLike(n)) return [n.text];
  if (ts.isTemplateExpression(n)) return [n.head.text + n.templateSpans.map((s) => `{}${s.literal.text}`).join("")];
  if (ts.isIdentifier(n) && named.has(n.text)) return [named.get(n.text)!];
  if (ts.isParenthesizedExpression(n)) return texts(n.expression);
  if (ts.isConditionalExpression(n)) return [...texts(n.whenTrue), ...texts(n.whenFalse)];
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const right = texts(n.right);
    return texts(n.left).flatMap((l) => right.map((r) => l + r));
  }
  return ["{}"];
}

/** const bad = (message: string) => new TRPCError({ …, message }); */
const HELPER = new RegExp(`const (\\w+) = \\(message: string\\) => new (?:${[...FOR_PEOPLE].join("|")})\\(`, "g");

/** Said in the language of the reader wherever it is used: sentence("…", …).
 *  And what is wrong with a row, or with a value, which is returned. */
const PHRASES = new Set(["sentence", "line", "wrong", "fail"]);

function thrown(): Array<{ at: string; text: string }> {
  const found: Array<{ at: string; text: string }> = [];
  for (const { file, text } of sources) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const helpers = new Set([...text.matchAll(HELPER)].map((m) => m[1]));
    const add = (n: ts.Node, message: ts.Expression | undefined): void => {
      if (!message) return;
      const at = `${file}:${source.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
      found.push(...texts(message).map((t) => ({ at, text: t })));
    };
    const visit = (n: ts.Node): void => {
      if (ts.isNewExpression(n) && FOR_PEOPLE.has(n.expression.getText())) {
        const arg = n.arguments?.[0];
        add(
          n,
          arg && ts.isObjectLiteralExpression(arg)
            ? arg.properties.filter(ts.isPropertyAssignment).find((p) => p.name.getText() === "message")?.initializer
            : arg,
        );
      }
      if (ts.isCallExpression(n) && (PHRASES.has(n.expression.getText()) || helpers.has(n.expression.getText()))) add(n, n.arguments[0]);
      // The rules for an input: z.string().regex(…, "what is wrong with it").
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(refine|regex)$/.test(n.expression.name.text)) {
        add(n, n.arguments[1]);
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return found;
}

const overvoltage = { rule: "Overvoltage L1", metric: metricName("voltageL1"), unit: "V", threshold: 253, durationSec: 0 };
const undervoltage = { ...overvoltage, rule: "Влез", threshold: 207 };

/** One of each kind, as the platform makes them. */
const alarmsSay: Record<string, string> = {
  [ruleAlarmText({ ...overvoltage, operator: "gt" }, 253.39999389648438)]: "Пренапон L1: Напон L1 е 253,4 V, над 253 V",
  [ruleAlarmText({ ...overvoltage, operator: "gt", durationSec: 60 }, 256)]: "Пренапон L1: Напон L1 е 256 V, над 253 V веќе 1 мин",
  [ruleAlarmText({ ...undervoltage, operator: "lt" }, 200)]: "Влез: Напон L1 е 200 V, под 207 V",
  [ruleAlarmText({ ...undervoltage, operator: "lt", durationSec: 45 }, 200)]: "Влез: Напон L1 е 200 V, под 207 V веќе 45 с",
  [ruleAlarmText({ ...undervoltage, operator: "stuck", threshold: 5400 }, 231.5)]: "Влез: Напон L1 стои на 231,5 V веќе 1 ч 30 мин",
  [setpointAlarmText("BESS", "-20 kW", "schedule", "no answer from the device")]:
    "BESS не ја прифаќа зададената вредност од -20 kW (од распоредот): нема одговор од уредот",
  [gridAlarmText("import", 12.34, 100, 7200)]: "Приклучокот зема 12,3 kW повеќе од границата од 100 kW, веќе 2 ч",
  [gridAlarmText("export", 5, 30.5, 90)]: "Приклучокот предава 5 kW повеќе од границата од 30,5 kW, веќе 90 с",
  [deviceFaultText("Insulation resistance too low", 2062, false)]: "Уредот јавува: Премал отпор на изолацијата (код 2062)",
  [deviceFaultText("Door open", 23, true)]: "Уредот јавува: Отворена врата (бит 23)",
  [deviceOfflineText("Инвертер 1")]: "Уредот Инвертер 1 престана да праќа податоци",
  [gatewayOfflineText("Хала", "8671", 0)]: "Гејтвејот Хала (8671) престана да праќа податоци",
  [gatewayOfflineText("Хала", "8671", 1)]: "Гејтвејот Хала (8671) престана да праќа податоци, а со него и неговиот уред",
  [gatewayOfflineText("Хала", "8671", 3)]: "Гејтвејот Хала (8671) престана да праќа податоци, а со него и неговите 3 уреди",
  "Planned work: Changing the transformer": "Планирана работа: Changing the transformer",
  "Platform: measurements cannot be written to their database, and are kept in files until they can":
    "Платформа: мерењата не можат да се запишат во својата база и се чуваат во датотеки додека не биде можно",
};

/** Is this what one of the texts above was made from? */
const madeInto = (en: string): boolean => {
  const like = new RegExp(`^${en.split("{}").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(.+)")}$`);
  return Object.keys(alarmsSay).some((t) => like.test(t));
};

describe("messages of the server in Macedonian", () => {
  const all = thrown();

  it("covers every one", () => {
    expect(all.length).toBeGreaterThan(150); // the source was read
    const missing = all
      // Nothing but a part from elsewhere: that text is thrown, or listed, on its own.
      .filter(({ text }) => text !== "{}")
      .filter(({ text }) => {
        const said = text.replace(/\{\}/g, "X1");
        return serverMessage(said, "mk") === said;
      });
    expect(missing).toEqual([]);
  });

  it("holds nothing the server does not say", () => {
    const source = sources.map((s) => s.text.replace(/\\"/g, '"')).join("\n");
    const told = new Set(all.map((m) => m.text));
    const names = new Set(GRID_RULES.map((r) => r.name));
    const gone = Object.keys({ ...messages, ...alarmTexts }).filter((en) => {
      if (told.has(en) || names.has(en) || madeInto(en)) return false;
      // Not thrown but returned, or put into another message.
      return !en.split("{}").every((part) => source.includes(part.trim()));
    });
    expect(gone).toEqual([]);
    expect(Object.keys(things).filter((en) => !source.includes(`"${en}"`) && !source.includes(`${en} not found`))).toEqual([]);
  });

  it("covers what alarms say", () => {
    const untranslated = (texts: string[]) => texts.filter((t) => sentence(t, Array(9).fill("X"), "mk") === sentence(t, Array(9).fill("X"), "en"));
    expect(untranslated([...new Set(Object.values(METRIC_NAMES))])).toEqual([]);
    expect(untranslated(GRID_RULES.map((r) => r.name))).toEqual([]);

    expect(Object.fromEntries(Object.keys(alarmsSay).map((en) => [en, serverMessage(en, "mk")]))).toEqual(alarmsSay);
    for (const by of ["stop", "grid", "peak", "plan", "schedule", "release"] as const) {
      expect(serverMessage(setpointAlarmText("X", "1 kW", by, "Timed out"), "mk")).not.toMatch(/ by | to /);
    }
  });

  it("carries over what differs, translated where it can be", () => {
    expect(serverMessage("Site not found", "mk")).toBe("Локацијата не постои");
    expect(serverMessage("Device belongs to another organization", "mk")).toBe("Уредот припаѓа на друга организација");
    expect(serverMessage("This needs the role engineer", "mk")).toBe("За ова треба улога Инженер");
    expect(
      serverMessage(
        'This cannot be deleted yet: the connection limit of "Хала 1" is measured by "Влез"; "BESS" is under an emergency stop. Change or switch that off first.',
        "mk",
      ),
    ).toBe('Ова сè уште не може да се избрише: ограничувањето на приклучокот на „Хала 1“ се мери со „Влез“; "BESS" е во итно запирање. Прво промени го или исклучи го тоа.');
    expect(serverMessage("activePowerSetpointKw = 5: register 40 = 5000, verified by read-back", "mk")).toBe(
      "activePowerSetpointKw = 5: регистар 40 = 5000, потврдено со читање назад",
    );
    expect(serverMessage("The report was made, but not sent: the mail server did not take it: 550 No such user", "mk")).toBe(
      "Извештајот е изработен, но не е испратен: серверот за пошта не го прими: 550 No such user",
    );
    // The input it is about, and what the check of inputs says by itself.
    const input = z.object({ host: z.string().refine(() => false, "Unknown time zone"), name: z.string().min(1), to: z.array(z.string().email()) });
    const wrong = input.safeParse({ host: "?", name: "", to: ["x"] });
    expect(serverMessage(wrong.error!.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "), "mk")).toBe(
      "host: Непозната временска зона; name: премалку знаци (најмалку 1); to.0: неисправна адреса на е-пошта",
    );
    expect(serverMessage("Something new", "mk")).toBe("Something new");
    expect(serverMessage("Site not found", "en")).toBe("Site not found");
  });
});
