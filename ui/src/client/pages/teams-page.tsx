import { useState } from "react";
import { CalendarClock, Pencil, Plus, Power, RefreshCcw, Trash2, Users } from "lucide-react";
import type { ModelInfo, PromptPolicy, PromptSkill, SearchTool, TeamRow } from "../../shared/types";
import { api, messageFor, useResource } from "../api";
import { EmptyState, Header, ResourceError, Modal, StatusBadge } from "../components";
import { defaultTeamForm, teamFormFromRow, teamPayload, timezones, weekDays } from "../form-state";
import { ImageAnalysisControls } from "../image-analysis-controls";
import type { DurationUnit, TeamFormState } from "../types";
import { currency } from "../utils";
import { WebSearchControls } from "../web-search-controls";
import { AssignmentField, CallbackSettingsNote } from "./keys-teams-fields";

export function TeamsPage({ huaweiCallback }: { huaweiCallback: boolean }) {
  const [mutationError, setMutationError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const { data, loading, error: loadError, reload } = useResource<TeamRow[] | { teams?: TeamRow[]; data?: TeamRow[] }>("/api/teams");
  const models = useResource<{ data?: ModelInfo[] }>("/api/models");
  const policiesResource = useResource<{ policies: PromptPolicy[] }>("/api/prompt-policies");
  const skillsResource = useResource<{ skills: PromptSkill[] }>("/api/skills");
  const searchToolsResource = useResource<{ search_tools?: SearchTool[] }>("/api/search-tools");
  const teams = Array.isArray(data) ? data : data?.teams || data?.data || [];
  const modelNames = [...new Set((models.data?.data || []).map((model) => model.model_name))];
  const policies = policiesResource.data?.policies || [];
  const skills = skillsResource.data?.skills || [];
  const searchTools = searchToolsResource.data?.search_tools || [];
  const [modalOpen, setModalOpen] = useState(false);
  const [editingTeam, setEditingTeam] = useState<TeamRow | null>(null);
  const [saving, setSaving] = useState(false);
  const [togglingTeam, setTogglingTeam] = useState("");
  const [form, setForm] = useState<TeamFormState>(defaultTeamForm);
  const scheduleInvalid = huaweiCallback && form.accessSchedule && form.accessDays.length === 0;

  const assignmentsPending = policiesResource.loading || skillsResource.loading;
  const assignmentsError = huaweiCallback && (policiesResource.error || skillsResource.error);
  const rowBusy = Boolean(togglingTeam || deleting);

  async function submitTeam(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setMutationError("");
    setSaving(true);
    try {
      const payload = teamPayload(form, Boolean(editingTeam), huaweiCallback);
      if (editingTeam) {
        await api(`/api/teams/${encodeURIComponent(editingTeam.team_id)}`, { method: "PATCH", body: payload });
      } else {
        await api("/api/teams", { method: "POST", body: payload });
      }
      closeTeamModal();
      reload();
    } catch (failure) {
      setMutationError(messageFor(failure));
    } finally {
      setSaving(false);
    }
  }

  async function deleteTeam(team: TeamRow) {
    if (rowBusy || !window.confirm(`Permanently delete team “${team.team_alias || team.team_id}”?`)) return;
    setMutationError("");
    setDeleting(true);
    try {
      await api(`/api/teams/${encodeURIComponent(team.team_id)}`, { method: "DELETE" });
      reload();
    } catch (failure) {
      setMutationError(messageFor(failure));
    } finally {
      setDeleting(false);
    }
  }

  async function toggleTeamActive(team: TeamRow) {
    if (rowBusy) return;
    setTogglingTeam(team.team_id);
    setMutationError("");
    try {
      await api(`/api/teams/${encodeURIComponent(team.team_id)}`, { method: "PATCH", body: { blocked: !Boolean(team.blocked) } });
      reload();
    } catch (failure) {
      setMutationError(messageFor(failure));
    } finally {
      setTogglingTeam("");
    }
  }

  function openCreateTeam() {
    setMutationError("");
    setEditingTeam(null);
    setForm(defaultTeamForm);
    setModalOpen(true);
  }

  function openEditTeam(team: TeamRow) {
    setMutationError("");
    setEditingTeam(team);
    setForm(teamFormFromRow(team, policies, skills));
    setModalOpen(true);
  }

  function closeTeamModal() {
    setModalOpen(false);
    setMutationError("");
    setEditingTeam(null);
    setForm(defaultTeamForm);
  }

  function toggleTeamAccessDay(day: number) {
    const nextDays = form.accessDays.includes(day)
      ? form.accessDays.filter((value) => value !== day)
      : [...form.accessDays, day].sort((left, right) => left - right);
    setForm({ ...form, accessDays: nextDays });
  }

  return (
    <section className="management-page keys-teams-models">
      <Header icon={<Users size={22} />} title="Teams" tone="violet" action={<div className="header-actions"><button className="secondary" onClick={reload} disabled={loading || rowBusy}><RefreshCcw size={16} /> Refresh</button><button className="primary" onClick={openCreateTeam} disabled={rowBusy}><Plus size={16} /> Create team</button></div>} />
      {mutationError && !modalOpen && <div className="error" role="alert">{mutationError}</div>}
      {!modalOpen && assignmentsError && <ResourceError error={assignmentsError} retry={() => {
        if (policiesResource.error) policiesResource.reload();
        if (skillsResource.error) skillsResource.reload();
      }} />}
      {modalOpen ? (
        <Modal className="management-dialog keys-teams-models" title={editingTeam ? "Edit team" : "Create team"} onClose={closeTeamModal} busy={saving}>
          <form className="modal-form management-form" onSubmit={submitTeam}>
            {mutationError && <div className="error wide-field" role="alert">{mutationError}</div>}
            <label className="wide-field">Alias<input placeholder="Platform team" value={form.team_alias} onChange={(e) => setForm({ ...form, team_alias: e.target.value })} /></label>
            <label>Budget (USD)<input type="number" min="0" step="any" placeholder="Optional" value={form.max_budget} onChange={(e) => setForm({ ...form, max_budget: e.target.value })} /></label>
            <div className="expiration-field">
              <label className="toggle-row"><input type="checkbox" checked={form.resetBudget} onChange={(e) => setForm({ ...form, resetBudget: e.target.checked })} /> <span>Reset budget</span></label>
              {form.resetBudget ? (
                <div className="duration-controls">
                  <label>Reset every<input type="number" min="1" step="1" value={form.budgetResetAmount} onChange={(e) => setForm({ ...form, budgetResetAmount: Math.max(1, Number(e.target.value) || 1) })} /></label>
                  <label>Budget reset unit
                    <select value={form.budgetResetUnit} onChange={(e) => setForm({ ...form, budgetResetUnit: e.target.value as DurationUnit })}>
                      <option value="m">Minutes</option>
                      <option value="h">Hours</option>
                      <option value="d">Days</option>
                    </select>
                  </label>
                </div>
              ) : <p className="field-note compact">Budget does not reset.</p>}
            </div>
            {editingTeam ? <label className="toggle-row wide-field"><input type="checkbox" checked={form.blocked} onChange={(e) => setForm({ ...form, blocked: e.target.checked })} /> <span>Block team</span></label> : null}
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
                      <label>Token reset every<input type="number" min="1" step="1" value={form.tokenBudgetResetAmount} onChange={(e) => setForm({ ...form, tokenBudgetResetAmount: Math.max(1, Number(e.target.value) || 1) })} /></label>
                      <label>Token reset unit
                        <select value={form.tokenBudgetResetUnit} onChange={(e) => setForm({ ...form, tokenBudgetResetUnit: e.target.value as DurationUnit | "s" })}>
                          <option value="s">Seconds</option>
                          <option value="m">Minutes</option>
                          <option value="h">Hours</option>
                          <option value="d">Days</option>
                        </select>
                      </label>
                    </div>
                  ) : <p className="field-note compact">Token quota does not reset.</p>}
                </>
              ) : <p className="field-note compact">No total token quota is enforced.</p>}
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
                          <input type="checkbox" checked={form.accessDays.includes(day.value)} onChange={() => toggleTeamAccessDay(day.value)} />
                          <span>{day.label}</span>
                        </label>
                      ))}
                    </div>
                    {scheduleInvalid ? <p className="field-note danger-note">Select at least one allowed day.</p> : null}
                  </div>
                  {form.accessHours ? <div className="duration-controls"><label>Start time<input type="time" value={form.accessStart} onChange={(e) => setForm({ ...form, accessStart: e.target.value })} required /></label><label>End time<input type="time" value={form.accessEnd} onChange={(e) => setForm({ ...form, accessEnd: e.target.value })} required /></label></div> : <p className="field-note compact">Allowed days are available for the full day.</p>}
                </>
              ) : <p className="field-note compact">This team can be used at any time.</p>}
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
              emptyText="No models are configured." unselectedText="No models selected means this team can use all models." />
            <AssignmentField title="Prompt policies" resource={policiesResource} disabled={!huaweiCallback}
              labels={policies} selected={form.policyIds} onChange={(selected) => setForm({ ...form, policyIds: selected })}
              emptyText="No prompt policies are available." unselectedText="No team prompt policies are assigned." />
            <AssignmentField title="Skills" resource={skillsResource} disabled={!huaweiCallback}
              labels={skills} selected={form.skillIds} onChange={(selected) => setForm({ ...form, skillIds: selected })}
              emptyText="No skills are available." unselectedText="No team prompt skills are assigned." />
            <div className="modal-actions"><button type="button" className="secondary" onClick={closeTeamModal} disabled={saving}>Cancel</button><button className="primary" disabled={saving || scheduleInvalid}>{saving ? "Saving" : editingTeam ? "Save changes" : "Create team"}</button></div>
          </form>
        </Modal>
      ) : null}
      {loadError ? <ResourceError error={loadError} retry={reload} /> : loading ? <EmptyState text="Loading teams" /> : !teams.length ? <EmptyState text="No teams yet." /> : (
        <table>
          <thead><tr><th>Team</th><th>Models</th><th>Spend</th><th>Budget</th><th>RPM</th><th>TPM</th><th>Status</th><th className="management-actions-heading">Actions</th></tr></thead>
          <tbody>{teams.map((team) => (
            <tr key={team.team_id}>
              <td data-label="Team"><span>{team.team_alias || "Unnamed team"}<code className="model-display muted">{team.team_id}</code></span></td>
              <td data-label="Models">{team.models?.length ? team.models.join(", ") : "All models"}</td>
              <td data-label="Spend">{currency(team.spend || 0)}</td>
              <td data-label="Budget">{team.max_budget != null ? currency(team.max_budget) : "Unlimited"}</td>
              <td data-label="RPM">{team.rpm_limit?.toLocaleString() ?? "—"}</td>
              <td data-label="TPM">{team.tpm_limit?.toLocaleString() ?? "—"}</td>
              <td data-label="Status"><StatusBadge blocked={Boolean(team.blocked)} /></td>
              <td data-label="Actions">
                <div className="row-actions">
                  <button className="icon" aria-label="Edit team" onClick={() => openEditTeam(team)} title={assignmentsPending ? "Loading team assignments…" : assignmentsError ? "Team assignments unavailable" : "Edit team"} disabled={rowBusy || assignmentsPending || Boolean(assignmentsError)}><Pencil size={16} /></button>
                  <button className="icon" onClick={() => toggleTeamActive(team)} title={team.blocked ? "Activate team" : "Deactivate team"} aria-label={team.blocked ? "Activate team" : "Deactivate team"} disabled={rowBusy} aria-busy={togglingTeam === team.team_id}><Power size={16} /></button>
                  <button className="icon danger" aria-label="Delete team" onClick={() => deleteTeam(team)} title="Delete team" disabled={rowBusy} aria-busy={deleting}><Trash2 size={16} /></button>
                </div>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}
