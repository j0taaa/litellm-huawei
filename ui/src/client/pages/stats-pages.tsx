import { useState } from "react";
import { Activity, BarChart3, CircleAlert, DollarSign, KeyRound, Layers3, Users } from "lucide-react";
import type { StatsFailureRow, StatsLogStatus, StatsSummary, StatsTimeBucket, StatsTimeframe } from "../../shared/types";
import { downloadCsv, messageFor, useResource } from "../api";
import { Breakdown, EmptyState, Header, Metric, PanelTitle, RecentLogs, ResourceError, StatsActions, StatsCharts, UsageOverTimeCharts } from "../components";
import type { RoutePath } from "../types";
import { currency } from "../utils";

type StatsProps = {
  scope?: { type: "key" | "team"; id: string };
  onBack?: () => void;
  onNavigate?: (path: RoutePath) => void;
};

export function StatsPage({ scope, onNavigate, onBack }: StatsProps) {
  const [timeframe, setTimeframe] = useState<StatsTimeframe>("7d");
  const [bucket, setBucket] = useState<StatsTimeBucket>("day");
  const [zone, setZone] = useState("utc");
  const [includeNonLlm, setIncludeNonLlm] = useState(false);
  const [status, setStatus] = useState<StatsLogStatus>("all");
  const [page, setPage] = useState(1);
  const [exportError, setExportError] = useState("");
  const zoneLabel = zone === "utc8" ? "UTC+8" : "UTC";
  const usageDescription = "With successful requests in this period";
  const query = new URLSearchParams({ timeframe, bucket, zone, includeNonLlm: String(includeNonLlm), page: String(page) });
  if (status !== "all") query.set("status", status);
  const path = "/api/stats" + (scope ? `/${scope.type}s/${encodeURIComponent(scope.id)}` : "");
  const { data, loading, error, reload } = useResource<StatsSummary>(`${path}?${query}`);
  const exportHref = `${path}/export.csv?${query}`;
  function exportStats() {
    setExportError("");
    void downloadCsv(exportHref).catch((error) => setExportError(messageFor(error)));
  }
  const title = scope?.type === "key" ? "Key stats" : scope?.type === "team" ? "Team stats" : "Stats";
  return <section>
    <Header icon={scope?.type === "key" ? <KeyRound size={22} /> : scope?.type === "team" ? <Users size={22} /> : <BarChart3 size={22} />}
      title={title} tone={scope?.type === "key" ? "amber" : scope?.type === "team" ? "violet" : "green"}
      action={<div className="header-actions">
        {onBack && <button className="secondary" onClick={onBack}>Back to stats</button>}
        <StatsActions exportHref={exportHref} onExport={exportStats} onRefresh={reload} />
      </div>} />
    {exportError && <p role="alert">{exportError}</p>}
    {scope?.type === "team" && <div className="detail-heading"><span className="muted">Team</span><code>{scope.id}</code></div>}
    {scope?.type === "key" && data?.keyLabel && <div className="detail-heading">
      <span className="muted">API key</span><strong>{data.keyLabel}</strong>
    </div>}
    <div className="stats-controls">
      <label>Timeframe
        <select value={timeframe} onChange={(event) => {
          const next = event.target.value as StatsTimeframe;
          setTimeframe(next);
          setBucket(({ "24h": "hour", "7d": "day", "30d": "day", "90d": "week", all: "month" } as const)[next]);
          setPage(1);
        }}>
          <option value="24h">Last 24 hours</option>
          <option value="7d">Last 7 days</option>
          <option value="30d">Last 30 days</option>
          <option value="90d">Last 90 days</option>
          <option value="all">All time</option>
        </select>
      </label>
      <label>Group by
        <select value={bucket} onChange={(event) => { setBucket(event.target.value as StatsTimeBucket); setPage(1); }}>
          <option value="hour">Hour</option><option value="day">Day</option>
          <option value="week">Week</option><option value="month">Month</option>
        </select>
      </label>
      <label>Time zone
        <select value={zone} onChange={(event) => { setZone(event.target.value); setPage(1); }}>
          <option value="utc">UTC</option><option value="utc8">UTC+8</option>
        </select>
      </label>
      <label className="toggle-row"><input type="checkbox" checked={includeNonLlm}
        onChange={(event) => { setIncludeNonLlm(event.target.checked); setPage(1); }} /> Include non-LLM requests</label>
    </div>
    {error ? <ResourceError error={error} retry={reload} /> : loading || !data ? <EmptyState text="Loading stats" /> :
      <>
        <div className="metrics">
          <Metric icon={<DollarSign size={18} />} tone="green" label="Spend" value={currency(data.totals.spend)} />
          <Metric icon={<Activity size={18} />} tone="blue" label="Requests" value={data.totals.requests.toLocaleString()} />
          <Metric icon={<KeyRound size={18} />} tone="amber" label="Keys used" value={data.totals.keys.toLocaleString()} description={usageDescription} />
          <Metric icon={<Users size={18} />} tone="violet" label="Teams used" value={data.totals.teams.toLocaleString()} description={usageDescription} />
          <Metric icon={<Layers3 size={18} />} tone="rose" label="Models used" value={data.totals.models.toLocaleString()} description={usageDescription} />
        </div>
        <StatsCharts spendTitle={scope?.type === "key" ? "Key spend by model" : scope?.type === "team" ? "Team spend by key" : "Spend by team"}
          spendRows={scope?.type === "key" ? data.byModel : scope?.type === "team" ? data.byKey : data.byTeam}
          modelRows={data.byModel} keyRows={data.byKey} />
        <div className="grid3">
          <Breakdown icon={<Layers3 size={16} />} tone="rose" title="By model" rows={data.byModel} />
          <Breakdown icon={<KeyRound size={16} />} tone="amber" title="By key" rows={data.byKey}
            onRowClick={onNavigate && ((row) => onNavigate(`/stats/keys/${encodeURIComponent(row.id || row.name)}`))} />
          <Breakdown icon={<Users size={16} />} tone="violet" title="By team" rows={data.byTeam}
            onRowClick={onNavigate && ((row) => onNavigate(`/stats/teams/${encodeURIComponent(row.id || row.name)}`))} />
        </div>
        <FailedAttempts rows={data.failedAttempts ?? []} total={data.failedTotal ?? 0} zone={zoneLabel} />
        <RecentLogs title={scope ? `Recent ${scope.type} spend logs` : "Recent spend logs"}
          rows={data.recent} total={data.recentTotal ?? data.recent.length} page={page} onPage={setPage} zone={zoneLabel}
          status={status} onStatus={(next) => { setStatus(next); setPage(1); }} />
        <UsageOverTimeCharts rows={data.timeSeries} zone={zoneLabel} />
      </>}
  </section>;
}

