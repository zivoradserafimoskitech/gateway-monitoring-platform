// The tables of a report, as the files have them: see contracts/energy-report.ts.
import { useI18n } from "@/i18n";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cellText, markOf, NOTES, reportTables, UNIT, type Cell, type Column, type EnergyReport, type Note, type ReportTable } from "@contracts/energy-report";
import { reportText } from "@contracts/report-texts";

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

function OneTable({ table: { columns, rows, total } }: { table: ReportTable }) {
  const { t, lang } = useI18n();
  const side = (c: Column) => (WORDS.has(c.kind) ? "" : "text-right");
  const shown = (cell: Cell, c: Column) => (
    <span
      className={cell.note ? "text-amber-700 dark:text-amber-400" : undefined}
      title={cell.note && (cell.note === "gaps" ? t.reports.gaps : reportText(NOTES[cell.note].text, lang))}
    >
      {markOf(cell)}
      {cellText(cell, c.kind, lang) || "—"}
    </span>
  );
  return (
    <Table className="tabular-nums">
      <TableHeader>
        <TableRow>
          {columns.map((c) => (
            <TableHead key={c.name} className={side(c)}>
              {reportText(c.name, lang)}
              {UNIT[c.kind] && <span className="font-normal text-muted-foreground"> ({UNIT[c.kind]})</span>}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row, i) => (
          <TableRow key={i}>
            {row.map((cell, j) => (
              <TableCell key={j} className={side(columns[j])}>
                {shown(cell, columns[j])}
              </TableCell>
            ))}
          </TableRow>
        ))}
        {total && (
          <TableRow className="border-t-2 font-semibold">
            {total.map((cell, j) => (
              <TableCell key={j} className={side(columns[j])}>
                {j === 0 ? reportText("Total", lang) : shown(cell, columns[j])}
              </TableCell>
            ))}
          </TableRow>
        )}
      </TableBody>
    </Table>
  );
}
