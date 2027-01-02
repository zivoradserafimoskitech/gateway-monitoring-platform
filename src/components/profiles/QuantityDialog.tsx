// One thing that a device says: where it is read and how, or the formula by
// which it is worked out, and what its numbers mean.
import { useId, useState, type ReactNode } from "react";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { readNumber, readWhole } from "@/lib/number";
import { FormDialog } from "@/components/FormDialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { FormulaError, FUNCTION_NAMES, LONGEST_FORMULA } from "@contracts/formula";
import { METRIC_NAMES, metricUnit } from "@contracts/metric-names";
import type { RegisterDef, RegisterType } from "@contracts/modbus";
import { checkReads, inOrder, ProfileError, type DerivedDef, type Reads, type StateDef } from "@contracts/profiles";
import { asStateList, readStateList } from "@contracts/state-list";

const TYPES: RegisterType[] = ["u16", "i16", "u32", "i32", "float32"];
const isWide = (type: RegisterType): boolean => type !== "u16" && type !== "i16";

/** As it is being typed. */
function fieldsOf(def: RegisterDef | DerivedDef | undefined, states: StateDef | undefined) {
  const r = def && "address" in def ? def : undefined;
  const number = (n: number | undefined): string => (n === undefined ? "" : String(n));
  return {
    key: def?.key ?? "",
    label: def?.label ?? "",
    unit: def?.unit ?? "",
    min: number(def?.min),
    max: number(def?.max),
    unknown: r?.noAddress ?? false,
    address: r && !r.noAddress ? String(r.address) : "",
    functionCode: r?.functionCode ?? 3,
    type: r?.type ?? "u16",
    lowFirst: r?.wordSwap ?? false,
    scale: number(r?.scale ?? 1),
    offset: number(r?.offset ?? 0),
    helper: r?.helper ?? false,
    formula: def && "formula" in def ? def.formula : "",
    meaning: states ? (states.bits ? "bits" : "one") : "amount",
    list: states ? asStateList(states) : "",
  };
}
type Fields = ReturnType<typeof fieldsOf>;

/** Of the numbers, those that are wrong: nobody is told what is obvious in a
 *  sentence, the field is marked. */
function wrongNumbers(f: Fields, formula: boolean): Set<keyof Fields> {
  const wrong = new Set<keyof Fields>();
  for (const limit of ["min", "max"] as const) if (f[limit].trim() !== "" && Number.isNaN(readNumber(f[limit]))) wrong.add(limit);
  if (formula) return wrong;
  if (!f.unknown && readWhole(f.address, 0, 65535) === null) wrong.add("address");
  if (!(Math.abs(readNumber(f.scale)) > 0)) wrong.add("scale");
  if (Number.isNaN(readNumber(f.offset))) wrong.add("offset");
  return wrong;
}

/** The profile with this in it. Throws what is wrong with it. */
function put(f: Fields, before: RegisterDef | DerivedDef | undefined, formula: boolean, reads: Reads): Reads {
  const [min, max] = [f.min, f.max].map((s) => (s.trim() === "" ? undefined : readNumber(s)));
  const key = f.key.trim();
  const same = { key, label: f.label.trim() || key, unit: f.unit.trim(), ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) };
  const inPlace = <T extends { key: string }>(all: T[], one: T): T[] => (before ? all.map((d) => (d.key === before.key ? one : d)) : [...all, one]);

  let { registerMap, derived } = reads;
  if (formula) derived = inPlace(derived, { ...same, formula: f.formula.trim() });
  else {
    const offset = readNumber(f.offset);
    const stride = before && "address" in before ? before.addressStride : undefined;
    registerMap = inPlace(registerMap, {
      ...same,
      address: f.unknown ? 0 : readNumber(f.address),
      functionCode: f.functionCode,
      type: f.type,
      scale: readNumber(f.scale),
      ...(f.lowFirst && isWide(f.type) ? { wordSwap: true } : {}),
      ...(offset === 0 ? {} : { offset }),
      ...(f.helper ? { helper: true } : {}),
      ...(f.unknown ? { noAddress: true } : {}),
      ...(stride ? { addressStride: stride } : {}),
    });
  }
  // Under another name it is still what the formulas mean.
  const was = before?.key;
  if (was && was !== key) derived = derived.map((d) => ({ ...d, formula: d.formula.replace(new RegExp(`\\b${was}\\b`, "g"), key) }));

  const states = Object.fromEntries(Object.entries(reads.states).filter(([k]) => k !== was));
  if (!f.helper && f.meaning !== "amount") states[key] = readStateList(f.list, f.meaning === "bits");
  const changed = { registerMap, derived: inOrder(registerMap, derived), states };
  checkReads(changed);
  return changed;
}

