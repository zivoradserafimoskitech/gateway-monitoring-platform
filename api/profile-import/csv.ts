// Wave 5 / T2: CSV import/export for device profiles.
//
// Vendor manuals publish register maps as tables; this module turns a CSV of
// that table into a validated registerMap + controllable whitelist pair —
// adding a vendor becomes a data-entry task, not a code change.
//
// Canonical CSV shape (export writes exactly this header):
//   key,address,fc,type,scale,unit,writable,min,max,description,
//   wordSwap,valueOffset,strideFirstUnit,stride,helper,formula,states
//
// - `fc` is 3|4 for read rows, 6|16 for write-only rows. A writable row with
//   fc 3 is a holding register that is BOTH readable and writable: it lands in
//   registerMap (fc 3) AND in the controllable whitelist (written via FC6, or
//   FC16 when the value takes two registers). When a value is written
//   somewhere else than it is read, its key has two rows.
// - The others are optional. `wordSwap`, `valueOffset`, `strideFirstUnit` and
//   `stride`: 32-bit values with the low word first, an offset added after
//   scaling, and the address step between equal units. `helper`: read only for a
//   formula. `states`: what the numbers mean, one to a line as in
//   contracts/state-list.ts, after a line "bits" when each bit is for itself.
// - A row with a `formula` is a value that is worked out from the rows above it
//   (contracts/formula.ts). It has no address, fc, type and scale.
// - The address "unknown" is that of a value whose register is not known. It is
//   taken from JSON messages, and not read.
// - `scale` means value = raw × scale (same as RegisterDef.scale). The
//   controllable whitelist stores the INVERSE (register value = setpoint ×
//   ControllableDef.scale), so export divides and import inverts — round-trip
//   is scale-exact within float precision.
// - min/max on writable rows are NAMEPLATE limits (constraint #4), never the
//   register's theoretical range — both are REQUIRED on writable rows.
import { parseCsvText } from "@contracts/csv";
import { METRIC_KEY_RE } from "@contracts/metric-names";
import type { RegisterDef, RegisterType } from "@contracts/modbus";
import { checkReads, ProfileError, type DerivedDef, type Reads, type StateDef, type States } from "@contracts/profiles";
import { asStateList, readStateList } from "@contracts/state-list";
import { controllableProblem, setpointType, type ControllableDef, type ControllableMap } from "../control/encode";

export const CANONICAL_COLUMNS = [
  "key",
  "address",
  "fc",
  "type",
  "scale",
  "unit",
  "writable",
  "min",
  "max",
  "description",
  "wordSwap",
  "valueOffset", // not "offset", which in vendor tables is often an address
  "strideFirstUnit",
  "stride",
  "helper",
  "formula",
  "states",
] as const;
export type CanonicalColumn = (typeof CANONICAL_COLUMNS)[number];

// Vendor spreadsheets rarely use our exact headers. Synonyms are matched after
// normalising (lowercase, strip spaces/underscores/dashes/dots).
const HEADER_SYNONYMS: Record<CanonicalColumn, string[]> = {
  key: ["key", "name", "metric", "field", "signal", "parameter", "tag"],
  address: ["address", "addr", "register", "reg", "registeraddress", "startaddress", "regno", "registerno"],
  fc: ["fc", "function", "functioncode", "funccode", "fccode"],
  type: ["type", "datatype", "format", "wordtype", "valuetype"],
  scale: ["scale", "scalefactor", "factor", "multiplier", "gain", "resolution"],
  unit: ["unit", "units", "uom", "unitofmeasure"],
  writable: ["writable", "writeable", "write", "rw", "access", "mode"],
  min: ["min", "minimum", "minvalue", "low", "lowerlimit", "rangemin"],
  max: ["max", "maximum", "maxvalue", "high", "upperlimit", "rangemax"],
  description: ["description", "desc", "label", "comment", "comments", "notes", "note", "text"],
  wordSwap: ["wordswap", "swap", "wordorder", "byteorder", "endian", "endianness"],
  valueOffset: ["valueoffset", "bias"],
  strideFirstUnit: ["stridefirstunit"],
  stride: ["stride", "addressstride"],
  helper: ["helper", "helperonly"],
  formula: ["formula", "calculation"],
  states: ["states", "enum", "enumeration", "valuemap"],
};

