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
