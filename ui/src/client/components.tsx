import React, { useEffect, useId, useRef, useState } from "react";
import { Activity, DollarSign, Download, RefreshCcw, ShieldCheck, Sparkles, TrendingUp, X } from "lucide-react";
import type { StatsBreakdownRow, StatsLogStatus, StatsTimeSeriesRow, TeamRow } from "../shared/types";
import type { Tone } from "./types";
import { ApiError, messageFor, useKeys, useResource } from "./api";
import { keyIdentifier, normalizeKeyRow } from "./form-state";
import { currency, formatCell } from "./utils";

export function Modal({ title, onClose, children, className, describedBy, busy = false }: {
  title: string; onClose: () => void; children: React.ReactNode; className?: string; describedBy?: string; busy?: boolean;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const current = dialog.current!;
    const opener = document.activeElement;
    current.showModal();
    const initial = current.querySelector<HTMLElement>("[data-initial-focus]") ??
      current.querySelector<HTMLElement>("form input:not([type=checkbox]), form textarea, form select");
    initial?.focus();
    return () => {
      current.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  return (
    <dialog ref={dialog} className={className ? `modal ${className}` : "modal"} aria-modal="true" aria-labelledby={titleId} aria-describedby={describedBy}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>(
          'button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href]'
        )].filter((element) => element.getClientRects().length);
        const first = focusable[0];
        const last = focusable.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      onClick={(event) => {
        if (busy || event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right ||
            event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
      }}>
      <div className="modal-header"><h2 id={titleId}>{title}</h2><button type="button" className="icon" onClick={onClose} aria-label="Close" disabled={busy}><X size={18} /></button></div>
      {children}
    </dialog>
  );
}

export function DeleteConfirmation({ name, resource, onClose, onDelete }: {
  name: string; resource: string; onClose: () => void; onDelete: () => Promise<void>;
}) {
  const descriptionId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function confirm() {
    setBusy(true);
    setError("");
    try {
      await onDelete();
      onClose();
    } catch (failure) {
      setError(messageFor(failure));
      setBusy(false);
    }
  }

  return <Modal title={`Delete ${resource}?`} onClose={onClose} busy={busy} describedBy={descriptionId} className="gateway-resource-dialog delete-confirmation">
    <div className="modal-stack">
      <p id={descriptionId}>Delete <strong>{name}</strong> permanently?</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose} data-initial-focus>Cancel</button>
        <button type="button" className="primary delete-button" disabled={busy} onClick={confirm}>{busy ? "Deleting" : "Delete"}</button>
      </div>
    </div>
  </Modal>;
}

export function ResourceError({ error, retry }: { error: Error; retry: () => void }) {
  return <div className="error" role="alert">
    <p>{error instanceof ApiError && error.status === 403 ? "Access denied. " : ""}{error.message}</p>
    {!(error instanceof ApiError && error.status === 403) && <button type="button" className="secondary" onClick={retry}>Retry</button>}
  </div>;
}

export function Pagination({ page, pages, onPage }: { page: number; pages: number; onPage: (page: number) => void }) {
  return <div className="pagination">
    <button type="button" className="secondary" onClick={() => onPage(page - 1)} disabled={page <= 1}>Previous</button>
    <span className="muted">Page {page} of {pages}</span>
    <button type="button" className="secondary" onClick={() => onPage(page + 1)} disabled={page >= pages}>Next</button>
  </div>;
}

export function KeyAssignments({ selected, onToggle }: { selected: string[]; onToggle: (id: string) => void }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const resource = useKeys(page, search);
  const keys = resource.data?.keys || resource.data?.data || [];
  const pages = Math.max(1, resource.data?.total_pages ?? page);
  return <fieldset className="model-access">
    <legend className="field-label">Assign to keys</legend>
    <label>Search keys<input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} /></label>
    <small role="status">{selected.length} selected across all pages</small>
    {resource.error ? <ResourceError error={resource.error} retry={resource.reload} /> : resource.loading ? <p role="status">Loading keys</p> :
      keys.length === 0 ? <p className="field-note compact">{search.trim() ? "No matching keys." : "No keys available."}</p> :
      <div className="model-checks">{keys.map((key) => {
        const id = keyIdentifier(key);
        const { key_alias, key_name } = normalizeKeyRow(key);
        return id && <label className="model-check" key={id}>
          <input type="checkbox" checked={selected.includes(id)} onChange={() => onToggle(id)} />
          <span>{key_alias || key_name || id}</span>
        </label>;
      })}</div>}
    {pages > 1 && <Pagination page={page} pages={pages} onPage={setPage} />}
  </fieldset>;
}