// Columns a usable map cannot do without. The others may be absent (empty
// cells then apply: unit="", writable=false, no bounds, no word swap).
const REQUIRED_COLUMNS: CanonicalColumn[] = ["key", "address", "fc", "type", "scale"];
export const isNeeded = (column: CanonicalColumn): boolean => REQUIRED_COLUMNS.includes(column);

export type ColumnMapping = Partial<Record<CanonicalColumn, string>>;

export interface CsvRegisterRow {
  row: number; // 1-based CSV line number (header line = 1)
  key: string;
  address: number;
  fc: 3 | 4 | 6 | 16;
  type: RegisterType;
  scale: number;
  unit: string;
  writable: boolean;
  min?: number;
  max?: number;
  description: string;
  wordSwap?: boolean;
  offset?: number;
  addressStride?: { firstUnit: number; stride: number };
  helper?: boolean;
  noAddress?: boolean;
  states?: StateDef;
}

/** A value that is worked out. */
export interface CsvDerivedRow extends DerivedDef {
  row: number;
  states?: StateDef;
}

export interface ImportError {
  row: number; // 0 = about the whole file
  message: string;
}
const wrong = (message: string, row = 0): ImportError => ({ row, message });

function normalizeHeader(h: string): string {
  return h.toLowerCase().replace(/[\s_\-./()]+/g, "");
}

/** Auto-detect a canonical-column → spreadsheet-header mapping. */
export function detectColumnMapping(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  const used = new Set<string>();
  for (const col of CANONICAL_COLUMNS) {
    const wanted = new Set([col, ...HEADER_SYNONYMS[col]].map(normalizeHeader));
    for (const h of headers) {
      if (used.has(h)) continue;
      if (wanted.has(normalizeHeader(h))) {
        mapping[col] = h;
        used.add(h);
        break;
      }
    }
  }
  return mapping;
}

const TYPE_SYNONYMS: Record<string, RegisterType> = {
  u16: "u16",
  uint16: "u16",
  uint: "u16",
  word: "u16",
  unsigned16: "u16",
  i16: "i16",
  int16: "i16",
  int: "i16",
  short: "i16",
  signed16: "i16",
  u32: "u32",
  uint32: "u32",
  dword: "u32",
  unsigned32: "u32",
  i32: "i32",
  int32: "i32",
  long: "i32",
  signed32: "i32",
  float32: "float32",
  float: "float32",
  f32: "float32",
  real: "float32",
  ieee754: "float32",
};

const WRITABLE_TRUE = new Set(["true", "yes", "y", "1", "w", "rw", "write", "writable", "readwrite"]);
const WRITABLE_FALSE = new Set(["", "false", "no", "n", "0", "r", "ro", "read", "readonly", "read only"]);
const HELPER = new Set(["true", "yes", "y", "1", "helper"]);
const UNKNOWN = "unknown";

const SWAPPED = new Set(["true", "yes", "y", "1", "cdab", "swapped", "lowwordfirst"]);
const NOT_SWAPPED = new Set(["", "false", "no", "n", "0", "ab", "abcd", "big", "bigendian", "highwordfirst"]);

function parseFc(raw: string): 3 | 4 | 6 | 16 | null {
  const digits = raw.toLowerCase().replace(/^(fc|0x)/, "").replace(/[^0-9].*$/, "");
  const n = Number(digits);
  return n === 3 || n === 4 || n === 6 || n === 16 ? n : null;
}

