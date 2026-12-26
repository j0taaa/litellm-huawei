import { memo, useCallback, useState } from "react";
import { Globe2, Layers3, Pencil, Plus, RefreshCcw, Trash2 } from "lucide-react";
import type { ModelInfo } from "../../shared/types";
import { api, messageFor, useResource } from "../api";
import { EmptyState, Header, ResourceError, Modal } from "../components";
import { defaultModelForm, defaultPricingRanges, modelFormFromInfo, modelPayload } from "../form-state";
import type { ModelFormState, PricingRangeForm } from "../types";

export function ModelsPage() {
  const [mutationError, setMutationError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const { data, loading, error: loadError, reload } = useResource<{ data?: ModelInfo[] }>("/api/models");
  const [modelDialog, setModelDialog] = useState<"Add model" | "Add OpenRouter model" | "Edit model" | null>(null);
  const [editingModel, setEditingModel] = useState<ModelInfo | null>(null);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");
  const [syncError, setSyncError] = useState(false);
  const [form, setForm] = useState<ModelFormState>(defaultModelForm);
  const models = data?.data || [];

  function openCreateModel() {
    setMutationError("");
    setEditingModel(null);
    setForm(defaultModelForm);
    setModelDialog("Add model");
  }

  function openCreateOpenRouterModel() {
    setMutationError("");
    setEditingModel(null);
    setForm({
      ...defaultModelForm,
      custom_llm_provider: "openrouter",
      api_base: "https://openrouter.ai/api/v1",
      api_key: "os.environ/OPENROUTER_API_KEY",
      supports_vision: true,
      pricing_ranges: defaultPricingRanges()
    });
    setModelDialog("Add OpenRouter model");
  }

  const openEditModel = useCallback((model: ModelInfo) => {
    setMutationError("");
    setEditingModel(model);
    setForm(modelFormFromInfo(model));
    setModelDialog("Edit model");
  }, []);

  function closeModelModal() {
    setModelDialog(null);
    setMutationError("");
    setEditingModel(null);
    setForm(defaultModelForm);
  }

  function updatePricingRange(index: number, patch: Partial<PricingRangeForm>) {
    setForm((current) => ({
      ...current,
      pricing_ranges: current.pricing_ranges.map((range, rangeIndex) => rangeIndex === index ? { ...range, ...patch } : range)
    }));
  }

  function addPricingRange() {
    setForm((current) => {
      const previous = current.pricing_ranges.at(-1);
      const nextStart = previous?.end && Number.isFinite(Number(previous.end)) ? String(Number(previous.end) + 1) : "";
      return {
        ...current,
        pricing_ranges: [...current.pricing_ranges, { start: nextStart, end: "", input_cost_per_million: "", output_cost_per_million: "" }]
      };
    });
  }

  function removePricingRange(index: number) {
    setForm((current) => ({
      ...current,
      pricing_ranges: current.pricing_ranges.filter((_range, rangeIndex) => rangeIndex !== index)
    }));
  }

  async function saveModel(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setMutationError("");
    setSaving(true);
    const payload = modelPayload(form, editingModel);
    try {
      if (editingModel?.model_info?.id) {
        await api(`/api/models/${encodeURIComponent(editingModel.model_info.id)}`, { method: "PATCH", body: payload });
      } else {
        await api("/api/models", { method: "POST", body: payload });
      }
      closeModelModal();
      reload();
    } catch (failure) {
      setMutationError(messageFor(failure));
    } finally {
      setSaving(false);
    }
  }

  const deleteModel = useCallback(async (model: ModelInfo) => {
    const modelId = model.model_info?.id;
    if (!modelId) return;
    if (deleting || !window.confirm(`Delete model "${model.model_name}"?`)) return;
    setMutationError("");
    setDeleting(true);
    try {
      await api(`/api/models/${encodeURIComponent(modelId)}`, { method: "DELETE" });
      reload();
    } catch (failure) {
      setMutationError(messageFor(failure));
    } finally {
      setDeleting(false);
    }
  }, [deleting, reload]);

  async function syncCatalog() {
    if (syncing || deleting || !window.confirm("Sync the Huawei MaaS catalog? This adds new catalog deployments, updates existing ones, and removes retired ones.")) return;
    setSyncing(true);
    setSyncMessage("");
    setSyncError(false);
    try {
      const { models, created, updated, deleted } = await api<{ models: number; created: number; updated: number; deleted: number }>("/api/models/sync", { method: "POST" });
      setSyncMessage(`Huawei MaaS catalog synced. ${models.toLocaleString()} in catalog, ${created.toLocaleString()} added, ${updated.toLocaleString()} updated, ${deleted.toLocaleString()} removed.`);
      reload();
    } catch (error) {
      setSyncMessage(error instanceof Error ? error.message : "Catalog sync failed");
      setSyncError(true);
    } finally {
      setSyncing(false);
    }
  }

  return (
    <section className="management-page keys-teams-models">
      <Header
        icon={<Layers3 size={22} />}
        title="Models"
        tone="rose"
        action={<div className="header-actions"><button className="secondary" onClick={reload} disabled={loading || syncing || deleting}><RefreshCcw size={16} /> Refresh</button><button className="secondary" onClick={syncCatalog} disabled={syncing || deleting}><RefreshCcw size={16} /> {syncing ? "Syncing…" : "Sync catalog"}</button><button className="secondary" onClick={openCreateOpenRouterModel} disabled={syncing || deleting}><Globe2 size={16} /> Add OpenRouter</button><button className="primary" onClick={openCreateModel} disabled={syncing || deleting}><Plus size={16} /> Add model</button></div>}
      />
      {syncMessage ? <div className={syncError ? "error" : "notice"} role={syncError ? "alert" : "status"}>{syncMessage}</div> : null}
      {mutationError && !modelDialog && <div className="error" role="alert">{mutationError}</div>}
      {modelDialog ? (
        <Modal className="management-dialog keys-teams-models" title={modelDialog} onClose={closeModelModal} busy={saving}>
          <form className="modal-form management-form" onSubmit={saveModel}>
            {mutationError && <div className="error wide-field" role="alert">{mutationError}</div>}
            <label>Model name<input value={form.model_name} onChange={(e) => setForm({ ...form, model_name: e.target.value })} required /></label>
            <label>Upstream model<input value={form.upstream_model} onChange={(e) => setForm({ ...form, upstream_model: e.target.value })} required /></label>
            <label>LiteLLM provider<input value={form.custom_llm_provider} onChange={(e) => setForm({ ...form, custom_llm_provider: e.target.value })} required /></label>
            <label>API base<input value={form.api_base} onChange={(e) => setForm({ ...form, api_base: e.target.value })} required /></label>
            <label>API key reference<input type="password" autoComplete="new-password" placeholder={editingModel ? "Leave empty to keep the existing key" : undefined} value={form.api_key} onChange={(e) => setForm({ ...form, api_key: e.target.value })} /></label>
            <label>Display name<input value={form.display_name} onChange={(e) => setForm({ ...form, display_name: e.target.value })} /></label>
            <label className="toggle-row"><input type="checkbox" checked={form.supports_vision} onChange={(e) => setForm({ ...form, supports_vision: e.target.checked })} /> <span>Supports image input</span></label>
            <fieldset className="config-section">
              <span className="field-label">Limits and pricing</span>
              <div className="config-grid model-limits">
                <label>Max input tokens<input type="number" min="1" step="1" value={form.max_input_tokens} onChange={(e) => setForm({ ...form, max_input_tokens: e.target.value })} /></label>
                <label>Max output tokens<input type="number" min="1" step="1" value={form.max_output_tokens} onChange={(e) => setForm({ ...form, max_output_tokens: e.target.value })} /></label>
                <label>Input USD / 1M<input type="number" min="0" step="0.000001" value={form.input_cost_per_million} onChange={(e) => setForm({ ...form, input_cost_per_million: e.target.value })} /></label>
                <label>Output USD / 1M<input type="number" min="0" step="0.000001" value={form.output_cost_per_million} onChange={(e) => setForm({ ...form, output_cost_per_million: e.target.value })} /></label>
              </div>
              <label className="toggle-row">
                <input
                  type="checkbox"
                  checked={form.tiered_pricing}
                  onChange={(event) => setForm({
                    ...form,
                    tiered_pricing: event.target.checked,
                    pricing_ranges: event.target.checked && !form.tiered_pricing
                      ? defaultPricingRanges(form.input_cost_per_million, form.output_cost_per_million)
                      : form.pricing_ranges.length ? form.pricing_ranges : defaultPricingRanges()
                  })}
                />
                Use pricing ranges
              </label>
              {form.tiered_pricing ? (
                <div className="pricing-ranges">
                  <p className="field-note">LiteLLM uses the first range as the base rate. Additional ranges are for display. When active, the Huawei callback bills Huawei MaaS using catalog rates.</p>
                  {form.pricing_ranges.map((range, index) => (
                    <div className="pricing-range" key={index}>
                      <label>From tokens<input aria-label={`Range ${index + 1} from tokens`} type="number" min="0" step="1" value={range.start} onChange={(e) => updatePricingRange(index, { start: e.target.value })} required /></label>
                      <label>To tokens<input aria-label={`Range ${index + 1} to tokens`} type="number" min="1" step="1" value={range.end} onChange={(e) => updatePricingRange(index, { end: e.target.value })} required /></label>
                      <label>Input USD / 1M<input aria-label={`Range ${index + 1} input USD per 1M`} type="number" min="0" step="0.000001" value={range.input_cost_per_million} onChange={(e) => updatePricingRange(index, { input_cost_per_million: e.target.value })} required /></label>
                      <label>Output USD / 1M<input aria-label={`Range ${index + 1} output USD per 1M`} type="number" min="0" step="0.000001" value={range.output_cost_per_million} onChange={(e) => updatePricingRange(index, { output_cost_per_million: e.target.value })} required /></label>
                      <button type="button" className="icon danger" aria-label={`Remove pricing range ${index + 1}`} title={`Remove pricing range ${index + 1}`} onClick={() => removePricingRange(index)} disabled={form.pricing_ranges.length === 1}><Trash2 size={16} /></button>
                    </div>
                  ))}
                  <button type="button" className="secondary pricing-add" onClick={addPricingRange}><Plus size={16} /> Add range</button>
                </div>
              ) : null}
            </fieldset>
            <div className="modal-actions"><button type="button" className="secondary" onClick={closeModelModal} disabled={saving}>Cancel</button><button className="primary" disabled={saving}>{saving ? "Saving" : editingModel ? "Save changes" : modelDialog}</button></div>
          </form>
        </Modal>
      ) : null}
      {loadError ? <ResourceError error={loadError} retry={reload} /> : loading ? <EmptyState text="Loading models" /> : !models.length ? <EmptyState text="No models configured." /> : (
        <ModelsTable models={models} busy={syncing || deleting} onEdit={openEditModel} onDelete={deleteModel} />
      )}
    </section>
  );
}

const ModelsTable = memo(function ModelsTable({ models, busy, onEdit, onDelete }: {
  models: ModelInfo[];
  busy: boolean;
  onEdit: (model: ModelInfo) => void;
  onDelete: (model: ModelInfo) => void;
}) {
  return (
    <table className="models-table">
      <thead><tr><th>Name</th><th>Upstream</th><th>Provider</th><th>Vision</th><th>Max input</th><th>Max output</th><th>Input / 1M</th><th>Output / 1M</th><th className="management-actions-heading">Actions</th></tr></thead>
      <tbody>{models.map((model) => (
        <tr key={model.model_info?.id || model.model_name}>
          <td data-label="Name"><span>
            <span className="model-identifier" title={model.model_name}>{model.model_name}</span>
            {model.display_name && model.display_name !== model.model_name && <small className="muted model-identifier" title={model.display_name}>{model.display_name}</small>}
          </span></td>
          <td data-label="Upstream"><span className="model-identifier" title={model.litellm_params?.model}>{model.litellm_params?.model || "-"}</span></td>
          <td data-label="Provider" title={rawProviderLabel(model)}>{providerLabel(model)}</td>
          <td data-label="Vision">{(model.model_info?.huawei_maas?.supports_vision ?? model.model_info?.supports_vision) ? "Yes" : "No"}</td>
          <td data-label="Max input"><TokenCount value={model.model_info?.max_input_tokens} /></td>
          <td data-label="Max output"><TokenCount value={model.model_info?.max_output_tokens} /></td>
          <td data-label="Input / 1M">{perMillion(model.model_info?.input_cost_per_token)}</td>
          <td data-label="Output / 1M">{perMillion(model.model_info?.output_cost_per_token)}</td>
          <td data-label="Actions">
            <div className="row-actions">
              <button className="icon" onClick={() => onEdit(model)} aria-label="Edit model" title={model.model_info?.id ? "Edit model" : "Model identifier unavailable"} disabled={busy || !model.model_info?.id}><Pencil size={16} /></button>
              <button className="icon danger" onClick={() => onDelete(model)} aria-label="Delete model" title="Delete model" disabled={busy || !model.model_info?.id}><Trash2 size={16} /></button>
            </div>
          </td>
        </tr>
      ))}</tbody>
    </table>
  );
});

const compactTokens = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const unitPrice = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 6 });