export function TeamAssignments({ selected, onToggle }: { selected: string[]; onToggle: (id: string) => void }) {
  const resource = useResource<TeamRow[] | { teams?: TeamRow[]; data?: TeamRow[] }>("/api/teams");
  const teams = Array.isArray(resource.data) ? resource.data : resource.data?.teams || resource.data?.data || [];
  return <fieldset className="model-access">
    <legend className="field-label">Assign to teams</legend>
    {resource.error ? <ResourceError error={resource.error} retry={resource.reload} /> : resource.loading ? <p role="status">Loading teams</p> :
      teams.length === 0 ? <p className="field-note compact">No teams available.</p> :
      <div className="model-checks">{teams.map((team) => (
        <label className="model-check" key={team.team_id}>
          <input type="checkbox" checked={selected.includes(team.team_id)} onChange={() => onToggle(team.team_id)} />
          <span>{team.team_alias || team.team_id}</span>
        </label>
      ))}</div>}
  </fieldset>;
}

export function Header({ icon, title, tone = "green", action }: { icon: React.ReactNode; title: string; tone?: Tone; action?: React.ReactNode }) {
  return <div className="header"><div className={`page-title ${tone}`}><span className="page-icon">{icon}</span><h1>{title}</h1></div>{action}</div>;
}

export function StatsActions({ exportHref, onExport, onRefresh }: {
  exportHref: string; onExport: () => void; onRefresh: () => void;
}) {
  return (
    <>
      <a className="secondary" href={exportHref} download onClick={(event) => {
        event.preventDefault();
        onExport();
      }}><Download size={16} /> Download CSV</a>
      <button className="secondary" onClick={onRefresh}><RefreshCcw size={16} /> Refresh</button>
    </>
  );
}

export function Metric({ icon, tone, label, value, description }: {
  icon: React.ReactNode; tone: Tone; label: string; value: string; description?: string;
}) {
  return <div className={`metric ${tone}`}>
    <div className="metric-top"><span className="metric-icon">{icon}</span><span>{label}</span></div>
    <strong>{value}</strong>
    {description && <small className="muted">{description}</small>}
  </div>;
}

export function Breakdown({ icon, tone, title, rows, onRowClick }: { icon: React.ReactNode; tone: Tone; title: string; rows: StatsBreakdownRow[]; onRowClick?: (row: StatsBreakdownRow) => void }) {
  return (
    <div className={`panel ${tone}`}>
      <PanelTitle icon={icon} title={title} />
      {rows.length ? rows.slice(0, 8).map((row) => {
        const content = <><span>{row.name}</span><strong>{currency(row.spend)}</strong></>;
        return onRowClick ? (
          <button className="bar-row clickable" key={row.id || row.name} onClick={() => onRowClick(row)}>{content}</button>
        ) : (
          <div className="bar-row" key={row.id || row.name}>{content}</div>
        );
      }) : <p className="muted">No data</p>}
    </div>
  );
}

const chartColors = ["#14745f", "#2563eb", "#d97706", "#7c3aed", "#e0526f", "#52605b"];

export function StatsCharts({ spendTitle, spendRows, modelRows, keyRows }: { spendTitle: string; spendRows: StatsBreakdownRow[]; modelRows: StatsBreakdownRow[]; keyRows: StatsBreakdownRow[] }) {
  return (
    <div className="chart-grid">
      <DonutChart title={spendTitle} rows={donutRows(spendRows)} />
      <DonutChart title="Spend by model %" rows={donutRows(modelRows)} showPercent />
      <SpendBarChart title="Spend by key" rows={keyRows.slice(0, 6)} color="#d97706" />
      <BarChart title="Requests by model" rows={modelRows.slice(0, 6)} color="#2563eb" />
    </div>
  );
}

function donutRows(rows: StatsBreakdownRow[]) {
  const visible = rows.slice(0, 6).map((row, index) => ({ ...row, color: chartColors[index] }));
  if (rows.length > 6) visible.push({
    id: "_other", name: "Other", color: "#a9b8b2",
    spend: rows.slice(6).reduce((sum, row) => sum + row.spend, 0),
    requests: rows.slice(6).reduce((sum, row) => sum + row.requests, 0)
  });
  return visible;
}

