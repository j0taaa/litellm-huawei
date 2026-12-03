import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Pencil, Plus, RefreshCcw, Search, Trash2, XCircle } from "lucide-react";
import type { AvailableSearchProvider, SearchTool } from "../../shared/types";
import { api, messageFor, useResource } from "../api";
import { DeleteConfirmation, EmptyState, Header, Modal, ResourceError } from "../components";

type SearchToolForm = {
  search_tool_name: string;
  search_provider: string;
  api_key: string;
  api_base: string;
  timeout: string;
  max_retries: string;
  description: string;
};

type TestResult = {
  status?: string;
  message?: string;
  test_query?: string;
  results_count?: number;
  error_type?: string;
};

const defaultForm: SearchToolForm = {
  search_tool_name: "",
  search_provider: "",
  api_key: "",
  api_base: "",
  timeout: "",
  max_retries: "",
  description: ""
};

export function SearchToolsPage() {
  const [pendingDelete, setPendingDelete] = useState<SearchTool | null>(null);
  const { data, loading, error: loadError, reload } = useResource<{ search_tools?: SearchTool[] }>("/api/search-tools");
  const providersResource = useResource<{ providers?: AvailableSearchProvider[] }>("/api/search-tools/providers");
  const [modalOpen, setModalOpen] = useState(false);
  const [editingTool, setEditingTool] = useState<SearchTool | null>(null);
  const [form, setForm] = useState<SearchToolForm>(defaultForm);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [error, setError] = useState("");
  const testRequest = useRef<AbortController | null>(null);
  const searchTools = data?.search_tools || [];
  const providers = providersResource.data?.providers || [];
  const existingProvider = editingTool?.litellm_params.search_provider;
  const requiresReplacementKey = Boolean(editingTool?.has_api_key);
  const pendingDeleteId = pendingDelete?.search_tool_id;
  const canTest = Boolean(form.search_provider && form.api_key.trim());

  useEffect(() => () => testRequest.current?.abort(), []);

  function openCreateTool() {
    setEditingTool(null);
    setForm(defaultForm);
    setTestResult(null);
    setError("");
    setModalOpen(true);
  }

  function openEditTool(tool: SearchTool) {
    setEditingTool(tool);
    setForm(formFromTool(tool));
    setTestResult(null);
    setError("");
    setModalOpen(true);
  }

  function closeModal() {
    clearConnectionTest();
    setModalOpen(false);
    setEditingTool(null);
    setForm(defaultForm);
    setError("");
  }

  function clearConnectionTest() {
    testRequest.current?.abort();
    testRequest.current = null;
    setTesting(false);
    setTestResult(null);
  }

  function updateConnection(patch: Partial<SearchToolForm>) {
    clearConnectionTest();
    setForm({ ...form, ...patch });
  }

  async function saveTool(event: React.FormEvent) {
    event.preventDefault();
    if (saving || testing || !form.search_provider || (requiresReplacementKey && !form.api_key.trim())) return;
    setSaving(true);
    setError("");
    try {
      const payload = formPayload(form);
      if (editingTool?.search_tool_id) {
        await api(`/api/search-tools/${encodeURIComponent(editingTool.search_tool_id)}`, { method: "PUT", body: payload });
      } else {
        await api("/api/search-tools", { method: "POST", body: payload });
      }
      closeModal();
      reload();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Failed to save search tool");
    } finally {
      setSaving(false);
    }
  }

  async function testConnection() {
    if (!canTest || testing || saving) return;
    const controller = new AbortController();
    testRequest.current = controller;
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api<TestResult>("/api/search-tools/test-connection", {
        method: "POST",
        signal: controller.signal,
        body: { litellm_params: formPayload(form).litellm_params }
      });
      if (!controller.signal.aborted) setTestResult(result);
    } catch (failure) {
      if (!controller.signal.aborted) setTestResult({ status: "error", message: messageFor(failure) });
    } finally {
      if (testRequest.current === controller) {
        testRequest.current = null;
        setTesting(false);
      }
    }
  }

  return (
    <section className="gateway-resource-page">
      <Header
        icon={<Search size={22} />}
        title="Search Tools"
        tone="blue"
        action={<div className="header-actions"><button className="secondary" onClick={() => { reload(); providersResource.reload(); }} disabled={loading}>
          <RefreshCcw size={16} /> {loading ? "Refreshing" : "Refresh"}
        </button><button className="primary" onClick={openCreateTool}><Plus size={16} /> Create search tool</button></div>}
      />
      {pendingDelete && pendingDeleteId && <DeleteConfirmation name={pendingDelete.search_tool_name} resource="search tool"
        onClose={() => setPendingDelete(null)} onDelete={async () => {
          await api(`/api/search-tools/${encodeURIComponent(pendingDeleteId)}`, { method: "DELETE" });
          reload();
        }} />}
      {modalOpen ? (
        <Modal title={editingTool ? "Edit search tool" : "Create search tool"} onClose={closeModal} busy={saving} className="gateway-resource-dialog">
          <form onSubmit={saveTool}>
            <fieldset className="modal-form management-fields" disabled={saving}>
              <label>Search tool name
                <input
                  value={form.search_tool_name}
                  onChange={(event) => setForm({ ...form, search_tool_name: event.target.value })}
                  pattern={"[A-Za-z0-9_\\-]+"}
                  title="Use letters, numbers, hyphens, and underscores."
                  placeholder="perplexity-search"
                  required
                />
              </label>
              <label>Search provider
                <select value={form.search_provider} onChange={(event) => updateConnection({ search_provider: event.target.value })}
                  disabled={providersResource.loading || providers.length === 0} required>
                  <option value="">{providersResource.loading ? "Loading providers…" : providers.length ? "Select provider" : "No providers available"}</option>
                  {existingProvider && !providers.some((provider) => provider.provider_name === existingProvider) &&
                    <option value={existingProvider}>{existingProvider}</option>}
                  {providers.map((provider) => (
                    <option key={provider.provider_name} value={provider.provider_name}>{provider.ui_friendly_name}</option>
                  ))}
                </select>
              </label>
              {providersResource.error && <div className="wide-field"><ResourceError error={providersResource.error} retry={providersResource.reload} /></div>}
              <label>API key
                <input type="password" autoComplete="new-password" value={form.api_key} onChange={(event) => updateConnection({ api_key: event.target.value })}
                  required={requiresReplacementKey} aria-describedby={requiresReplacementKey ? "search-api-key-help" : undefined}
                  placeholder={editingTool ? "Enter a replacement key" : "Provider API key"} />
                {requiresReplacementKey && <small className="field-note" id="search-api-key-help">Enter the provider API key again to save changes.</small>}
              </label>
              <label>API base
                <input value={form.api_base} onChange={(event) => updateConnection({ api_base: event.target.value })} placeholder="Optional provider API base" />
              </label>
              <label>Timeout seconds
                <input type="number" min="0.1" step="0.1" value={form.timeout} onChange={(event) => updateConnection({ timeout: event.target.value })} />
              </label>
              <label>Max retries
                <input type="number" min="0" step="1" value={form.max_retries} onChange={(event) => updateConnection({ max_retries: event.target.value })} />
              </label>
              <label className="wide-field">Description
                <textarea value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder="Optional description" />
              </label>
              <div className="modal-actions search-tool-actions">
                {testResult && <ConnectionResult result={testResult} />}
                {error && <div className="error" role="alert">{error}</div>}
                {!canTest && <p className="field-note compact" id="search-test-help">Select a provider and enter its API key to test the connection.</p>}
                <button type="button" className="secondary" onClick={testConnection} disabled={testing || !canTest} aria-describedby={!canTest ? "search-test-help" : undefined}>{testing ? "Testing" : "Test connection"}</button>
                <button type="button" className="secondary" onClick={closeModal}>Cancel</button>
                <button className="primary" disabled={testing || !form.search_provider || (requiresReplacementKey && !form.api_key.trim())}>{saving ? "Saving" : editingTool ? "Save changes" : "Create search tool"}</button>
              </div>
            </fieldset>
          </form>
        </Modal>
      ) : null}
      {loadError ? <ResourceError error={loadError} retry={reload} /> : loading ? <p className="management-state" role="status">Loading search tools…</p> : searchTools.length ? (
        <table>
          <thead><tr><th>Name</th><th>Provider</th><th>Source</th><th>Created</th><th>Updated</th><th>Description</th><th scope="col" className="management-actions-heading">Actions</th></tr></thead>
          <tbody>{searchTools.map((tool) => {
            const source = tool.is_from_config ? "Configuration" : "Database";
            return (
              <tr key={tool.search_tool_id || tool.search_tool_name}>
                <td data-label="Name">{tool.search_tool_name}</td>
                <td data-label="Provider">{providerLabel(providers, tool.litellm_params.search_provider)}</td>
                <td data-label="Source"><span className={tool.is_from_config ? "status neutral" : "status active"}>{source}</span></td>
                <td data-label="Created">{formatDate(tool.created_at)}</td>
                <td data-label="Updated">{formatDate(tool.updated_at)}</td>
                <td data-label="Description">{tool.search_tool_info?.description || "—"}</td>
                <td data-label="Actions">
                  <div className="row-actions">
                    <button className="icon" aria-label="Edit search tool" onClick={() => openEditTool(tool)} title="Edit search tool" disabled={tool.is_from_config || !tool.search_tool_id}><Pencil size={16} /></button>
                    <button className="icon danger" aria-label="Delete search tool" onClick={() => setPendingDelete(tool)} title="Delete search tool" disabled={tool.is_from_config || !tool.search_tool_id}><Trash2 size={16} /></button>
                  </div>
                </td>
              </tr>
            );
          })}</tbody>
        </table>
      ) : <EmptyState text="No search tools configured" />}
    </section>
  );
}