function parseNum(raw: string): number | null {
  const t = raw.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export interface ParseResult {
  headers: string[];
  mapping: ColumnMapping; // resolved mapping actually used (detect + overrides)
  rows: CsvRegisterRow[];
  derived: CsvDerivedRow[];
  errors: ImportError[];
}

/**
 * Parse CSV text into typed register rows. `mapping` overrides auto-detection;
 * any canonical column not present in `mapping` is auto-detected from headers.
 * Row-level problems (bad address/type/fc/…) are collected in `errors` and the
 * offending row is skipped, so the preview shows every problem at once.
 */
export function parseProfileCsv(text: string, mapping: ColumnMapping = {}): ParseResult {
  const errors: ImportError[] = [];
  const matrix = parseCsvText(text);
  if (matrix.length < 2) {
    return { headers: matrix[0] ?? [], mapping, rows: [], derived: [], errors: [wrong("The file has no rows with registers")] };
  }
  const headers = matrix[0].map((h) => h.trim());
  const resolved: ColumnMapping = { ...detectColumnMapping(headers), ...mapping };
  const colIndex = (col: CanonicalColumn): number => {
    const h = resolved[col];
    return h === undefined ? -1 : headers.indexOf(h);
  };
  for (const col of REQUIRED_COLUMNS) {
    if (colIndex(col) === -1) {
      errors.push(wrong(`Which column is "${col}"? It has to be chosen`));
    }
  }
  if (errors.length > 0) return { headers, mapping: resolved, rows: [], derived: [], errors };

  const idx = {
    key: colIndex("key"),
    address: colIndex("address"),
    fc: colIndex("fc"),
    type: colIndex("type"),
    scale: colIndex("scale"),
    unit: colIndex("unit"),
    writable: colIndex("writable"),
    min: colIndex("min"),
    max: colIndex("max"),
    description: colIndex("description"),
    wordSwap: colIndex("wordSwap"),
    valueOffset: colIndex("valueOffset"),
    strideFirstUnit: colIndex("strideFirstUnit"),
    stride: colIndex("stride"),
    helper: colIndex("helper"),
    formula: colIndex("formula"),
    states: colIndex("states"),
  };
  const cell = (fields: string[], i: number): string => (i === -1 ? "" : (fields[i] ?? "").trim());

  const rows: CsvRegisterRow[] = [];
  const derived: CsvDerivedRow[] = [];
  matrix.slice(1).forEach((fields, n) => {
    const rowNo = n + 2; // header is line 1
    const fail = (message: string): void => void errors.push(wrong(message, rowNo));

    const key = cell(fields, idx.key);
    if (!METRIC_KEY_RE.test(key)) {
      fail(`"${key}" cannot be the key of a quantity: a letter first, then only letters, digits and _`);
      return;
    }
    const minRaw = cell(fields, idx.min);
    const maxRaw = cell(fields, idx.max);
    const min = minRaw === "" ? undefined : parseNum(minRaw);
    const max = maxRaw === "" ? undefined : parseNum(maxRaw);
    if (min === null) {
      fail(`"${minRaw}" is not a number`);
      return;
    }
    if (max === null) {
      fail(`"${maxRaw}" is not a number`);
      return;
    }
    const limits = { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
    const meaning = cell(fields, idx.states);
    let states: StateDef | undefined;
    try {
      const bits = /^bits\b/i.test(meaning);
      if (meaning !== "") states = readStateList(bits ? meaning.slice(4) : meaning, bits);
    } catch (err) {
      if (!(err instanceof ProfileError)) throw err;
      errors.push({ row: rowNo, message: err.message });
      return;
    }

    const formula = cell(fields, idx.formula);
    const addressRaw = cell(fields, idx.address);
    if (formula !== "") {
      if (addressRaw !== "") fail("Either an address or a formula, not both");
      else derived.push({ row: rowNo, key, label: cell(fields, idx.description) || key, unit: cell(fields, idx.unit), formula, ...limits, ...(states ? { states } : {}) });
      return;
    }

    const noAddress = addressRaw.toLowerCase() === UNKNOWN;
    const address = noAddress ? 0 : parseNum(addressRaw);
    if (address === null || !Number.isInteger(address) || address < 0 || address > 65535) {
      fail(`"${addressRaw}" is not the address of a register (0 to 65535)`);
      return;
    }
    const fc = parseFc(cell(fields, idx.fc));
    if (fc === null) {
      fail(`"${cell(fields, idx.fc)}" is not a function code: 3 or 4 to read, 6 or 16 to write`);
      return;
    }
    const type = TYPE_SYNONYMS[normalizeHeader(cell(fields, idx.type))];
    if (!type) {
      fail(`The type "${cell(fields, idx.type)}" is not known: float32, u32, i32, u16 or i16`);
      return;
    }
    const scale = parseNum(cell(fields, idx.scale));
    if (scale === null || scale === 0) {
      fail(`"${cell(fields, idx.scale)}" is not a scale: a number other than 0 by which the register is multiplied`);
      return;
    }
    const writableRaw = normalizeHeader(cell(fields, idx.writable));
    let writable = false;
    if (WRITABLE_TRUE.has(writableRaw)) writable = true;
    else if (!WRITABLE_FALSE.has(writableRaw)) {
      fail(`"${cell(fields, idx.writable)}" does not say whether it can be written: true or false`);
      return;
    }
    const order = normalizeHeader(cell(fields, idx.wordSwap));
    if (!SWAPPED.has(order) && !NOT_SWAPPED.has(order)) {
      fail(`The word order "${cell(fields, idx.wordSwap)}" is not supported: ABCD, or CDAB for the low word first`);
      return;
    }
    const offset = parseNum(cell(fields, idx.valueOffset));
    if (offset === null && cell(fields, idx.valueOffset) !== "") {
      fail(`"${cell(fields, idx.valueOffset)}" is not a number`);
      return;
    }
    const stride = parseNum(cell(fields, idx.stride));
    const firstUnit = parseNum(cell(fields, idx.strideFirstUnit)) ?? 1;
    if (cell(fields, idx.stride) !== "" && (stride === null || !Number.isInteger(stride) || stride < 1 || !Number.isInteger(firstUnit) || firstUnit < 1)) {
      fail("The step between units and the first unit are whole numbers from 1 up");
      return;
    }
    rows.push({
      row: rowNo,
      key,
      address,
      fc,
      type,
      scale,
      unit: cell(fields, idx.unit),
      writable,
      ...limits,
      description: cell(fields, idx.description),
      ...(SWAPPED.has(order) ? { wordSwap: true } : {}),
      ...(offset ? { offset } : {}),
      ...(stride !== null ? { addressStride: { firstUnit, stride } } : {}),
      ...(HELPER.has(normalizeHeader(cell(fields, idx.helper))) ? { helper: true } : {}),
      ...(noAddress ? { noAddress } : {}),
      ...(states ? { states } : {}),
    });
  });
  return { headers, mapping: resolved, rows, derived, errors };
}

// ─── Cross-row + safety validation ──────────────────────────────────────────
function wordsOfType(t: RegisterType): number {
  return t === "float32" || t === "u32" || t === "i32" ? 2 : 1;
}

/**
 * Validation rules for an import (applied after parse; a row with parse errors
 * is already excluded). Any error rejects the WHOLE import — a partially wrong
 * register map is worse than none.
 */
export function validateImportRows(rows: CsvRegisterRow[]): ImportError[] {
  const errors: ImportError[] = [];
  // One row that is read and one that is only written may share a key: the
  // value is then written somewhere else than it is read.
  const writeOnly = (r: CsvRegisterRow): boolean => r.writable && r.fc !== 3;
  const seen = new Map<string, CsvRegisterRow>();
  for (const r of rows) {
    const half = `${r.key} ${writeOnly(r) ? "write" : "read"}`;
    const dup = seen.get(half) ?? (r.writable ? rows.find((o) => o.key === r.key && o !== r && o.row < r.row && o.writable) : undefined);
    if (dup) {
      errors.push(wrong(`"${r.key}" is on line ${dup.row} already`, r.row));
      continue;
    }
    seen.set(half, r);

    if (r.writable) {
      if (r.fc === 4) errors.push(wrong("Registers that are read with function 4 cannot be written", r.row));
      // The control path clamps against them.
      if (r.min === undefined || r.max === undefined) {
        errors.push(wrong("What can be written needs both limits, min and max: those on the nameplate of the device, not those of the register", r.row));
      } else if (r.min < r.max) {
        if (r.noAddress) errors.push(wrong("Without an address it cannot be written", r.row));
        else if (r.offset) errors.push(wrong("A register with an offset cannot be written", r.row));
        else if (r.addressStride) errors.push(wrong("A register whose address depends on the unit cannot be written", r.row));
        const problem = controllableProblem(toControllable(r));
        if (problem) errors.push({ row: r.row, message: problem });
      }
    } else if (r.fc === 6 || r.fc === 16) {
      errors.push(wrong(`Function ${r.fc} is for writing, but the row is not marked as writable`, r.row));
    }
    if (r.min !== undefined && r.max !== undefined && r.min >= r.max) errors.push(wrong("The lowest possible value is not below the highest", r.row));
    if (r.address + wordsOfType(r.type) - 1 > 65535) errors.push(wrong("The value goes beyond the last register, 65535", r.row));
  }

  // No overlapping addresses within the same address space. Holding registers
  // (fc 3) and write targets (fc 6/16) share one space; input (fc 4) is separate.
  const space = (r: CsvRegisterRow): string => (r.fc === 4 ? "input" : "holding");
  const sorted = rows.filter((r) => !r.noAddress).sort((a, b) => a.address - b.address);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    const aEnd = a.address + wordsOfType(a.type) - 1;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j];
      if (b.address > aEnd) break;
      if (space(a) !== space(b)) continue;
      if (a.key === b.key) continue; // duplicate key already reported
      // A read row and a writable row spanning the exact same registers are the
      // same point exposed twice (e.g. a setpoint read-back key next to its
      // controllable key under a different name) — legitimate, not an overlap.
      const sameSpan = a.address === b.address && wordsOfType(a.type) === wordsOfType(b.type);
      if (sameSpan && a.writable !== b.writable) continue;
      errors.push(wrong(`Its registers overlap with those of "${a.key}" on line ${a.row}`, b.row));
    }
  }
  return errors;
}

