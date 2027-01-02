// Formulas for values that a device does not report but that follow from what
// it does: the power of a battery that says only its voltage and its current,
// or a number that comes with its scale in another register.
//
//   batteryVoltageV * batteryCurrentA / 1000
//   activePowerWRaw * 10 ^ activePowerSf / 1000
//   bits(stateRaw, 0, 8)
//   abs(powerKw) * pick(direction, -1, 1)
//
// The page reads them to say what is wrong while they are being typed, the
// server to work them out. They are read, never run: there is nothing in them
// but numbers, names of quantities, + - * / ^, brackets and a few functions.

/** What is wrong with a formula, for whoever wrote it. */
export class FormulaError extends Error {}

export interface Formula {
  /** The quantities it is made from, each once. */
  inputs: string[];
  /** With all of them given. Not finite when it cannot be worked out. */
  of(values: Record<string, number>): number;
}

export const LONGEST_FORMULA = 300;

type Node = (values: Record<string, number>) => number;

const FUNCTIONS: Record<string, { takes: number | "some"; of: (...x: number[]) => number }> = {
  abs: { takes: 1, of: Math.abs },
  min: { takes: "some", of: Math.min },
  max: { takes: "some", of: Math.max },
  // Parts of a whole number, counted from 0 = the lowest bit. Not with `>>`,
  // which ends at 32.
  bit: { takes: 2, of: (x, n) => Math.floor(Math.abs(x) / 2 ** n) % 2 },
  bits: { takes: 3, of: (x, from, count) => Math.floor(Math.abs(x) / 2 ** from) % 2 ** count },
  /** By a number that says which: the first one after it for 0, and so on. */
  pick: { takes: "some", of: (x, ...given) => given[x] ?? NaN },
};
export const FUNCTION_NAMES = Object.keys(FUNCTIONS);

/** As people write them, or as a text program has changed them. */
const SAME: Record<string, string> = { "×": "*", "·": "*", "÷": "/", "−": "-", "–": "-" };

const TOKEN = /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+)|([A-Za-z_][A-Za-z0-9_]*)|([-+*/^(),]))/y;

function tokens(text: string): string[] {
  const found: string[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(text);
    if (!m) {
      const rest = text.slice(at).trim();
      if (rest === "") break;
      throw new FormulaError(`"${[...rest][0]}" does not belong in a formula`);
    }
    found.push(m[1] ?? m[2] ?? m[3]);
  }
  return found;
}

/** Throws a FormulaError. */
export function readFormula(text: string): Formula {
  if (text.length > LONGEST_FORMULA) throw new FormulaError(`A formula has at most ${LONGEST_FORMULA} characters`);
  const all = tokens(text.replace(/[×·÷−–]/g, (c) => SAME[c]));
  if (all.length === 0) throw new FormulaError("The formula is empty");
  const inputs = new Set<string>();
  let at = 0;
  const next = (): string | undefined => all[at];
  const take = (...these: string[]): string | null => (at < all.length && these.includes(all[at]) ? all[at++] : null);
  const unexpected = (): FormulaError => {
    if (next() === undefined) return new FormulaError("Something is missing at the end of the formula");
    if (next() === ",") return new FormulaError("In a formula decimals are written with a point");
    return new FormulaError(`"${next()}" is not expected there in the formula`);
  };

  const sum = (): Node => {
    let left = product();
    for (let op = take("+", "-"); op; op = take("+", "-")) {
      const [a, b, minus] = [left, product(), op === "-"];
      left = (v) => (minus ? a(v) - b(v) : a(v) + b(v));
    }
    return left;
  };
  const product = (): Node => {
    let left = signed();
    for (let op = take("*", "/"); op; op = take("*", "/")) {
      const [a, b, by] = [left, signed(), op === "/"];
      left = (v) => (by ? a(v) / b(v) : a(v) * b(v));
    }
    return left;
  };
  // −2 ^ 2 is −4, and 10 ^ −3 a thousandth.
  const signed = (): Node => {
    const sign = take("+", "-");
    if (!sign) return power();
    const x = signed();
    return sign === "-" ? (v) => -x(v) : x;
  };
  const power = (): Node => {
    const base = single();
    if (!take("^")) return base;
    const exponent = signed();
    return (v) => base(v) ** exponent(v);
  };
  const single = (): Node => {
    if (take("(")) {
      const inside = sum();
      close();
      return inside;
    }
    const token = next();
    if (token === undefined || /^[-+*/^(),]$/.test(token)) throw unexpected();
    at++;
    if (/^[\d.]/.test(token)) return () => Number(token);
    if (take("(")) return called(token);
    inputs.add(token);
    return (v) => v[token];
  };
  const called = (name: string): Node => {
    if (!Object.hasOwn(FUNCTIONS, name)) throw new FormulaError(`There is no function "${name}" for formulas, only ${FUNCTION_NAMES.join(", ")}`);
    const { takes, of } = FUNCTIONS[name];
    const given = [sum()];
    while (take(",")) given.push(sum());
    close();
    if (takes !== "some" && given.length !== takes) throw new FormulaError(`"${name}" needs ${takes} value(s) in its brackets`);
    return (v) => of(...given.map((x) => x(v)));
  };
  const close = (): void => {
    if (take(")")) return;
    throw next() === undefined ? new FormulaError("A bracket is not closed in the formula") : unexpected();
  };

  const whole = sum();
  if (next() !== undefined) throw unexpected();
  return { inputs: [...inputs], of: whole };
}
