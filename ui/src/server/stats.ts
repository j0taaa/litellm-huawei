const exportColumns = [
  "startTime", "model", "api_key", "team_id", "spend",
  "prompt_tokens", "completion_tokens", "total_tokens", "end_user", "request_id", "call_type", "status"
] as const;

export const spendCsvHeader = exportColumns.join(",") + "\r\n";

export function spendCsvRow(row: Record<string, unknown>): string {
  return exportColumns.map((column) => csvCell(row[column] ?? "")).join(",") + "\r\n";
}

export function spendLogsToCsv(rows: Array<Record<string, unknown>>): string {
  return spendCsvHeader + rows.map(spendCsvRow).join("");
}

function csvCell(value: unknown): string {
  let text = String(value);
  if (typeof value === "string" && /^(?:\s*[=+\-@]|[\t\r])/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