function TokenCount({ value }: { value?: number }) {
  if (value == null) return "—";
  const exact = `${value.toLocaleString()} tokens`;
  return <span title={exact} aria-label={exact}>{value >= 10_000 ? compactTokens.format(value) : value.toLocaleString()}</span>;
}

function perMillion(value?: number): string {
  return value == null ? "—" : unitPrice.format(value * 1_000_000);
}

function providerLabel(model: ModelInfo): string {
  const rawProvider = model.litellm_params?.custom_llm_provider || model.model_info?.litellm_provider || "";
  if (rawProvider === "openai" && isHuaweiMaaSModel(model)) return "Huawei Cloud MaaS";
  if (rawProvider === "openrouter") return "OpenRouter";
  return rawProvider || "—";
}

function rawProviderLabel(model: ModelInfo): string {
  const rawProvider = model.litellm_params?.custom_llm_provider || model.model_info?.litellm_provider || "";
  return rawProvider && providerLabel(model) !== rawProvider ? `LiteLLM provider: ${rawProvider}` : "";
}

function isHuaweiMaaSModel(model: ModelInfo): boolean {
  const apiBase = model.litellm_params?.api_base || "";
  const apiKey = model.litellm_params?.api_key || "";
  return apiBase.includes("modelarts-maas") || apiKey.includes("HUAWEI_MAAS_API_KEY");
}