/** All that is wrong with what was read. Row by row first; when that is all
 *  right, whether formulas and states fit what there is. */
export function importErrors({ rows, derived, errors }: Pick<ParseResult, "rows" | "derived" | "errors">): ImportError[] {
  const found = [...errors, ...validateImportRows(rows)];
  if (found.length > 0) return found;
  try {
    checkReads(rowsToProfileMaps(rows, derived).reads);
    return [];
  } catch (err) {
    if (!(err instanceof ProfileError)) throw err;
    const about = /"([^"]+)"/.exec(err.message)?.[1]; // the key it is about comes first
    return [{ row: [...rows, ...derived].filter((r) => r.key === about).at(-1)?.row ?? 0, message: err.message }];
  }
}

// ─── Rows → device_profiles maps ────────────────────────────────────────────
const invertScale = (s: number): number => Number((1 / s).toPrecision(12));

function toControllable(r: CsvRegisterRow): ControllableDef {
  return {
    address: r.address,
    // A readable register (fc 3) is written with the function its type needs.
    fc: r.fc === 6 || r.fc === 16 ? r.fc : wordsOfType(r.type) === 2 ? 16 : 6,
    min: r.min as number,
    max: r.max as number,
    scale: invertScale(r.scale),
    type: r.type,
    ...(r.wordSwap ? { wordSwap: true } : {}),
    unit: r.unit || undefined,
    description: r.description || undefined,
  };
}

