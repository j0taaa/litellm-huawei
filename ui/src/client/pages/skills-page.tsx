import { useState } from "react";
import { BrainCircuit, Pencil, Plus, RefreshCcw, Trash2 } from "lucide-react";
import type { PromptSkill } from "../../shared/types";
import { api, messageFor, useResource } from "../api";
import { DeleteConfirmation, EmptyState, Header, KeyAssignments, Modal, ResourceError, TeamAssignments } from "../components";
import { defaultSkillForm, skillFormFromSkill, skillPayload } from "../form-state";
import type { SkillFormState } from "../types";

export function SkillsPage() {
  const [mutationError, setMutationError] = useState("");
  const [removedOnSave, setRemovedOnSave] = useState(0);
  const [pendingDelete, setPendingDelete] = useState<PromptSkill | null>(null);
  const { data, loading, error: loadError, reload } = useResource<{ skills: PromptSkill[]; removedAssignments?: number }>("/api/skills");
  const [modalOpen, setModalOpen] = useState(false);
  const [editingSkill, setEditingSkill] = useState<PromptSkill | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<SkillFormState>(defaultSkillForm);
  const skills = data?.skills || [];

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
    if (saving) return;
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

  return (
    <section className="gateway-resource-page">
      <Header
        icon={<BrainCircuit size={22} />}
        title="Skills"
        tone="green"
        action={<div className="header-actions"><button className="secondary" onClick={reload} disabled={loading}><RefreshCcw size={16} /> {loading ? "Refreshing" : "Refresh"}</button><button className="primary" onClick={openCreateSkill}><Plus size={16} /> Create skill</button></div>}
      />
      {pendingDelete && <DeleteConfirmation name={pendingDelete.name} resource="skill" onClose={() => setPendingDelete(null)} onDelete={async () => {
        await api(`/api/skills/${encodeURIComponent(pendingDelete.id)}`, { method: "DELETE" });
        reload();
      }} />}
      {modalOpen ? (
        <Modal title={editingSkill ? "Edit skill" : "Create skill"} onClose={closeSkillModal} busy={saving} className="gateway-resource-dialog">
          <form onSubmit={saveSkill}>
            <fieldset className="modal-form management-fields" disabled={saving}>
              <label>Name<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required /></label>
              <label>Description<input value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /></label>
              <label className="toggle-row"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} /> <span>Enabled</span></label>
              <label className="wide-field">Instructions<textarea value={form.instructions} onChange={(event) => setForm({ ...form, instructions: event.target.value })} required /></label>
              <TeamAssignments selected={form.teamAssignments} onToggle={(id) => toggleAssignment("teamAssignments", id)} />
              <KeyAssignments selected={form.keyAssignments} onToggle={(id) => toggleAssignment("keyAssignments", id)} />
              <div className="modal-actions">
                {mutationError && <div className="error" role="alert">{mutationError}</div>}
                <button type="button" className="secondary" onClick={closeSkillModal}>Cancel</button>
                <button className="primary">{saving ? "Saving" : editingSkill ? "Save changes" : "Create skill"}</button>
              </div>
            </fieldset>
          </form>
        </Modal>
      ) : null}
      {removedOnSave + (data?.removedAssignments ?? 0) > 0 &&
        <p role="status">Removed {removedOnSave + (data?.removedAssignments ?? 0)} assignments to deleted keys or teams.</p>}
      {loadError ? <ResourceError error={loadError} retry={reload} /> : loading ? <p className="management-state" role="status">Loading skills…</p> : skills.length ? (
        <table>
          <thead><tr><th>Name</th><th>Status</th><th>Keys</th><th>Teams</th><th>Description</th><th scope="col" className="management-actions-heading">Actions</th></tr></thead>
          <tbody>{skills.map((skill) => (
            <tr key={skill.id}>
              <td data-label="Name">{skill.name}</td>
              <td data-label="Status"><span className={skill.enabled ? "status active" : "status neutral"}>{skill.enabled ? "Enabled" : "Disabled"}</span></td>
              <td data-label="Keys">{skill.assignments.filter((assignment) => assignment.target_type === "key").length}</td>
              <td data-label="Teams">{skill.assignments.filter((assignment) => assignment.target_type === "team").length}</td>
              <td data-label="Description">{skill.description || "—"}</td>
              <td data-label="Actions">
                <div className="row-actions">
                  <button className="icon" aria-label="Edit skill" onClick={() => openEditSkill(skill)} title="Edit skill"><Pencil size={16} /></button>
                  <button className="icon danger" aria-label="Delete skill" onClick={() => setPendingDelete(skill)} title="Delete skill"><Trash2 size={16} /></button>
                </div>
              </td>
            </tr>
          ))}</tbody>
        </table>
      ) : <EmptyState text="No skills yet" />}
    </section>
  );
}