export function UsageOverTimeCharts({ rows, zone }: { rows: StatsTimeSeriesRow[]; zone: string }) {
  return (
    <section className="time-charts-section" aria-label="Usage over time">
      <div className="time-charts-head">
        <PanelTitle icon={<TrendingUp size={16} />} title="Usage over time" />
        <span className="muted">{zone}</span>
      </div>
      <div className="chart-grid time-chart-grid">
        <LineChart title="Spend over time" rows={rows} valueKey="spend" color="#14745f" formatValue={currency} />
        <LineChart title="Requests over time" rows={rows} valueKey="requests" color="#2563eb" formatValue={(value) => String(Math.round(value))} />
      </div>
    </section>
  );
}

function LineChart({
  title,
  rows,
  valueKey,
  color,
  formatValue
}: {
  title: string;
  rows: StatsTimeSeriesRow[];
  valueKey: "spend" | "requests" | "total_tokens";
  color: string;
  formatValue: (value: number) => string;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const width = 420;
  const height = 160;
  const values = rows.map((row) => Number(row[valueKey]) || 0);
  const peak = values.reduce((max, value) => Math.max(max, value), 0);
  const max = peak || 1;
  const maxLabel = formatValue(peak);
  const padding = { top: 14, right: 14, bottom: 30, left: Math.max(38, maxLabel.length * 7 + 12) };
  const points = rows.map((row, index) => {
    const x = rows.length <= 1 ? width / 2 : padding.left + (index / (rows.length - 1)) * (width - padding.left - padding.right);
    const y = padding.top + (1 - ((Number(row[valueKey]) || 0) / max)) * (height - padding.top - padding.bottom);
    return { x, y, row };
  });
  const path = points.map((point, index) => `${index === 0 ? "M" : "L"} ${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(" ");
  const lastIndex = points.length - 1;
  const tickIndices = lastIndex >= 4 && rows[0].label.length <= 10
    ? [0, Math.floor(lastIndex / 2), lastIndex] : lastIndex > 0 ? [0, lastIndex] : [0];
  const area = points.length ? `${path} L ${points[points.length - 1].x.toFixed(1)} ${height - padding.bottom} L ${points[0].x.toFixed(1)} ${height - padding.bottom} Z` : "";
  const total = values.reduce((sum, value) => sum + value, 0);
  const last = values[values.length - 1] || 0;
  const active = activeIndex === null ? null : points[activeIndex];
  const tooltipWidth = 140;
  const tooltipHeight = 42;
  const tooltipX = active ? Math.min(width - tooltipWidth - 6, Math.max(6, active.x - tooltipWidth / 2)) : 0;
  const tooltipY = active ? Math.max(6, active.y - tooltipHeight - 12) : 0;

  return (
    <div className="panel chart-panel time-chart-panel">
      <PanelTitle icon={<TrendingUp size={16} />} title={title} />
      <div className="time-chart-summary">
        <strong>{formatValue(total)}</strong>
        <span>Last bucket {formatValue(last)}</span>
      </div>
      {rows.length ? (
        <svg className="line-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title} onMouseLeave={() => setActiveIndex(null)} onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setActiveIndex(null);
        }}>
          <line x1={padding.left} y1={height - padding.bottom} x2={width - padding.right} y2={height - padding.bottom} className="chart-axis" />
          <line x1={padding.left} y1={padding.top} x2={padding.left} y2={height - padding.bottom} className="chart-axis" />
          {[0, 0.5, 1].map((step) => {
            const y = padding.top + step * (height - padding.top - padding.bottom);
            return <line key={step} x1={padding.left} y1={y} x2={width - padding.right} y2={y} className="chart-grid-line" />;
          })}
          <path d={area} fill={color} opacity="0.12" />
          <path d={path} fill="none" stroke={color} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          {active ? (
            <line x1={active.x} y1={padding.top} x2={active.x} y2={height - padding.bottom} className="chart-hover-line" />
          ) : null}
          {points.map((point, index) => (
            <g key={point.row.start} className="line-chart-point" tabIndex={0} onMouseEnter={() => setActiveIndex(index)} onFocus={() => setActiveIndex(index)} aria-label={`${point.row.label}: ${formatValue(Number(point.row[valueKey]) || 0)}`}>
              <circle cx={point.x} cy={point.y} r={activeIndex === index ? "5.5" : "3.5"} fill={color} />
              <circle cx={point.x} cy={point.y} r="11" fill="transparent" />
            </g>
          ))}
          {active ? (
            <g className="line-chart-tooltip" pointerEvents="none">
              <rect x={tooltipX} y={tooltipY} width={tooltipWidth} height={tooltipHeight} rx="6" />
              <text x={tooltipX + 10} y={tooltipY + 17}>{active.row.label}</text>
              <text x={tooltipX + 10} y={tooltipY + 32}>{formatValue(Number(active.row[valueKey]) || 0)}</text>
            </g>
          ) : null}
          {tickIndices.map((index) => {
            const { x, row } = points[index];
            const anchor = lastIndex === 0 ? "middle" : index === 0 ? "start" : index === lastIndex ? "end" : "middle";
            return <text key={row.start} x={x} y={height - 8} textAnchor={anchor} className="line-chart-label time-axis-label">{row.label}</text>;
          })}
          {peak > 0 && <text x={padding.left - 6} y={padding.top + 4} textAnchor="end" className="line-chart-label">{maxLabel}</text>}
          <text x={padding.left - 6} y={height - padding.bottom} textAnchor="end" className="line-chart-label">0</text>
        </svg>
      ) : <p className="muted">No usage in this timeframe</p>}
    </div>
  );
}

const compactSpend = new Intl.NumberFormat(undefined, {
  style: "currency", currency: "USD", notation: "compact", maximumSignificantDigits: 3
});
const tinySpend = new Intl.NumberFormat(undefined, {
  style: "currency", currency: "USD", notation: "scientific", maximumSignificantDigits: 3
});
const exactSpend = new Intl.NumberFormat(undefined, {
  style: "currency", currency: "USD", maximumSignificantDigits: 21
});

function DonutChart({ title, rows, showPercent = false }: { title: string; rows: Array<StatsBreakdownRow & { color: string }>; showPercent?: boolean }) {
  const total = rows.reduce((sum, row) => sum + row.spend, 0);
  const label = (total !== 0 && Math.abs(total) < 0.001 ? tinySpend : compactSpend).format(total);
  const accessibleTitle = `${title} · Total ${exactSpend.format(total)}`;
  let offset = 0;
  return (
    <div className="panel chart-panel">
      <PanelTitle icon={<DollarSign size={16} />} title={title} />
      <div className="donut-layout">
        <svg className="donut-chart" viewBox="0 0 120 120" role="img" aria-label={accessibleTitle}>
          <title>{accessibleTitle}</title>
          <circle cx="60" cy="60" r="42" fill="none" stroke="#edf2f0" strokeWidth="18" />
          {total > 0 ? rows.filter((row) => row.spend !== 0).map((row) => {
            const fraction = row.spend / total;
            const dash = fraction * 263.89;
            const segment = <circle key={row.id || row.name} cx="60" cy="60" r="42" fill="none" stroke={row.color} strokeWidth="18" strokeDasharray={`${dash} ${263.89 - dash}`} strokeDashoffset={-offset} pathLength="263.89" transform="rotate(-90 60 60)" />;
            offset += dash;
            return segment;
          }) : null}
          <text x="60" y="56" textAnchor="middle" className="chart-value"
            textLength={label.length > 8 ? 54 : undefined} lengthAdjust="spacingAndGlyphs">{label}</text>
          <text x="60" y="72" textAnchor="middle" className="chart-label">total</text>
        </svg>
        <div className="chart-legend">
          {rows.map((row) => {
            const percent = total > 0 ? `${((row.spend / total) * 100).toFixed(1)}%` : "0.0%";
            return <div className="legend-row" key={row.id || row.name}><span className="legend-dot" style={{ background: row.color }} /> <span>{row.name}</span><strong>{showPercent ? percent : currency(row.spend)}</strong></div>;
          })}
        </div>
      </div>
    </div>
  );
}

function SpendBarChart({ title, rows, color }: { title: string; rows: StatsBreakdownRow[]; color: string }) {
  const maxSpend = Math.max(Number.MIN_VALUE, ...rows.map((row) => Math.abs(row.spend)));
  return (
    <div className="panel chart-panel">
      <PanelTitle icon={<DollarSign size={16} />} title={title} />
      <div className="bar-chart" role="img" aria-label={title}>
        {rows.length ? rows.map((row) => (
          <div className="chart-bar-row" key={row.id || row.name}>
            <span title={row.name}>{row.name}</span>
            <div className="chart-bar-track">
              {row.spend !== 0 && <div className="chart-bar-fill" style={{ width: `${Math.max(4, (Math.abs(row.spend) / maxSpend) * 100)}%`, background: color }} />}
            </div>
            <strong>{currency(row.spend)}</strong>
          </div>
        )) : <p className="muted">No spend</p>}
      </div>
    </div>
  );
}

function BarChart({ title, rows, color }: { title: string; rows: StatsBreakdownRow[]; color: string }) {
  const maxRequests = Math.max(1, ...rows.map((row) => row.requests));
  return (
    <div className="panel chart-panel">
      <PanelTitle icon={<Activity size={16} />} title={title} />
      <div className="bar-chart" role="img" aria-label={title}>
        {rows.length ? rows.map((row) => (
          <div className="chart-bar-row" key={row.id || row.name}>
            <span title={row.name}>{row.name}</span>
            <div className="chart-bar-track">
              {row.requests > 0 && <div className="chart-bar-fill" style={{ width: `${Math.max(4, (row.requests / maxRequests) * 100)}%`, background: color }} />}
            </div>
            <strong>{row.requests}</strong>
          </div>
        )) : <p className="muted">No requests</p>}
      </div>
    </div>
  );
}

const logColumns = [
  ["startTime", "Time"], ["model", "Model"], ["api_key", "Key"],
  ["team_id", "Team"], ["status", "Status"], ["spend", "Spend"]
] as const;

export function RecentLogs({ title, rows, page, total, onPage, zone, status, onStatus }: {
  title: string; rows: Array<Record<string, unknown>>; page: number; total: number;
  onPage: (page: number) => void; zone: string;
  status: StatsLogStatus; onStatus: (status: StatsLogStatus) => void;
}) {
  const dateFormat = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeStyle: "short", timeZone: zone === "UTC+8" ? "Asia/Shanghai" : "UTC"
  });
  const start = (page - 1) * 10;
  return <div className="panel wide">
    <div className="table-panel-head">
      <PanelTitle icon={<Activity size={16} />} title={title} />
      <div className="stats-log-controls">
        <label>Status
          <select value={status} onChange={(event) => onStatus(event.target.value as StatsLogStatus)}>
            <option value="all">All statuses</option>
            <option value="success">Successful</option>
            <option value="failure">Failed</option>
          </select>
        </label>
        <span className="muted">{rows.length ? `${start + 1}-${start + rows.length} of ${total} · ${zone}` : "0 logs"}</span>
      </div>
    </div>
    {rows.length ? <table>
      <thead><tr>{logColumns.map(([column, label]) => <th scope="col" key={column}>{label}</th>)}</tr></thead>
      <tbody>{rows.map((row, index) => <tr key={String(row.request_id ?? start + index)}>
        {logColumns.map(([column, label]) => {
          const value = row[column];
          const date = column === "startTime" ? Date.parse(String(value)) : NaN;
          if (column === "status" && (value === "success" || value === "failure")) {
            return <td key={column} data-label={label}><span className={`status ${value === "success" ? "active" : "blocked"}`}>
              {value === "success" ? "Successful" : "Failed"}
            </span></td>;
          }
          return <td key={column} data-label={label}>{column === "spend" && typeof value === "number"
            ? currency(value) : Number.isFinite(date) ? dateFormat.format(date) : formatCell(value)}</td>;
        })}
      </tr>)}</tbody>
    </table> : <p className="muted">No spend logs for this selection</p>}
    {total > 10 && <Pagination page={page} pages={Math.ceil(total / 10)} onPage={onPage} />}
  </div>;
}

export function PanelTitle({ icon, title }: { icon: React.ReactNode; title: string }) {
  return <h2 className="panel-title"><span>{icon}</span>{title}</h2>;
}

export function StatusBadge({ blocked, setting = false }: { blocked: boolean; setting?: boolean }) {
  if (setting && blocked) return <span className="status neutral">Disabled</span>;
  return blocked ? <span className="status blocked"><ShieldCheck size={13} />Blocked</span> : <span className="status active"><Sparkles size={13} />Active</span>;
}

export function EmptyState({ text }: { text: string }) {
  return <div className="empty">{text}</div>;
}
