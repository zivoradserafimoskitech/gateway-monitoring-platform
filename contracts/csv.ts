/** CSV text as rows of cells (RFC 4180 and what spreadsheets make of it:
 *  quotes, CRLF, a byte order mark). Empty lines are left out. */
export function parseCsvText(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  let i = 0;
  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };
  // Strip a BOM if present.
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === delimiter) {
      pushField();
    } else if (c === "\n") {
      pushRow();
    } else if (c === "\r") {
      // handled by the \n branch (or ignored for a lone-CR file)
    } else {
      field += c;
    }
  }
  // Last row (file not ending in newline)
  if (field.length > 0 || row.length > 0) pushRow();
  // Drop fully-empty trailing/blank lines
  return rows.filter((r) => r.some((f) => f.trim() !== ""));
}
