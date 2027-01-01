// Energy reports: what a site took, gave and used, by its own calendar; the
// files they are sent in, read back; and schedules that leave out no period.
import { readFileSync } from "node:fs";
import ExcelJS from "exceljs";
import { PDFDocument, PDFPage } from "pdf-lib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { keyFigures, reportRows, reportTables, type Cell, type EnergyReport, type ReportTable } from "@contracts/energy-report";
import { startOfDay } from "@contracts/tz";
import { reportSchedules, sites } from "@db/schema";
import type { InsertReportSchedule, Meter, User } from "@db/schema";
import type { sendMail as SendMail } from "../api/lib/mailer";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { samplesOf, WORKDAY } from "./helpers/factory";
import { addGateway, addMeter, addSite } from "./helpers/plant";
import { addOrg, addUser, as } from "./helpers/tenants";

type Mail = Parameters<typeof SendMail>[0];
const post = vi.hoisted(() => ({ mails: [] as Mail[], fails: null as Error | null }));
vi.mock("../api/lib/mailer", async (original) => ({
  ...(await original<object>()),
  sendMail: async (mail: Mail) => {
    if (post.fails) throw post.fails;
    post.mails.push(mail);
    return { transport: "smtp", detail: "" };
  },
}));

const SKOPJE = "Europe/Skopje";
const values = (t: ReportTable, row: Cell[] | null) => Object.fromEntries(t.columns.map((c, i) => [c.name, row?.[i].value]));