function FailedAttempts({ rows, total, zone }: { rows: StatsFailureRow[]; total: number; zone: string }) {
  const dateFormat = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeStyle: "short", timeZone: zone === "UTC+8" ? "Asia/Shanghai" : "UTC"
  });
  const shown = rows.reduce((sum, row) => sum + row.requests, 0);
  return <div className="panel wide">
    <div className="table-panel-head">
      <PanelTitle icon={<CircleAlert size={16} />} title="Failed attempts" />
      {total > 0 && <span className="muted">{shown === total ? total.toLocaleString()
        : `${shown.toLocaleString()} of ${total.toLocaleString()}`} {total === 1 ? "attempt" : "attempts"} · {zone}</span>}
    </div>
    {rows.length ? <table aria-label="Failed attempts">
      <thead><tr>
        <th scope="col">Requested model</th><th scope="col">Reason</th><th scope="col">Attempts</th><th scope="col">Last seen</th>
      </tr></thead>
      <tbody>{rows.map(({ model, reason, requests, lastSeen }) => <tr key={JSON.stringify([model, reason])}>
        <td data-label="Requested model">{model}</td><td data-label="Reason">{reason}</td>
        <td data-label="Attempts">{requests.toLocaleString()}</td>
        <td data-label="Last seen"><time dateTime={lastSeen}>{dateFormat.format(Date.parse(lastSeen))}</time></td>
      </tr>)}</tbody>
    </table> : <p className="muted">No failed attempts for this selection</p>}
  </div>;
}

export function KeyStatsPage({ keyId, onBack }: { keyId: string; onBack: () => void }) {
  return <StatsPage key={keyId} scope={{ type: "key", id: keyId }} onBack={onBack} />;
}

export function TeamStatsPage({ teamId, onBack }: { teamId: string; onBack: () => void }) {
  return <StatsPage key={teamId} scope={{ type: "team", id: teamId }} onBack={onBack} />;
}
