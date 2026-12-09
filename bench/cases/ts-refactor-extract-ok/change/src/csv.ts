/**
 * One CSV field: quoted when it holds a comma, a quote or a line break. A leading = + - @ gets a '
 * in front, so a spreadsheet shows it as text instead of running it as a formula.
 */
export function csvField(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** A whole CSV document: the header line, one line per row, and a final line break. */
export function toCsv(header: string[], rows: string[][]): string {
  return [header, ...rows].map((fields) => fields.map(csvField).join(',')).join('\n') + '\n';
}