function ConnectionResult({ result }: { result: TestResult }) {
  const ok = result.status === "success";
  return (
    <div className={ok ? "notice search-test-result" : "error search-test-result"} role={ok ? "status" : "alert"}>
      <strong>{ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}{ok ? "Connection successful" : "Connection failed"}</strong>
      <span>{result.message || (ok ? "The provider returned search results." : "The provider could not be reached.")}</span>
      {result.test_query ? <small>Test query: {result.test_query}</small> : null}
      {typeof result.results_count === "number" ? <small>Results: {result.results_count}</small> : null}
      {result.error_type ? <small>Error type: {result.error_type}</small> : null}
    </div>
  );
}

function formFromTool(tool: SearchTool): SearchToolForm {
  return {
    search_tool_name: tool.search_tool_name,
    search_provider: tool.litellm_params.search_provider,
    api_key: "",
    api_base: stringValue(tool.litellm_params.api_base),
    timeout: stringValue(tool.litellm_params.timeout),
    max_retries: stringValue(tool.litellm_params.max_retries),
    description: stringValue(tool.search_tool_info?.description)
  };
}

function formPayload(form: SearchToolForm): SearchTool {
  return {
    search_tool_name: form.search_tool_name.trim(),
    litellm_params: {
      search_provider: form.search_provider,
      ...(form.api_key ? { api_key: form.api_key } : {}),
      ...(form.api_base ? { api_base: form.api_base } : {}),
      ...(form.timeout ? { timeout: Number(form.timeout) } : {}),
      ...(form.max_retries ? { max_retries: Number(form.max_retries) } : {})
    },
    ...(form.description ? { search_tool_info: { description: form.description } } : {})
  };
}

function providerLabel(providers: AvailableSearchProvider[], providerName: string) {
  return providers.find((provider) => provider.provider_name === providerName)?.ui_friendly_name || providerName || "-";
}

function formatDate(value: string | undefined) {
  return value ? new Date(value).toLocaleDateString() : "-";
}

function stringValue(value: unknown) {
  return value == null ? "" : String(value);
}
