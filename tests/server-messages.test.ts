// Every message a person can get from the server has a translation, and no
// translation is of a message that is gone. The messages are read from the
// source, so that whoever adds one is told here.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { messages, things } from "../src/i18n/server-messages.mk";
import { serverMessage } from "../src/i18n/server-messages";

const sources = ["api", "contracts"].flatMap((dir) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => ({ file: join(dir, f), text: readFileSync(join(dir, f), "utf8") })),
);

/** Thrown for a person to read. OidcError is for the log: the sign-in screen
 *  only says that it did not work. */
const FOR_PEOPLE = new Set(["TRPCError", "ControlError", "NoLinkError", "BlockedEgressError", "DeviceHostError"]);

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

function thrown(): Array<{ at: string; text: string }> {
  const found: Array<{ at: string; text: string }> = [];
  for (const { file, text } of sources) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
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
    const gone = Object.keys(messages).filter((en) => {
      if (told.has(en)) return false;
      // Not thrown but returned, or put into another message.
      return !en.split("{}").every((part) => source.includes(part.trim()));
    });
    expect(gone).toEqual([]);
    expect(Object.keys(things).filter((en) => !source.includes(`"${en}"`) && !source.includes(`${en} not found`))).toEqual([]);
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
