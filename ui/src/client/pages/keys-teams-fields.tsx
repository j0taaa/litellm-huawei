import { accessRuleError, timezones, weekDays } from "../form-state";
import type { AccessRule } from "../types";
import { useId } from "react";
import { ResourceError } from "../components";

type AssignmentOptions = {
  labels: { id: string; name: string }[];
  selected: string[];
  onChange: (selected: string[]) => void;
};

export function AssignmentField({ title, labels, selected, onChange, emptyText, unselectedText, resource, disabled }: AssignmentOptions & {
  title: string;
  emptyText: string;
  unselectedText: string;
  resource: { loading: boolean; error?: Error; reload: () => void };
  disabled?: boolean;
}) {
  const titleId = useId();
  const loading = !disabled && resource.loading;
  const error = disabled ? undefined : resource.error;
  return (
    <fieldset className="model-access" aria-labelledby={titleId} disabled={disabled}>
      <div className="model-access-header">
        <span id={titleId} className="field-label">{title}</span>
        <div className="model-actions">
          <button type="button" className="text-action" disabled={loading || Boolean(error) || !labels.length || labels.every(({ id }) => selected.includes(id))} onClick={() => onChange(labels.map(({ id }) => id))}>Select all</button>
          <button type="button" className="text-action" disabled={!selected.length} onClick={() => onChange([])}>Clear</button>
        </div>
      </div>
      {loading ? <p className="field-note" role="status">Loading {title.toLowerCase()}…</p> : null}
      {error ? <ResourceError error={error} retry={resource.reload} /> : null}
      {!loading && !error && <p className="field-note">{selected.length ? `${selected.length} selected` : labels.length ? unselectedText : emptyText}</p>}
      {labels.length > 0 && <div className="model-checks">
        {labels.map(({ id, name }) => (
          <label className="model-check" key={id}>
            <input type="checkbox" checked={selected.includes(id)} onChange={() => onChange(selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id])} />
            <span>{name}</span>
          </label>
        ))}
      </div>}
    </fieldset>
  );
}

export function CallbackSettingsNote() {
  return <p className="callback-notice wide-field">Token quotas, access schedules, web search, image analysis, policies, and skills require an active Huawei callback.</p>;
}

export function AccessWindows({ rules, timezone, onChange }: {
  rules: AccessRule[];
  timezone: string;
  onChange: (rules: AccessRule[], timezone: string) => void;
}) {
  function update(index: number, next: AccessRule) {
    onChange(rules.map((rule, i) => i === index ? next : rule), timezone);
  }
  return (
    <>
      <label>Access timezone
        <select value={timezone} onChange={e => onChange(rules, e.target.value)}>
          {Array.from(new Set([timezone, ...timezones])).map(zone => <option key={zone}>{zone}</option>)}
        </select>
      </label>
      {rules.map((rule, index) => {
        const limited = rule.start !== undefined;
        const error = accessRuleError(rule);
        return (
          <div className="pricing-ranges" role="group" aria-label={`Access window ${index + 1}`} key={index}>
            <div className="model-access-header">
              <span className="field-label">Allowed days{rules.length > 1 ? ` · Window ${index + 1}` : ""}</span>
              {rules.length > 1 && <button type="button" className="text-action" onClick={() =>
                onChange(rules.filter((_, i) => i !== index), timezone)}>Remove window</button>}
            </div>
            <div className="weekday-checks">
              {weekDays.map(({ value, label }) => (
                <label key={value} className="weekday-check">
                  <input type="checkbox" checked={rule.days.includes(value)} onChange={e =>
                    update(index, { ...rule, days: e.target.checked ? [...rule.days, value].sort((a, b) => a - b) : rule.days.filter(d => d !== value) })} />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            <label className="toggle-row">
              <input type="checkbox" checked={limited} onChange={e => update(index, e.target.checked
                ? { days: rule.days, start: "09:00", end: "17:00" } : { days: rule.days })} />
              <span>Limit daily hours</span>
            </label>
            {limited ? (
              <div className="duration-controls">
                <label>Start time<input type="time" value={rule.start} onChange={e => update(index, { ...rule, start: e.target.value })} required /></label>
                <label>End time<input type="time" value={rule.end} onChange={e => update(index, { ...rule, end: e.target.value })} required /></label>
              </div>
            ) : <p className="field-note compact">Allowed days are available for the full day.</p>}
            {error && <p className="field-note danger-note" role="alert">{error}</p>}
          </div>
        );
      })}
      <button type="button" className="secondary pricing-add" onClick={() =>
        onChange([...rules, { days: [], start: "09:00", end: "17:00" }], timezone)}>Add access window</button>
      <p className="field-note compact">Access is allowed during any listed window. An earlier end time continues into the next day.</p>
    </>
  );
}
