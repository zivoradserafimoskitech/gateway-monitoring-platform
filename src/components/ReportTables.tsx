// The tables of a report, as the files have them: see contracts/energy-report.ts.
import { Fragment } from "react";
import { useI18n } from "@/i18n";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cellText, markOf, NOTES, reportTables, UNIT, type Cell, type Column, type EnergyReport, type Note, type ReportTable } from "@contracts/energy-report";
import { reportText } from "@contracts/report-texts";
import { cn } from "@/lib/utils";

const WORDS = new Set<Column["kind"]>(["text", "word", "time"]);

export function ReportTables({ report }: { report: EnergyReport }) {
  const { lang } = useI18n();
  const tables = reportTables(report);
  const notes = new Set(tables.flatMap((t) => [...t.rows, t.total ?? []].flat().flatMap((c) => c.note ?? [])));
  return (
    <div className="space-y-6">
      {tables.map((t, i) => (
        <Card key={i}>
          <CardHeader>
            <CardTitle className="text-base">{t.of ? `${t.of} – ${reportText(t.title, lang).toLowerCase()}` : reportText(t.title, lang)}</CardTitle>
          </CardHeader>
          <CardContent>
            <OneTable table={t} />
          </CardContent>
        </Card>
      ))}
      {Object.entries(NOTES).some(([note]) => notes.has(note as Note)) && (
        <div className="space-y-0.5 text-xs text-muted-foreground">
          {Object.entries(NOTES).map(([note, { mark, text }]) =>
            notes.has(note as Note) ? (
              <p key={note}>
                {mark} {reportText(text, lang)}
              </p>
            ) : null,
          )}
        </div>
      )}
    </div>
  );
}

/** A line may end between its date and its time, not within them. */
const Moment = ({ text }: { text: string }) =>
  text ? text.split(" ").map((part) => <Fragment key={part}><span className="whitespace-nowrap">{part}</span> </Fragment>) : "—";

function OneTable({ table: { columns, rows, total } }: { table: ReportTable }) {
  const { t, lang } = useI18n();
  /** The first column stays where it is when the rest is moved sideways, and
   *  words take a second line rather than the room of the numbers. */
  const place = (c: Column, i: number) =>
    cn(!WORDS.has(c.kind) && "text-right", i === 0 && "sticky left-0 bg-card", (c.kind === "text" || c.kind === "word" || c.kind === "moment") && "whitespace-normal");
  const shown = (cell: Cell, c: Column) => (
    <span
      className={cell.note ? "text-amber-700 dark:text-amber-400" : undefined}
      title={cell.note && (cell.note === "gaps" ? t.reports.gaps : reportText(NOTES[cell.note].text, lang))}
    >
      {markOf(cell)}
      {c.kind === "moment" ? <Moment text={cellText(cell, c.kind, lang)} /> : cellText(cell, c.kind, lang) || "—"}
    </span>
  );
  return (
    <Table className="tabular-nums">
      <TableHeader>
        <TableRow>
          {columns.map((c, i) => (
            <TableHead key={c.name} className={cn("h-auto py-2 align-bottom", place(c, i), "whitespace-normal")}>
              {reportText(c.name, lang)}
              {UNIT[c.kind] && <span className="block text-xs font-normal text-muted-foreground">{UNIT[c.kind]}</span>}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row, i) => (
          <TableRow key={i}>
            {row.map((cell, j) => (
              <TableCell key={j} className={place(columns[j], j)}>
                {shown(cell, columns[j])}
              </TableCell>
            ))}
          </TableRow>
        ))}
        {total && (
          <TableRow className="border-t-2 font-semibold">
            {total.map((cell, j) => (
              <TableCell key={j} className={place(columns[j], j)}>
                {j === 0 ? reportText("Total", lang) : shown(cell, columns[j])}
              </TableCell>
            ))}
          </TableRow>
        )}
      </TableBody>
    </Table>
  );
}
