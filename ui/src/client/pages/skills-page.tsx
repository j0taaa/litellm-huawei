import { useState } from "react";
import { BrainCircuit, Pencil, Plus, RefreshCcw, Trash2 } from "lucide-react";
import type { PromptSkill, TeamRow } from "../../shared/types";
import { api, messageFor, useResource } from "../api";
import { EmptyState, Header, ResourceError, KeyAssignments, Modal, StatusBadge } from "../components";
import { defaultSkillForm, skillFormFromSkill, skillPayload } from "../form-state";
import type { SkillFormState } from "../types";

export function SkillsPage() {
  const [mutationError, setMutationError] = useState("");
  const [removedOnSave, setRemovedOnSave] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const { data, loading, error: loadError, reload } = useResource<{ skills: PromptSkill[]; removedAssignments?: number }>("/api/skills");
  const teamsResource = useResource<TeamRow[] | { teams?: TeamRow[]; data?: TeamRow[] }>("/api/teams");
  const [modalOpen, setModalOpen] = useState(false);
  const [editingSkill, setEditingSkill] = useState<PromptSkill | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<SkillFormState>(defaultSkillForm);
  const skills = data?.skills || [];
  const teams = Array.isArray(teamsResource.data) ? teamsResource.data : teamsResource.data?.teams || teamsResource.data?.data || [];

  function openCreateSkill() {
    setMutationError("");
    setEditingSkill(null);
    setForm(defaultSkillForm);
    setModalOpen(true);
  }

  function openEditSkill(skill: PromptSkill) {
    setMutationError("");
    setEditingSkill(skill);
    setForm(skillFormFromSkill(skill));
    setModalOpen(true);
  }

  function closeSkillModal() {
    setModalOpen(false);
    setEditingSkill(null);
    setForm(defaultSkillForm);
  }

  function toggleAssignment(kind: "keyAssignments" | "teamAssignments", id: string) {
    const values = form[kind];
    setForm({ ...form, [kind]: values.includes(id) ? values.filter((value) => value !== id) : [...values, id] });
  }

  async function saveSkill(event: React.FormEvent) {
    event.preventDefault();
    setMutationError("");
    setSaving(true);
    try {
      const body = {
        ...skillPayload(form),
        assignments: [
          ...form.teamAssignments.map((target_id) => ({ target_type: "team", target_id })),
          ...form.keyAssignments.map((target_id) => ({ target_type: "key", target_id }))
        ]
      };
      const result = editingSkill
        ? await api<{ removedAssignments?: number }>(`/api/skills/${encodeURIComponent(editingSkill.id)}`, { method: "PATCH", body })
        : await api<{ removedAssignments?: number }>("/api/skills", { method: "POST", body });
      setRemovedOnSave(result?.removedAssignments ?? 0);
      closeSkillModal();
      reload();
    } catch (failure) {
      setMutationError(messageFor(failure));
    } finally {
      setSaving(false);
    }
  }

  async function deleteSkill(skill: PromptSkill) {
    if (deleting || !window.confirm(`Delete skill "${skill.name}"?`)) return;
    setMutationError("");
    setDeleting(true);
    try {
      await api(`/api/skills/${encodeURIComponent(skill.id)}`, { method: "DELETE" });
      reload();
    } catch (failure) {
      setMutationError(messageFor(failure));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <section>
      <Header
        icon={<BrainCircuit size={22} />}
        title="Skills"
        tone="green"
        action={<div className="header-actions"><button className="secondary" onClick={reload}><RefreshCcw size={16} /> Refresh</button><button className="primary" onClick={openCreateSkill}><Plus size={16} /> Create skill</button></div>}
      />
      {mutationError && !modalOpen && <div className="error" role="alert">{mutationError}</div>}
      {modalOpen ? (
        <Modal title={editingSkill ? "Edit skill" : "Create skill"} onClose={closeSkillModal}>
          <form className="modal-form" onSubmit={saveSkill}>
            {mutationError && <div className="error wide-field" role="alert">{mutationError}</div>}
            <label>Name<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required /></label>
            <label>Description<input value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /></label>
            <label className="toggle-row"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} /> <span>Enabled</span></label>
            <label className="wide-field">Instructions<textarea value={form.instructions} onChange={(event) => setForm({ ...form, instructions: event.target.value })} required /></label>
            <fieldset className="model-access">
              <span className="field-label">Assign to teams</span>
              <div className="model-checks">
                {teams.map((team) => (
                  <label className="model-check" key={team.team_id}>
                    <input type="checkbox" checked={form.teamAssignments.includes(team.team_id)} onChange={() => toggleAssignment("teamAssignments", team.team_id)} />
                    <span>{team.team_alias || team.team_id}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <KeyAssignments selected={form.keyAssignments} onToggle={(id) => toggleAssignment("keyAssignments", id)} />
            <div className="modal-actions"><button type="button" className="secondary" onClick={closeSkillModal}>Cancel</button><button className="primary" disabled={saving}>{saving ? "Saving" : editingSkill ? "Save changes" : "Create skill"}</button></div>
          </form>
        </Modal>
      ) : null}
      {removedOnSave + (data?.removedAssignments ?? 0) > 0 &&
        <p role="status">Removed {removedOnSave + (data?.removedAssignments ?? 0)} assignments to deleted keys or teams.</p>}
      {loadError ? <ResourceError error={loadError} retry={reload} /> : loading ? <EmptyState text="Loading skills" /> : (
        <table>
          <thead><tr><th>Name</th><th>Status</th><th>Keys</th><th>Teams</th><th>Description</th><th></th></tr></thead>
          <tbody>{skills.map((skill) => (
            <tr key={skill.id}>
              <td data-label="Name">{skill.name}</td>
              <td data-label="Status"><StatusBadge setting blocked={!skill.enabled} /></td>
              <td data-label="Keys">{skill.assignments.filter((assignment) => assignment.target_type === "key").length}</td>
              <td data-label="Teams">{skill.assignments.filter((assignment) => assignment.target_type === "team").length}</td>
              <td data-label="Description">{skill.description || "-"}</td>
              <td data-label="Actions">
                <div className="row-actions">
                  <button className="icon" aria-label="Edit skill" onClick={() => openEditSkill(skill)} title="Edit skill"><Pencil size={16} /></button>
                  <button className="icon danger" aria-label="Delete skill" onClick={() => deleteSkill(skill)} title="Delete skill" disabled={deleting}><Trash2 size={16} /></button>
                </div>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}