/**
 * Split validated rows into what is read and the controllable whitelist (writes
 * — the exact shape executeControl enforces).
 */
export function rowsToProfileMaps(rows: CsvRegisterRow[], worked: CsvDerivedRow[] = []): { reads: Reads; controllable: ControllableMap } {
  const registerMap: RegisterDef[] = [];
  const controllable: ControllableMap = {};
  const states: States = {};
  for (const r of [...rows, ...worked]) if (r.states) states[r.key] = r.states;
  for (const r of rows) {
    if (r.writable) {
      controllable[r.key] = toControllable(r);
      // fc 6/16 write-only rows are not readable through the telemetry path.
      if (r.fc !== 3) continue;
    }
    registerMap.push({
      key: r.key,
      label: r.description || r.key,
      address: r.address,
      functionCode: r.fc as 3 | 4,
      type: r.type,
      scale: r.scale,
      unit: r.unit,
      ...(r.min !== undefined ? { min: r.min } : {}),
      ...(r.max !== undefined ? { max: r.max } : {}),
      ...(r.wordSwap ? { wordSwap: true } : {}),
      ...(r.offset ? { offset: r.offset } : {}),
      ...(r.addressStride ? { addressStride: r.addressStride } : {}),
      ...(r.helper ? { helper: true } : {}),
      ...(r.noAddress ? { noAddress: true } : {}),
    });
  }
  const derived = worked.map(({ row: _, states: _s, ...def }): DerivedDef => def);
  return { reads: { registerMap, derived, states }, controllable };
}