describe.skipIf(!MYSQL_TEST_URL)("energy reports", () => {
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let drop: () => Promise<void>;
  let energyReport: (typeof import("../api/reports/energy"))["energyReport"];
  let reportFile: (typeof import("../api/reports/files"))["reportFile"];
  let scheduler: typeof import("../api/reports/scheduler");
  let mailer: typeof import("../api/lib/mailer");
  let org: number;
  let engineer: User;
  /** The factory, in Skopje. */
  let factory: number;
  let grid: Meter;
  let inverter: Meter;
  let battery: Meter;
  let other: { org: number; site: number; engineer: User };

  beforeAll(async () => {
    vi.stubEnv("TELEMETRY_STORE", "mysql");
    ({ drop } = await createTestDatabase("reports"));
    db = (await import("../api/queries/connection")).getDb();
    ({ energyReport } = await import("../api/reports/energy"));
    ({ reportFile } = await import("../api/reports/files"));
    scheduler = await import("../api/reports/scheduler");
    mailer = await import("../api/lib/mailer");
    const store = (await import("../api/telemetry")).getTelemetryStore();
    const { summarise } = await import("../api/telemetry/summary");

    org = await addOrg(db, "Фабрика");
    engineer = await addUser(db, org, "engineer");
    factory = await addSite(db, SKOPJE, org);
    await db.update(sites).set({ name: "Погон Исток" }).where(eq(sites.id, factory));
    const gateway = await addGateway(db, "json", factory, org);
    grid = await addMeter(db, gateway, "PEM3000", { name: "Главно броило" });
    await addMeter(db, gateway, "PEM3000", { name: "Хала 2" });
    inverter = await addMeter(db, gateway, "INV", { name: "Кров", deviceType: "inverter" });
    battery = await addMeter(db, gateway, "BAT", { name: "Батерија", deviceType: "bess" });
    await addMeter(db, gateway, "BAT", { name: "Низа 1", deviceType: "bess", partOfId: battery.id });
    await addMeter(db, gateway, "WS", { name: "Сонце", deviceType: "weather" });
    await db.update(sites).set({ gridMeterId: grid.id }).where(eq(sites.id, factory));
    // Three days, the middle one of 25 hours; and the last ones of the year.
    for (const [from, to] of [["2026-10-24", "2026-10-27"], ["2026-12-28", "2026-12-31"]] as const) {
      await store.saveSummaries(summarise(samplesOf({ grid: grid.id, inverter: inverter.id, battery: battery.id }, WORKDAY, SKOPJE, from, to)));
    }
    const there = await addOrg(db, "Друга фирма");
    const site = await addSite(db, "America/New_York", there);
    await db.update(sites).set({ name: "Storehouse" }).where(eq(sites.id, site));
    other = { org: there, site, engineer: await addUser(db, there, "engineer") };
    const far = await addGateway(db, "json", site, there);
    const [one, two] = [await addMeter(db, far, "PEM3000", { name: "One" }), await addMeter(db, far, "PEM3000", { name: "Two" })];
    const t = startOfDay("America/New_York", "2026-10-25");
    await store.saveSummaries(
      [one, two].flatMap((m, k) =>
        Array.from({ length: 97 }, (_, i) => ({
          meterId: m.id, start: t + i * 900_000, minutes: 15, samples: 1,
          counters: { energyImportKwh: [[0, i * (k + 1)]] as Array<[number, number]> }, stats: { activePowerKw: [4, 4, 4] as [number, number, number] },
        })),
      ),
    );
    await store.saveProgress({ from: null, to: Date.parse("2027-01-01T00:00:00Z") });
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await drop();
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2027-01-01T12:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    post.mails = [];
    post.fails = null;
  });

  const asked = { from: "2026-10-24", to: "2026-10-26", by: "day" as const, timezone: "UTC" };
  const kwh = (e: { kwh: number | null } | null | undefined) => e?.kwh;

  describe("of a site", () => {
    it("say what it used, by its own days, also by one of 25 hours", async () => {
      const r = await energyReport({ ...asked, about: { siteId: factory } });
      expect(r).toMatchObject({ about: "site", name: "Погон Исток", timezone: SKOPJE, times: ["2026-10-24", "2026-10-25", "2026-10-26"], withoutGridMeter: [], together: null });
      const [{ times, total }] = r.sites;
      // 60 kW all day and 75 for a quarter of an hour; the night hour comes twice.
      expect(times.map((t) => kwh(t.used))).toEqual([1443.75, 1503.75, 1443.75]);
      expect(times.map((t) => kwh(t.energies.importKwh))).toEqual([1133.75, 1193.75, 1133.75]);
      for (const t of times) {
        expect([kwh(t.energies.exportKwh), kwh(t.energies.producedKwh), kwh(t.energies.chargedKwh), kwh(t.energies.dischargedKwh)]).toEqual([80, 400, 100, 90]);
        expect(t.used!.quality).toBe("measured");
        expect(t.ownUse).toBe(0.8);
      }
      expect(times[0].selfSufficiency).toBe(Number(((1443.75 - 1133.75) / 1443.75).toFixed(3)));
      expect(times.map((t) => t.peak)).toEqual(["2026-10-24", "2026-10-25", "2026-10-26"].map((d) => ({ kw: 75, at: `${d}T07:15` })));
      expect(total).toMatchObject({ used: { kwh: 4391.25, quality: "measured", restart: false }, ownUse: 0.8, peak: { kw: 75, at: "2026-10-24T07:15" } });
    });

    it("list every device, those that are parts of others too", async () => {
      const { devices } = await energyReport({ ...asked, about: { siteId: factory } });
      const of = (name: string) => devices.find((d) => d.name === name)!;
      expect(devices.map((d) => d.name).sort()).toEqual(["Батерија", "Главно броило", "Кров", "Низа 1", "Сонце", "Хала 2"].sort());
      expect(of("Низа 1")).toMatchObject({ partOf: "Батерија", deviceType: "bess" });
      expect(of("Хала 2").total).toEqual({ energies: {}, peak: null, powerFactor: null, coverage: 0 });
      expect(of("Главно броило").times.map((t) => t.coverage)).toEqual([1, 1, 1]);
      expect(of("Главно броило").total.powerFactor).toBe(0.9);
      expect(of("Кров").total.energies).toEqual({ producedKwh: { kwh: 1200, quality: "measured", restart: false } });
      expect(of("Кров").total.peak).toEqual({ kw: 100, at: "2026-10-24T10:00" });
    });

    it("have months of its own calendar", async () => {
      const r = await energyReport({ ...asked, about: { siteId: factory }, from: "2026-10-01", to: "2026-12-31", by: "month" });
      expect(r.times).toEqual(["2026-10", "2026-11", "2026-12"]);
      const [{ times }] = r.sites;
      expect(kwh(times[0].energies.producedKwh)).toBe(1200);
      // Nobody knows when in the two months between it took what it took then.
      expect(times[1].energies.importKwh!.quality).toBe("estimated");
      expect(r.devices.find((d) => d.id === grid.id)!.times.map((t) => t.coverage)).toEqual([expect.closeTo(73 / 745, 3), 0, expect.closeTo(3 / 31, 2)]);
    });

    it("do not say what it used while nobody has said which meter is at the grid", async () => {
      const r = await energyReport({ ...asked, about: { siteId: other.site } });
      expect(r.withoutGridMeter).toEqual(["Storehouse"]);
      expect(r.sites[0].total).toEqual({ energies: {}, used: null, ownUse: null, selfSufficiency: null, peak: null });
      expect(r.devices.map((d) => kwh(d.times[1].energies.importKwh))).toEqual([96, 192]);
    });

    it("leave out what is still to come, and refuse what makes no sense", async () => {
      expect(await energyReport({ ...asked, about: { siteId: factory }, from: "2026-12-30", to: "2027-01-31" })).toMatchObject({ to: "2027-01-01", times: ["2026-12-30", "2026-12-31", "2027-01-01"] });
      await expect(energyReport({ ...asked, about: { siteId: factory }, from: "2027-01-02", to: "2027-01-31" })).rejects.toThrow("would begin in the future");
      await expect(energyReport({ ...asked, about: "all", from: "2000-01-01" })).rejects.toThrow("too much for one report");
      // A new day has begun there already.
      vi.setSystemTime(Date.parse("2026-12-31T23:30:00Z"));
      expect((await energyReport({ ...asked, about: { siteId: factory }, from: "2026-12-30", to: "2027-01-31" })).to).toBe("2027-01-01");
      expect((await energyReport({ ...asked, about: { siteId: other.site }, from: "2026-12-30", to: "2027-01-31" })).to).toBe("2026-12-31");
    });

    it("are there also of one that has nothing yet", async () => {
      const empty = await addSite(db, "UTC", org);
      const r = await energyReport({ ...asked, about: { siteId: empty } });
      expect(r).toMatchObject({ name: "Plant", sites: [], devices: [], times: ["2026-10-24", "2026-10-25", "2026-10-26"] });
      for (const format of ["xlsx", "pdf"] as const) expect((await reportFile(r, format, { lang: "en", timezone: "UTC" })).content.length).toBeGreaterThan(1000);
      await db.delete(sites).where(eq(sites.id, empty));
    });
  });

  describe("of all sites", () => {
    it("hold those of one organisation, each by its own days", async () => {
      const mine = await energyReport({ ...asked, about: "all", orgId: org });
      expect(mine).toMatchObject({ about: "all", name: null, timezone: SKOPJE, together: null });
      expect(mine.devices.every((d) => d.site === "Погон Исток")).toBe(true);

      const all = await energyReport({ ...asked, about: "all" });
      expect(all.timezone).toBeNull();
      expect(all.sites.map((s) => s.name).sort()).toEqual(["Storehouse", "Погон Исток"]);
      expect(kwh(all.together!.total.energies.importKwh)).toBe(3461.25); // of the one where it is known
      expect(all.together!.total.used).toBeNull();
      expect(kwh(all.devices.find((d) => d.name === "One")!.times[1].energies.importKwh)).toBe(96);
    });

    it("are asked for by people who see only their own", async () => {
      const own = await as(engineer);
      const r = await own.reports.energy({ ...asked });
      expect(new Set(r.devices.map((d) => d.site))).toEqual(new Set(["Погон Исток"]));
      await expect(own.reports.energy({ ...asked, siteId: other.site })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(own.reports.energy({ ...asked, meterId: 999_999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(own.reports.energy({ ...asked, from: "2026-13-01" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(own.reports.energy({ ...asked, from: "2026-10-27" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(own.reports.energy({ ...asked, timezone: "Nowhere" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const file = await own.reports.file({ report: { ...asked, meterId: grid.id, by: "month" }, format: "xlsx", language: "mk" });
      expect(file.name).toBe("Извештај за енергија Главно броило 2026-10-24 2026-10-26.xlsx");
    });
  });

  describe("as tables", () => {
    it("have a column for what there is, a row for each time, and the sum", async () => {
      const r = await energyReport({ ...asked, about: { siteId: factory } });
      const [site, devices, ...each] = reportTables(r);
      expect(site.columns.map((c) => c.name)).toEqual([
        "Day", "From the grid", "To the grid", "Produced", "Charged", "Discharged", "Used", "Own use", "Self-sufficiency", "Peak", "Peak at",
      ]);
      expect(site.rows).toHaveLength(3);
      expect(values(site, site.rows[1])).toMatchObject({ Day: "2026-10-25", Used: 1503.75, "Peak at": "2026-10-25T07:15" });
      expect(values(site, site.total)).toMatchObject({ Used: 4391.25, "Own use": 0.8 });
      expect(devices.columns.map((c) => c.name)).toEqual(["Device", "Kind", "Part of", "From the grid", "To the grid", "Produced", "Charged", "Discharged", "Peak", "Peak at", "Power factor", "Time with data"]);
      // Those that have said nothing are only in the list.
      expect(devices.rows.map((row) => row[0].value)).toEqual(r.devices.map((d) => d.name));
      expect(each.map((t) => t.of)).toEqual(["Батерија", "Главно броило", "Кров"]);
      expect(keyFigures(r).map((f) => [f.column.name, f.cell.value]).slice(0, 2)).toEqual([["From the grid", 3461.25], ["To the grid", 240]]);
      expect(reportRows(r).rows).toHaveLength(6 * 3);
      // Of a single day there is no sum.
      const [one] = reportTables(await energyReport({ ...asked, about: { meterId: grid.id }, to: asked.from }));
      expect([one.rows.length, one.total, one.of]).toEqual([1, null, "Главно броило"]);
    });
  });

  describe("as files", () => {
    /** Everything that can be in one: a gap, a restart, a site without a grid meter. */
    const full = async (by: "day" | "month" = "day"): Promise<EnergyReport> => {
      const r = await energyReport({ ...asked, about: "all", by });
      r.devices[0].times[0].energies.importKwh = { kwh: 1, quality: "estimated", restart: true };
      r.devices[0].times[0].energies.exportKwh = { kwh: 1, quality: "estimated", restart: false };
      r.devices[0].total = r.devices[0].times[0];
      r.sites[0].total = { ...r.sites[0].total, used: { kwh: 1, quality: "estimated", restart: false } };
      return r;
    };
    const open = async (content: Buffer) => {
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(content as never);
      return book;
    };

    it("for Excel have numbers and dates that can be reckoned with", async () => {
      const r = await energyReport({ ...asked, about: { siteId: factory } });
      const { name, content } = await reportFile(r, "xlsx", { lang: "mk", timezone: SKOPJE, title: "Неделен: погон/исток" });
      expect(name).toBe("Неделен- погон-исток Погон Исток 2026-10-24 2026-10-26.xlsx");
      const book = await open(content);
      expect(book.worksheets.map((s) => s.name)).toEqual(["Извештај за енергија", "Податоци"]);
      const [sheet, data] = book.worksheets;
      expect(sheet.getCell("A1").value).toBe("Неделен: погон/исток");
      expect(sheet.getCell("A2").value).toBe("Погон Исток, 24.10.2026 – 26.10.2026");
      expect(sheet.getCell("A3").value).toBe("Временска зона: Europe/Skopje · Изработен на 01.01.2027 13:00 (Europe/Skopje)");
      const first = sheet.getRow(7);
      expect(sheet.getRow(6).values).toEqual([
        undefined, "Ден", "Од мрежата (kWh)", "Во мрежата (kWh)", "Произведено (kWh)", "Наполнето (kWh)", "Испразнето (kWh)", "Потрошено (kWh)",
        "Сопствена употреба (%)", "Самодоволност (%)", "Врвна моќност (kW)", "Кога",
      ]);
      expect(first.getCell(1).value).toEqual(new Date("2026-10-24T00:00:00Z"));
      expect(first.getCell(1).numFmt).toBe("dd.mm.yyyy");
      expect([first.getCell(2).value, first.getCell(8).value]).toEqual([1133.75, 0.8]);
      expect(first.getCell(8).numFmt).toBe("0%");
      expect(first.getCell(11).value).toEqual(new Date("2026-10-24T07:15:00Z"));
      expect(sheet.getRow(10).getCell(1).value).toBe("Вкупно");
      expect(sheet.getRow(10).getCell(2).value).toBe(3461.25);
      expect(data.rowCount).toBe(1 + 6 * 3);
      expect(data.getRow(2).getCell(3).value).toBe("Батерија"); // the kind, translated
    });

    it("are in the language asked for, to the last word", async () => {
      const drawn: string[] = [];
      const { drawText } = PDFPage.prototype;
      vi.spyOn(PDFPage.prototype, "drawText").mockImplementation(function (this: PDFPage, text, options) {
        drawn.push(text);
        return drawText.call(this, text, options);
      });
      const said: string[] = [];
      for (const r of [await full(), await full("month"), await energyReport({ ...asked, about: { siteId: factory } }), await energyReport({ ...asked, about: { meterId: grid.id }, by: "month" })]) {
        for (const device of r.devices) for (const key of ["name", "site"] as const) device[key] &&= "Х";
        for (const s of r.sites) s.name = "Х";
        r.withoutGridMeter = r.withoutGridMeter.map(() => "Х");
        const book = await open((await reportFile(r, "xlsx", { lang: "mk", timezone: "UTC" })).content);
        for (const sheet of book.worksheets) {
          said.push(sheet.name);
          sheet.eachRow((row) => row.eachCell((cell) => typeof cell.value === "string" && said.push(cell.value)));
        }
        const pdf = await PDFDocument.load((await reportFile(r, "pdf", { lang: "mk", timezone: "UTC" })).content);
        expect(pdf.getTitle()).toMatch(/^Извештај за енергија – /);
        expect(pdf.getPageCount()).toBeGreaterThan(0);
      }
      const all = [...new Set([...said, ...drawn])];
      expect(all.filter((t) => /[A-Za-z]{2,}/.test(t.replace(/\b(kWh|kW|UTC|Europe\/Skopje)\b/g, "")))).toEqual([]);
      for (const text of ["≈ Приближно: за дел од времето нема читања", "† Броилото почнало одново: друго броило или избришана меморија"]) expect(all).toContain(text);
      expect(all.some((t) => /^Страница 1 од \d+$/.test(t))).toBe(true);
      expect(all.some((t) => t.startsWith("Не е избрано кое броило е на приклучокот на: Х"))).toBe(true);
    });

    it("have a translation for what is said, and for nothing else", () => {
      const keys = [...readFileSync("contracts/report-texts.ts", "utf8").matchAll(/^ {2}(?:"([^"]+)"|(\w+)): "/gm)].map((m) => m[1] ?? m[2]);
      expect(keys.length).toBeGreaterThan(30);
      const code = ["contracts/energy-report.ts", "contracts/devices.ts", "api/reports/files.ts", "api/reports/scheduler.ts"].map((f) => readFileSync(f, "utf8")).join("\n");
      expect(keys.filter((k) => !code.includes(`"${k}"`))).toEqual([]);
    });
  });

  describe("by schedule", () => {
    const plan = (over: Partial<InsertReportSchedule> = {}): InsertReportSchedule => ({
      name: "Фабрика", frequency: "daily", format: "pdf", recipients: ["r@test.invalid"], hourLocal: 7, siteId: factory, orgId: org, language: "mk", ...over,
    });
    const add = async (over: Partial<InsertReportSchedule> = {}) => {
      const [{ id }] = await db.insert(reportSchedules).values(plan(over)).$returningId();
      return id;
    };
    const row = async (id: number) => (await db.select().from(reportSchedules).where(eq(reportSchedules.id, id)))[0];
    const tick = async (iso: string) => {
      vi.setSystemTime(Date.parse(iso));
      await scheduler.reportTick();
    };
    const sent = () => post.mails.splice(0).map((m) => m.subject.split(" – ").slice(1).join(" – "));
    beforeEach(async () => {
      await db.delete(reportSchedules);
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    it("come every day, week and month, each period once", async () => {
      vi.setSystemTime(Date.parse("2026-11-10T12:00:00Z"));
      const own = await as(engineer);
      const common = { format: "xlsx" as const, recipients: ["r@test.invalid"], hourLocal: 7, siteId: factory, language: "mk" as const };
      for (const frequency of ["daily", "weekly", "monthly"] as const) await own.reports.schedules.create({ ...common, name: frequency, frequency });
      const got: Record<string, string[]> = { daily: [], weekly: [], monthly: [] };
      const hours = new Set<string>();
      // Every two hours and a bit, for more than two months.
      for (let at = Date.parse("2026-11-10T12:00:00Z"); at < Date.parse("2027-01-15T12:00:00Z"); at += 7_900_000) {
        vi.setSystemTime(at);
        await scheduler.reportTick();
        for (const m of post.mails.splice(0)) {
          const [name, ...period] = m.subject.split(" – ");
          got[name].push(period.join(" – "));
          hours.add(new Date(at).toISOString().slice(11, 13));
        }
      }
      expect(got.daily).toHaveLength(66);
      expect(got.daily.slice(0, 3)).toEqual(["10.11.2026", "11.11.2026", "12.11.2026"]);
      expect(new Set(got.daily).size).toBe(66);
      expect(got.daily.at(-1)).toBe("14.01.2027");
      expect(got.weekly).toEqual(["09.11", "16.11", "23.11", "30.11", "07.12", "14.12", "21.12", "28.12", "04.01"].map((_, i) => {
        const monday = new Date(Date.UTC(2026, 10, 9 + 7 * i));
        const date = (d: Date) => d.toISOString().slice(0, 10).split("-").reverse().join(".");
        return `${date(monday)} – ${date(new Date(monday.getTime() + 6 * 86_400_000))}`;
      }));
      expect(got.monthly).toEqual(["01.11.2026 – 30.11.2026", "01.12.2026 – 31.12.2026"]);
      expect([...hours].sort()).toEqual(["06", "07", "08"]); // at seven there, or soon after
    }, 60_000);

    it("come later when the platform was not running, but only the last one", async () => {
      const id = await add({ reportedUntil: "2026-12-28" });
      await tick("2026-12-31T15:00:00Z");
      expect(sent()).toEqual(["30.12.2026"]);
      expect(await row(id)).toMatchObject({ reportedUntil: "2026-12-31", lastError: null });
      await tick("2027-01-01T05:59:00Z");
      expect(sent()).toEqual([]);
      await tick("2027-01-01T06:00:00Z");
      expect(sent()).toEqual(["31.12.2026"]);
    });

    it("are tried again when the mail server does not take them, and say why", async () => {
      const id = await add({ reportedUntil: "2026-12-30", language: "en" });
      post.fails = new mailer.MailFailedError("421 try later");
      await tick("2026-12-31T08:00:00Z");
      expect(await row(id)).toMatchObject({ reportedUntil: "2026-12-30", lastError: "the mail server did not take it: 421 try later", lastRunAt: new Date("2026-12-31T08:00:00Z") });
      post.fails = null;
      await tick("2026-12-31T08:20:00Z");
      expect(sent()).toEqual([]); // not yet
      await tick("2026-12-31T08:30:00Z");
      expect(sent()).toEqual(["2026-12-30"]);
      expect(await row(id)).toMatchObject({ reportedUntil: "2026-12-31", lastError: null });
      post.fails = new mailer.MailNotConfiguredError();
      await tick("2027-01-01T08:00:00Z");
      expect((await row(id)).lastError).toBe("email is not set up on this server");
      // The day after there is another one to send.
      post.fails = null;
      await tick("2027-01-02T08:00:00Z");
      expect(sent()).toEqual(["2027-01-01"]);
    });

    it("do not hold each other up", async () => {
      const [broken, fine] = [await add({ name: "Broken", reportedUntil: "2026-12-30", siteId: null, timezone: "Nowhere" }), await add({ name: "Fine", reportedUntil: "2026-12-30" })];
      await tick("2026-12-31T08:00:00Z");
      expect((await row(fine)).lastError).toBeNull();
      expect(post.mails.map((m) => m.subject)).toEqual(["Fine – 30.12.2026"]);
      expect((await row(broken)).lastError).toBe("the report could not be made");
    });

    it("are not sent while they are switched off, nor afterwards for that time", async () => {
      const own = await as(engineer);
      vi.setSystemTime(Date.parse("2026-12-20T12:00:00Z"));
      const { id } = await own.reports.schedules.create({ name: "x", frequency: "daily", format: "pdf", recipients: ["r@test.invalid"], hourLocal: 7, siteId: factory });
      await own.reports.schedules.update({ id, patch: { enabled: false } });
      expect(await row(id)).toMatchObject({ siteId: factory, language: "en", enabled: false });
      await tick("2026-12-25T12:00:00Z");
      await own.reports.schedules.update({ id, patch: { enabled: true } });
      await tick("2026-12-25T13:00:00Z");
      expect(sent()).toEqual([]);
      await tick("2026-12-26T12:00:00Z");
      expect(sent()).toEqual(["2026-12-25"]);
      // Another name or hour of the same day does not send it a second time.
      await own.reports.schedules.update({ id, patch: { name: "y", hourLocal: 14 } });
      await tick("2026-12-26T14:00:00Z");
      expect(sent()).toEqual([]);
    });

    it("go on as before when one is sent by hand", async () => {
      const id = await add({ frequency: "weekly", reportedUntil: "2026-12-28", hourLocal: 7 });
      const before = await row(id);
      const operator = await as(await addUser(db, org, "operator"));
      expect(await operator.reports.schedules.runNow({ id })).toEqual({
        file: "Фабрика Погон Исток 2026-12-28 2027-01-01.pdf", from: "2026-12-28", to: "2027-01-01", recipients: 1, transport: "smtp",
      });
      expect(post.mails).toHaveLength(1);
      expect(post.mails[0].text).toMatch(/^Фабрика\nПогон Исток, 28\.12\.2026 – 01\.01\.2027\n\nОд мрежата: .*kWh\n/);
      expect(post.mails[0].text).toContain("Деталите се во прикачената датотека.");
      expect(await row(id)).toEqual(before);
      post.fails = new mailer.MailNotConfiguredError();
      await expect(operator.reports.schedules.runNow({ id })).rejects.toThrow("The report was made, but not sent: email is not set up on this server");
    });
  });
});
