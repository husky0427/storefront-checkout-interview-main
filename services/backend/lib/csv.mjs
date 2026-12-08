// RFC 4180-style CSV parser: quoted fields, "" escapes, newlines inside quotes, CRLF.
// Returns { header, records: [{ line, values, fields }] } where `line` is the 1-based
// file line where the record starts.

export function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // strip BOM
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let rowStart = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      // ignore; \n ends the row
    } else if (ch === '\n') {
      row.push(field);
      rows.push({ line: rowStart, values: row });
      row = [];
      field = '';
      line++;
      rowStart = line;
    } else field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push({ line: rowStart, values: row });
  }

  // Drop blank lines (a single empty field).
  const nonBlank = rows.filter((r) => !(r.values.length === 1 && r.values[0].trim() === ''));
  if (nonBlank.length === 0) return { header: [], records: [] };
  const header = nonBlank[0].values.map((h) => h.trim());
  const records = nonBlank.slice(1).map((r) => {
    const fields = {};
    header.forEach((h, idx) => (fields[h] = r.values[idx]));
    return { line: r.line, values: r.values, fields, columnCount: r.values.length };
  });
  return { header, records };
}