// ─── Export: device_profiles maps → canonical CSV text ──────────────────────
function csvEscape(s: string): string {
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const restoreScale = (s: number): number => Number((1 / s).toPrecision(12));

/** Can one row say how this key is read and how it is written? */
function sameRegister(d: RegisterDef, c: ControllableDef): boolean {
  return (
    d.functionCode === 3 &&
    d.address === c.address &&
    d.type === setpointType(c) &&
    (d.wordSwap ?? false) === (c.wordSwap ?? false) &&
    d.scale === restoreScale(c.scale ?? 1) &&
    (d.unit || "") === (c.unit || "") &&
    d.min === c.min &&
    d.max === c.max &&
    !d.offset &&
    !d.addressStride &&
    !d.noAddress &&
    (c.fc ?? 6) === (wordsOfType(d.type) === 2 ? 16 : 6)
  );
}

/**
 * Flatten a profile back to the canonical CSV: importing it gives the same
 * maps. A key that is read and written in the same register is one writable
 * fc-3 row; one that is written elsewhere has a row for each.
 */
export function profileToCsv({ registerMap, derived, states }: Reads, controllable: ControllableMap | null | undefined): string {
  const meaning = (key: string): string | undefined => {
    const def = states[key];
    return def && `${def.bits ? "bits\n" : ""}${asStateList(def)}`;
  };
  const lines: string[] = [CANONICAL_COLUMNS.join(",")];
  const emit = (row: Partial<Record<CanonicalColumn, string | number | boolean | undefined>>): void => {
    lines.push(CANONICAL_COLUMNS.map((col) => csvEscape(String(row[col] ?? ""))).join(","));
  };
  const emitted = new Set<string>();
  for (const d of registerMap) {
    const c = controllable?.[d.key];
    const both = c !== undefined && sameRegister(d, c);
    if (both) emitted.add(d.key);
    emit({
      key: d.key,
      address: d.noAddress ? UNKNOWN : d.address,
      fc: d.functionCode,
      type: d.type,
      scale: d.scale,
      unit: d.unit,
      writable: both,
      min: d.min,
      max: d.max,
      description: (both ? c.description : undefined) ?? d.label,
      wordSwap: d.wordSwap || undefined,
      valueOffset: d.offset || undefined,
      strideFirstUnit: d.addressStride?.firstUnit,
      stride: d.addressStride?.stride,
      helper: d.helper || undefined,
      states: meaning(d.key),
    });
  }
  for (const d of derived) {
    emit({ key: d.key, unit: d.unit, min: d.min, max: d.max, description: d.label, formula: d.formula, states: meaning(d.key) });
  }
  for (const [key, c] of Object.entries(controllable ?? {})) {
    if (emitted.has(key)) continue;
    const type = setpointType(c);
    emit({
      key,
      address: c.address,
      fc: c.fc ?? (wordsOfType(type) === 2 ? 16 : 6),
      type,
      scale: restoreScale(c.scale ?? 1),
      unit: c.unit,
      writable: true,
      min: c.min,
      max: c.max,
      description: c.description,
      wordSwap: c.wordSwap || undefined,
    });
  }
  return lines.join("\n") + "\n";
}
