const exportColumns = [
  "startTime", "model", "api_key", "team_id", "spend",
  "prompt_tokens", "completion_tokens", "total_tokens", "end_user", "request_id", "call_type"
] as const;

export function spendLogsToCsv(rows: Array<Record<string, unknown>>): string {
  return [
    exportColumns.join(","),
    ...rows.map((row) => exportColumns.map((column) => csvCell(row[column] ?? "")).join(","))
  ].join("\r\n") + "\r\n";
}

function csvCell(value: unknown): string {
  let text = String(value);
  if (typeof value === "string" && /^(?:\s*[=+\-@]|[\t\r])/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
