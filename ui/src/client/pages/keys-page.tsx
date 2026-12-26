import { useEffect, useState } from "react";
import { CalendarClock, Copy, KeyRound, Pencil, Plus, Power, RefreshCcw, Trash2 } from "lucide-react";
import type { ApiKeyListRow, ModelInfo, PromptPolicy, PromptSkill, SearchTool, TeamRow } from "../../shared/types";
import { api, messageFor, useKeys, useResource } from "../api";
import { EmptyState, Header, ResourceError, Modal, Pagination, StatusBadge } from "../components";
import { defaultKeyForm, keyFormFromRow, keyIdentifier, keyPayload, normalizeKeyRow, timezones, weekDays } from "../form-state";
import { ImageAnalysisControls } from "../image-analysis-controls";
import type { DurationUnit, KeyFormState } from "../types";
import { currency, mask } from "../utils";
import { WebSearchControls } from "../web-search-controls";
import { AssignmentField, CallbackSettingsNote } from "./keys-teams-fields";

export function KeysPage({ isAdmin, huaweiCallback }: { isAdmin: boolean; huaweiCallback: boolean }) {
  const [mutationError, setMutationError] = useState("");

  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const { data, loading, error: loadError, reload } = useKeys(page, search);
  const totalPages = Math.max(1, data?.total_pages ?? page);
  const models = useResource<{ data?: ModelInfo[] }>(isAdmin ? "/api/models" : null);
  const teamsResource = useResource<TeamRow[] | { teams?: TeamRow[]; data?: TeamRow[] }>(isAdmin ? "/api/teams" : null);
  const policiesResource = useResource<{ policies: PromptPolicy[] }>(isAdmin ? "/api/prompt-policies" : null);
  const skillsResource = useResource<{ skills: PromptSkill[] }>(isAdmin ? "/api/skills" : null);
  const searchToolsResource = useResource<{ search_tools?: SearchTool[] }>(isAdmin ? "/api/search-tools" : null);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<ApiKeyListRow | null>(null);
  const [cloningKey, setCloningKey] = useState<ApiKeyListRow | null>(null);
  const [creating, setCreating] = useState(false);
  const [togglingKey, setTogglingKey] = useState("");
  const [deletingKey, setDeletingKey] = useState("");
  const [form, setForm] = useState<KeyFormState>(defaultKeyForm);
  const keys = data?.keys || data?.data || [];
  const modelNames = [...new Set((models.data?.data || []).map((model) => model.model_name))];
  const teams = Array.isArray(teamsResource.data) ? teamsResource.data : teamsResource.data?.teams || teamsResource.data?.data || [];
  const policies = policiesResource.data?.policies || [];
  const skills = skillsResource.data?.skills || [];
  const searchTools = searchToolsResource.data?.search_tools || [];
  const scheduleInvalid = huaweiCallback && form.accessSchedule && form.accessDays.length === 0;

  const assignmentsPending = policiesResource.loading || skillsResource.loading;
  const assignmentsError = huaweiCallback && (policiesResource.error || skillsResource.error);
  const rowBusy = Boolean(togglingKey || deletingKey);
  const sourceKey = editingKey || cloningKey;
  const sourceTeamAlias = sourceKey && normalizeKeyRow(sourceKey).team_alias;
  const currentTeamMissing = form.team_id && !teams.some((team) => team.team_id === form.team_id);

  useEffect(() => {
    if (data && page > totalPages) setPage(totalPages);
  }, [data, page, totalPages]);

  async function copyCreatedKey() {
    if (!createdKey) return;
    try {
      await navigator.clipboard.writeText(createdKey);
      setCopied(true);
      setMutationError("");
    } catch {
      setMutationError("Could not copy the key. Select and copy it manually.");
    }
  }

  async function submitKey(event: React.FormEvent) {
    event.preventDefault();
    if (creating) return;
    setMutationError("");
    setCreating(true);
    const editingId = editingKey ? keyIdentifier(editingKey) : "";
    const payload = keyPayload(form, editingKey ? "edit" : cloningKey ? "clone" : "create", huaweiCallback);
    try {
      if (editingId) {
        await api(`/api/keys/${encodeURIComponent(editingId)}`, { method: "PATCH", body: payload });
        closeKeyModal();
      } else {
        const result = await api<Record<string, unknown>>("/api/keys", { method: "POST", body: payload });
        setCreatedKey(String(result.key || result.token || ""));
        setForm(defaultKeyForm);
      }
      reload();
    } catch (failure) {
      setMutationError(messageFor(failure));
    } finally {
      setCreating(false);
    }
  }

  function toggleAccessDay(day: number) {
    const nextDays = form.accessDays.includes(day)
      ? form.accessDays.filter((value) => value !== day)
      : [...form.accessDays, day].sort((left, right) => left - right);
    setForm({ ...form, accessDays: nextDays });
  }

  function openCreateModal() {
    setMutationError("");
    setForm(defaultKeyForm);
    setCreatedKey(null);
    setCopied(false);
    setEditingKey(null);
    setCloningKey(null);
    setCreateOpen(true);
  }

  function openEditModal(row: ApiKeyListRow) {
    setMutationError("");
    const key = keyIdentifier(row);
    setForm(keyFormFromRow(normalizeKeyRow(row), policies, key, skills));
    setCreatedKey(null);
    setCopied(false);
    setEditingKey(row);
    setCloningKey(null);
    setCreateOpen(true);
  }

  function openCloneModal(row: ApiKeyListRow) {
    setMutationError("");
    const key = keyIdentifier(row);
    const nextForm = keyFormFromRow(normalizeKeyRow(row), policies, key, skills);
    setForm({
      ...nextForm,
      key_alias: nextForm.key_alias ? `${nextForm.key_alias} copy` : "",
      blocked: false
    });
    setCreatedKey(null);
    setCopied(false);
    setEditingKey(null);
    setCloningKey(row);
    setCreateOpen(true);
  }

  function closeKeyModal() {
    setCreateOpen(false);
    setMutationError("");
    setCreatedKey(null);
    setCopied(false);
    setEditingKey(null);
    setCloningKey(null);
    setForm(defaultKeyForm);
  }

  async function deleteKey(row: ApiKeyListRow) {
    const key = keyIdentifier(row);
    if (!key || rowBusy) return;
    if (!window.confirm(`Delete ${keyLabel(row)}? This permanently revokes access for this key.`)) return;
    setMutationError("");
    setDeletingKey(key);
    try {
      await api("/api/keys", { method: "DELETE", body: { keys: [key] } });
      reload();
    } catch (failure) {
      setMutationError(messageFor(failure));
    } finally {
      setDeletingKey("");
    }
  }

  async function toggleKeyActive(row: ApiKeyListRow) {
    const key = keyIdentifier(row);
    if (!key || rowBusy) return;
    const blocked = Boolean(normalizeKeyRow(row).blocked);
    if (!blocked && !window.confirm(`Deactivate ${keyLabel(row)}? Requests using this key will be rejected until you reactivate it.`)) return;
    setTogglingKey(key);
    setMutationError("");
    try {
      await api(`/api/keys/${encodeURIComponent(key)}`, { method: "PATCH", body: { blocked: !blocked } });
      reload();
    } catch (failure) {
      setMutationError(messageFor(failure));
    } finally {
      setTogglingKey("");
    }
  }

  return (
    <section className="management-page keys-teams-models">
      <Header
        icon={<KeyRound size={22} />}
        title="Keys"
        tone="amber"
        action={<div className="header-actions"><button className="secondary" onClick={reload} disabled={loading || rowBusy}><RefreshCcw size={16} /> Refresh</button>{isAdmin && <button className="primary" onClick={openCreateModal} disabled={rowBusy}><Plus size={16} /> Create key</button>}</div>}
      />
      <label className="key-search">Search keys<input type="search" maxLength={256} placeholder="Alias or key hash" value={search}
        onChange={(event) => { setSearch(event.target.value); setPage(1); }} /></label>
      {mutationError && !createOpen && <div className="error" role="alert">{mutationError}</div>}
      {!createOpen && assignmentsError && <ResourceError error={assignmentsError} retry={() => {
        if (policiesResource.error) policiesResource.reload();
        if (skillsResource.error) skillsResource.reload();
      }} />}
      {createOpen ? (
        <Modal className="management-dialog keys-teams-models" title={createdKey !== null ? "Key created" : editingKey ? "Edit key" : cloningKey ? "Clone key" : "Create key"} onClose={closeKeyModal} busy={creating}>
          {createdKey !== null ? (
            <div className="modal-stack key-result">
              {mutationError && <div className="error" role="alert">{mutationError}</div>}
              {createdKey ? <>
                <p>Copy this key now. You can only view it once.</p>
                <div className="secret"><code>{createdKey}</code><button className="secondary" autoFocus onClick={() => void copyCreatedKey()}><Copy size={16} /> {copied ? "Copied" : "Copy key"}</button></div>
                <span className="visually-hidden" role="status">{copied ? "Key copied to clipboard" : ""}</span>
              </> : <p role="alert">The key was created, but the server did not return its value.</p>}
              <div className="modal-actions"><button className="primary" autoFocus={!createdKey} onClick={closeKeyModal}>Done</button></div>
            </div>
          ) : (
            <form className="modal-form management-form" onSubmit={submitKey}>
              {mutationError && <div className="error wide-field" role="alert">{mutationError}</div>}
              <label>Alias<input placeholder="Production app" value={form.key_alias} onChange={(e) => setForm({ ...form, key_alias: e.target.value })} /></label>
              <label>Team
                <select value={form.team_id} onChange={(e) => setForm({ ...form, team_id: e.target.value })} disabled={teamsResource.loading}>
                  <option value="">{teamsResource.loading ? "Loading teams…" : "No team"}</option>
                  {currentTeamMissing && <option value={form.team_id}>{sourceTeamAlias || form.team_id}</option>}
                  {teams.map((team) => <option key={team.team_id} value={team.team_id}>{team.team_alias || team.team_id}</option>)}
                </select>
              </label>
              {teamsResource.error && <div className="wide-field"><ResourceError error={teamsResource.error} retry={teamsResource.reload} /></div>}
              <label>Budget (USD)<input type="number" min="0" step="any" placeholder="Optional" value={form.max_budget} onChange={(e) => setForm({ ...form, max_budget: e.target.value })} /></label>
              <div className="expiration-field">
                <label className="toggle-row"><input type="checkbox" checked={form.resetBudget} onChange={(e) => setForm({ ...form, resetBudget: e.target.checked })} /> <span>Reset budget</span></label>
                {form.resetBudget ? (
                  <div className="duration-controls">
                    <label>Reset every
                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={form.budgetResetAmount}
                        onChange={(e) => setForm({ ...form, budgetResetAmount: Math.max(1, Number(e.target.value) || 1) })}
                      />
                    </label>
                    <label>Budget reset unit
                      <select value={form.budgetResetUnit} onChange={(e) => setForm({ ...form, budgetResetUnit: e.target.value as DurationUnit })}>
                        <option value="m">Minutes</option>
                        <option value="h">Hours</option>
                        <option value="d">Days</option>
                      </select>
                    </label>
                  </div>
                ) : (
                  <p className="field-note compact">Budget does not reset.</p>
                )}
              </div>
              {editingKey ? (
                <label className="toggle-row wide-field"><input type="checkbox" checked={form.blocked} onChange={(e) => setForm({ ...form, blocked: e.target.checked })} /> <span>Block key</span></label>
              ) : null}
              {!editingKey ? <div className="expiration-field wide-field">
                <label className="toggle-row"><input type="checkbox" checked={form.expires} onChange={(e) => setForm({ ...form, expires: e.target.checked })} /> <span>Set expiration</span></label>
                {form.expires ? (
                  <div className="duration-controls">
                    <label>Expires after
                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={form.durationAmount}
                        onChange={(e) => setForm({ ...form, durationAmount: Math.max(1, Number(e.target.value) || 1) })}
                      />
                    </label>
                    <label>Expiration unit
                      <select value={form.durationUnit} onChange={(e) => setForm({ ...form, durationUnit: e.target.value as DurationUnit | "s" })}>
                        <option value="s">Seconds</option>
                        <option value="m">Minutes</option>
                        <option value="h">Hours</option>
                        <option value="d">Days</option>
                      </select>
                    </label>
                  </div>
                ) : (
                  <p className="field-note compact">This key will not expire.</p>
                )}
              </div> : null}
              <fieldset className="config-section">
                <span className="field-label">Rate limits</span>
                <div className="config-grid">
                  <label>Max TPS<input type="number" min="0.01" step="any" placeholder="Optional" value={form.max_tps} onChange={(e) => setForm({ ...form, max_tps: e.target.value })} /></label>
                  <label>Max TPM<input type="number" min="1" step="1" placeholder="Optional" value={form.max_tpm} onChange={(e) => setForm({ ...form, max_tpm: e.target.value })} /></label>
                  <label>Max parallel<input type="number" min="1" step="1" placeholder="Optional" value={form.max_parallel_requests} onChange={(e) => setForm({ ...form, max_parallel_requests: e.target.value })} /></label>
                </div>
              </fieldset>
              {!huaweiCallback && <CallbackSettingsNote />}
              <fieldset className="config-section" disabled={!huaweiCallback}>
                <span className="field-label">Token quota</span>
                <label className="toggle-row"><input type="checkbox" checked={form.tokenBudget} onChange={(e) => setForm({ ...form, tokenBudget: e.target.checked })} /> <span>Set token quota</span></label>
                {form.tokenBudget ? (
                  <>
                    <div className="config-grid">
                      <label>Total token quota<input type="number" min="1" step="1" placeholder="Total tokens" value={form.tokenBudgetTokens} onChange={(e) => setForm({ ...form, tokenBudgetTokens: e.target.value })} required={form.tokenBudget} /></label>
                      <label className="toggle-row"><input type="checkbox" checked={form.tokenBudgetReset} onChange={(e) => setForm({ ...form, tokenBudgetReset: e.target.checked })} /> <span>Reset token quota</span></label>
                    </div>
                    {form.tokenBudgetReset ? (
                      <div className="duration-controls">
                        <label>Token reset every
                          <input
                            type="number"
                            min="1"
                            step="1"
                            value={form.tokenBudgetResetAmount}
                            onChange={(e) => setForm({ ...form, tokenBudgetResetAmount: Math.max(1, Number(e.target.value) || 1) })}
                          />
                        </label>
                        <label>Token reset unit
                          <select value={form.tokenBudgetResetUnit} onChange={(e) => setForm({ ...form, tokenBudgetResetUnit: e.target.value as DurationUnit | "s" })}>
                            <option value="s">Seconds</option>
                            <option value="m">Minutes</option>
                            <option value="h">Hours</option>
                            <option value="d">Days</option>
                          </select>
                        </label>
                      </div>
                    ) : (
                      <p className="field-note compact">Token quota does not reset.</p>
                    )}
                  </>
                ) : (
                  <p className="field-note compact">No total token quota is enforced.</p>
                )}
              </fieldset>
              <fieldset className="config-section" disabled={!huaweiCallback}>
                <span className="field-label section-title"><CalendarClock size={16} /> Access schedule</span>
                <label className="toggle-row"><input type="checkbox" checked={form.accessSchedule} onChange={(e) => setForm({ ...form, accessSchedule: e.target.checked })} /> <span>Restrict access by schedule</span></label>
                {form.accessSchedule ? (
                  <>
                    <div className="config-grid schedule-grid">
                      <label>Access timezone
                        <select value={form.accessTimezone} onChange={(e) => setForm({ ...form, accessTimezone: e.target.value })}>
                          {timezones.map((timezone) => <option key={timezone} value={timezone}>{timezone}</option>)}
                        </select>
                      </label>
                      <label className="toggle-row"><input type="checkbox" checked={form.accessHours} onChange={(e) => setForm({ ...form, accessHours: e.target.checked })} /> <span>Limit daily hours</span></label>
                    </div>
                    <div>
                      <span className="field-label">Allowed days</span>
                      <div className="weekday-checks">
                        {weekDays.map((day) => (
                          <label className="weekday-check" key={day.value}>
                            <input type="checkbox" checked={form.accessDays.includes(day.value)} onChange={() => toggleAccessDay(day.value)} />
                            <span>{day.label}</span>
                          </label>
                        ))}
                      </div>
                      {scheduleInvalid ? <p className="field-note danger-note">Select at least one allowed day.</p> : null}
                    </div>
                    {form.accessHours ? (
                      <div className="duration-controls">
                        <label>Start time<input type="time" value={form.accessStart} onChange={(e) => setForm({ ...form, accessStart: e.target.value })} required /></label>
                        <label>End time<input type="time" value={form.accessEnd} onChange={(e) => setForm({ ...form, accessEnd: e.target.value })} required /></label>
                      </div>
                    ) : (
                      <p className="field-note compact">Allowed days are available for the full day.</p>
                    )}
                  </>
                ) : (
                  <p className="field-note compact">This key can be used at any time.</p>
                )}
              </fieldset>
              <fieldset className="callback-controls" disabled={!huaweiCallback}>
                <WebSearchControls
                  value={form.webSearch}
                  onChange={(webSearch) => setForm({ ...form, webSearch })}
                  searchTools={searchTools}
                />
                <ImageAnalysisControls value={form} onChange={setForm} models={models.data?.data || []} />
              </fieldset>
              <AssignmentField title="Model access" resource={models}
                labels={modelNames.map((name) => ({ id: name, name }))}
                selected={form.models} onChange={(selected) => setForm({ ...form, models: selected })}
                emptyText="No models are configured." unselectedText="No models selected means this key can use all models." />
              <AssignmentField title="Prompt policies" resource={policiesResource} disabled={!huaweiCallback}
                labels={policies} selected={form.policyIds} onChange={(selected) => setForm({ ...form, policyIds: selected })}
                emptyText="No prompt policies are available." unselectedText="No key-specific prompt policies are assigned." />
              <AssignmentField title="Skills" resource={skillsResource} disabled={!huaweiCallback}
                labels={skills} selected={form.skillIds} onChange={(selected) => setForm({ ...form, skillIds: selected })}
                emptyText="No skills are available." unselectedText="No key-specific prompt skills are assigned." />
              <div className="modal-actions"><button type="button" className="secondary" onClick={closeKeyModal} disabled={creating}>Cancel</button><button className="primary" disabled={creating || scheduleInvalid}>{creating ? (editingKey ? "Saving" : cloningKey ? "Cloning" : "Creating") : (editingKey ? "Save changes" : cloningKey ? "Clone key" : "Create key")}</button></div>
            </form>
          )}
        </Modal>
      ) : null}
      {loadError ? <ResourceError error={loadError} retry={reload} /> : loading ? <EmptyState text="Loading keys" /> : !keys.length ? <EmptyState text={search.trim() ? "No keys match your search." : "No keys found."} /> : (
        <table>
          <thead><tr><th>Alias</th><th>Key</th><th>Owner</th><th>Team</th><th>Spend</th><th>Budget</th><th>Status</th>{isAdmin && <th className="management-actions-heading">Actions</th>}</tr></thead>
          <tbody>{keys.map((rawRow, index) => {
            const row = normalizeKeyRow(rawRow);
            const key = keyIdentifier(rawRow);
            const expiry = row.expires ? Date.parse(row.expires) : NaN;
            return (
            <tr key={`${key || row.key_name || index}`}>
              <td data-label="Alias">{row.key_alias || "Unnamed key"}</td>
              <td data-label="Key"><code>{mask(row.key_name || row.token)}</code></td>
              <td data-label="Owner">{row.user_id || "-"}</td>
              <td data-label="Team">{row.team_alias || teams.find((team) => team.team_id === row.team_id)?.team_alias || row.team_id || "-"}</td>
              <td data-label="Spend">{currency(row.spend || 0)}</td>
              <td data-label="Budget">{row.max_budget != null ? currency(row.max_budget) : "Unlimited"}</td>
              <td data-label="Status">{!row.blocked && expiry <= Date.now()
                ? <span className="status neutral" title={new Date(expiry).toLocaleString()}>Expired</span>
                : <StatusBadge blocked={Boolean(row.blocked)} />}</td>
              {isAdmin && <td data-label="Actions">
                <div className="row-actions">
                  <button className="icon" aria-label="Edit key" onClick={() => openEditModal(rawRow)} title={assignmentsPending ? "Loading key assignments…" : assignmentsError ? "Key assignments unavailable" : "Edit key"} disabled={!key || rowBusy || assignmentsPending || Boolean(assignmentsError)}><Pencil size={16} /></button>
                  <button className="icon" aria-label="Clone key" onClick={() => openCloneModal(rawRow)} title={assignmentsPending ? "Loading key assignments…" : assignmentsError ? "Key assignments unavailable" : "Clone key"} disabled={!key || rowBusy || assignmentsPending || Boolean(assignmentsError)}><Copy size={16} /></button>
                  <button className="icon" onClick={() => toggleKeyActive(rawRow)} title={row.blocked ? "Activate key" : "Deactivate key"} aria-label={row.blocked ? "Activate key" : "Deactivate key"} disabled={!key || rowBusy} aria-busy={togglingKey === key}><Power size={16} /></button>
                  <button className="icon danger" aria-label="Delete key" onClick={() => deleteKey(rawRow)} title="Delete key" disabled={!key || rowBusy} aria-busy={deletingKey === key}><Trash2 size={16} /></button>
                </div>
              </td>}
            </tr>
            );
          })}</tbody>
        </table>
      )}
      {!loading && !loadError && <div className="key-page-footer">
        {data?.total_count != null && <span className="muted">{data.total_count.toLocaleString()} {data.total_count === 1 ? "key" : "keys"}</span>}
        {totalPages > 1 && <Pagination page={page} pages={totalPages} onPage={setPage} />}
      </div>}
    </section>
  );
}

function keyLabel(rawRow: ApiKeyListRow): string {
  const row = normalizeKeyRow(rawRow);
  if (row.key_alias) return `key “${row.key_alias}”`;
  const identifier = row.key_name || keyIdentifier(rawRow);
  return identifier.length > 12 ? `key “${mask(identifier)}”` : "this key";
}