function Field({ id, label, hint, wide, children }: { id: string; label: string; hint?: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={wide ? "col-span-2 space-y-1.5" : "space-y-1.5"}>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function QuantityDialog({
  formula,
  def,
  reads,
  onClose,
  onDone,
}: {
  /** Worked out, and not a register. */
  formula: boolean;
  /** None: a new one. */
  def?: RegisterDef | DerivedDef;
  /** Everything else in the profile. */
  reads: Reads;
  onClose: () => void;
  /** With this in it. Nobody may change it: it is only shown. */
  onDone?: (reads: Reads) => void;
}) {
  const { t } = useI18n();
  const s = t.settings;
  const id = useId();
  const [f, setF] = useState(() => fieldsOf(def, def && reads.states[def.key]));
  const set = <K extends keyof Fields>(field: K, value: Fields[K]) => setF((now) => ({ ...now, [field]: value }));
  /** One that the platform knows brings its name and its unit with it. */
  const setKey = (key: string) =>
    setF((now) => ({ ...now, key, ...(Object.hasOwn(METRIC_NAMES, key) ? { label: now.label || METRIC_NAMES[key], unit: metricUnit(key) } : {}) }));

  const wrong = wrongNumbers(f, formula);
  let result: Reads | null = null;
  let problem = "";
  if (wrong.size === 0 && f.key.trim() !== "" && (!formula || f.formula.trim() !== "")) {
    try {
      result = put(f, def, formula, reads);
    } catch (err) {
      if (!(err instanceof ProfileError || err instanceof FormulaError)) throw err;
      problem = inLanguageOfPage(err.message);
    }
  }
  // First those that are there for formulas only.
  const others = [...reads.registerMap.filter((d) => d.helper), ...reads.registerMap.filter((d) => !d.helper), ...reads.derived].filter((d) => d.key !== def?.key);

  return (
    <FormDialog
      title={def ? `${def.label} (${def.key})` : formula ? s.addFormula : s.addRegister}
      action={onDone ? s.done : undefined}
      ready={result !== null}
      onClose={onClose}
      onConfirm={() => result && onDone?.(result)}
    >
      <fieldset disabled={!onDone} className="grid min-w-0 grid-cols-2 gap-3">
        <Field id={`${id}-key`} label={s.key} hint={s.keyHint}>
          <Input id={`${id}-key`} list={`${id}-keys`} className="font-mono" value={f.key} maxLength={64} autoComplete="off" onChange={(e) => setKey(e.target.value)} />
          <datalist id={`${id}-keys`}>
            {Object.entries(METRIC_NAMES).map(([key, name]) => (
              <option key={key} value={key}>
                {inLanguageOfPage(name)}
              </option>
            ))}
          </datalist>
        </Field>
        <Field id={`${id}-label`} label={s.importLabel}>
          <Input id={`${id}-label`} value={f.label} maxLength={120} onChange={(e) => set("label", e.target.value)} />
        </Field>

        {formula ? (
          <Field id={`${id}-formula`} label={s.formula} hint={s.formulaHint.replace("{functions}", FUNCTION_NAMES.join(", "))} wide>
            <Textarea
              id={`${id}-formula`}
              className="font-mono text-xs"
              value={f.formula}
              maxLength={LONGEST_FORMULA}
              spellCheck={false}
              onChange={(e) => set("formula", e.target.value)}
            />
            <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
              {others.map(({ key, label }) => (
                <button
                  key={key}
                  type="button"
                  title={label}
                  className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:text-foreground"
                  onClick={() => set("formula", `${f.formula.trimEnd()} ${key}`.trimStart())}
                >
                  {key}
                </button>
              ))}
            </div>
          </Field>
        ) : (
          <>
            <Field id={`${id}-address`} label={s.register}>
              <Input
                id={`${id}-address`}
                inputMode="numeric"
                className="font-mono"
                disabled={f.unknown}
                aria-invalid={f.address !== "" && wrong.has("address")}
                value={f.unknown ? "" : f.address}
                onChange={(e) => set("address", e.target.value)}
              />
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={f.unknown} onCheckedChange={(v) => set("unknown", v === true)} /> {s.addressUnknown}
              </label>
            </Field>
            <Field id={`${id}-fc`} label={s.function} hint={f.unknown ? s.addressUnknownHint : undefined}>
              <Select value={String(f.functionCode)} onValueChange={(v) => set("functionCode", Number(v) as 3 | 4)}>
                <SelectTrigger id={`${id}-fc`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="3">03 · {s.holding}</SelectItem>
                  <SelectItem value="4">04 · {s.input}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field id={`${id}-type`} label={s.type}>
              <Select value={f.type} onValueChange={(v) => set("type", v as RegisterType)}>
                <SelectTrigger id={`${id}-type`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {type}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field id={`${id}-order`} label={s.wordOrder}>
              <Select value={f.lowFirst ? "low" : "high"} disabled={!isWide(f.type)} onValueChange={(v) => set("lowFirst", v === "low")}>
                <SelectTrigger id={`${id}-order`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="high">ABCD · {s.highFirst}</SelectItem>
                  <SelectItem value="low">CDAB · {s.lowFirst}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field id={`${id}-scale`} label={s.scale} hint={s.scaleHint}>
              <Input id={`${id}-scale`} inputMode="decimal" className="font-mono" aria-invalid={wrong.has("scale")} value={f.scale} onChange={(e) => set("scale", e.target.value)} />
            </Field>
            <Field id={`${id}-offset`} label={s.offset}>
              <Input id={`${id}-offset`} inputMode="decimal" className="font-mono" aria-invalid={wrong.has("offset")} value={f.offset} onChange={(e) => set("offset", e.target.value)} />
            </Field>
          </>
        )}

        <div className="col-span-2 grid grid-cols-3 gap-3">
          <Field id={`${id}-unit`} label={s.unit}>
            <Input id={`${id}-unit`} value={f.unit} maxLength={16} onChange={(e) => set("unit", e.target.value)} />
          </Field>
          <Field id={`${id}-min`} label={s.lowest}>
            <Input id={`${id}-min`} inputMode="decimal" className="font-mono" aria-invalid={wrong.has("min")} value={f.min} onChange={(e) => set("min", e.target.value)} />
          </Field>
          <Field id={`${id}-max`} label={s.highest}>
            <Input id={`${id}-max`} inputMode="decimal" className="font-mono" aria-invalid={wrong.has("max")} value={f.max} onChange={(e) => set("max", e.target.value)} />
          </Field>
          <p className="col-span-3 -mt-1 text-xs text-muted-foreground">{s.limitsHint}</p>
        </div>

        {formula ? null : (
          <label className="col-span-2 flex items-start gap-2 text-sm">
            <Checkbox className="mt-0.5" checked={f.helper} onCheckedChange={(v) => set("helper", v === true)} />
            <span>
              {s.helper} <span className="block text-xs text-muted-foreground">{s.helperHint}</span>
            </span>
          </label>
        )}
        {f.helper ? null : (
          <Field id={`${id}-meaning`} label={s.meaning} hint={f.meaning === "amount" ? undefined : s.statesHint} wide>
            <Select value={f.meaning} onValueChange={(v) => set("meaning", v)}>
              <SelectTrigger id={`${id}-meaning`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="amount">{s.meaningAmount}</SelectItem>
                <SelectItem value="one">{s.meaningOne}</SelectItem>
                <SelectItem value="bits">{s.meaningBits}</SelectItem>
              </SelectContent>
            </Select>
            {f.meaning === "amount" ? null : (
              <Textarea
                aria-label={s.meaning}
                className="max-h-64 min-h-32 overflow-y-auto font-mono text-xs"
                placeholder={s.statesExample}
                value={f.list}
                spellCheck={false}
                onChange={(e) => set("list", e.target.value)}
              />
            )}
          </Field>
        )}
      </fieldset>
      {problem ? (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {problem}
        </p>
      ) : null}
    </FormDialog>
  );
}
