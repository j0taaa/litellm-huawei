import { useRef, useState } from "react";
import { Pencil, Plus, RefreshCcw, Regex, Trash2 } from "lucide-react";
import type { PromptPolicy, PromptPolicyRule } from "../../shared/types";
import { api, messageFor, useResource } from "../api";
import { DeleteConfirmation, EmptyState, Header, KeyAssignments, Modal, ResourceError, TeamAssignments } from "../components";
import { defaultPolicyForm, defaultPolicyRule, policyFormFromPolicy, policyPayload } from "../form-state";
import type { PolicyFormState } from "../types";
import { toggleValue } from "../utils";

export function PoliciesPage() {
  const [mutationError, setMutationError] = useState("");
  const [removedOnSave, setRemovedOnSave] = useState(0);
  const [pendingDelete, setPendingDelete] = useState<PromptPolicy | null>(null);
  const { data, loading, error: loadError, reload } = useResource<{ policies: PromptPolicy[]; removedAssignments?: number }>("/api/prompt-policies");
  const [modalOpen, setModalOpen] = useState(false);
  const [editingPolicy, setEditingPolicy] = useState<PromptPolicy | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<PolicyFormState>(defaultPolicyForm);
  const nextRuleFocus = useRef<number | null>(null);
  const addRuleButton = useRef<HTMLButtonElement>(null);
  const policies = data?.policies || [];

  function openCreatePolicy() {
    setMutationError("");
    setEditingPolicy(null);
    setForm(defaultPolicyForm);
    setModalOpen(true);
  }

  function openEditPolicy(policy: PromptPolicy) {
    setMutationError("");
    setEditingPolicy(policy);
    setForm(policyFormFromPolicy(policy));
    setModalOpen(true);
  }

  function closePolicyModal() {
    setModalOpen(false);
    setEditingPolicy(null);
    setForm(defaultPolicyForm);
  }

  function updateRule(index: number, patch: Partial<PromptPolicyRule>) {
    setForm({ ...form, rules: form.rules.map((rule, ruleIndex) => ruleIndex === index ? { ...rule, ...patch } : rule) });
  }

  function addRule() {
    nextRuleFocus.current = form.rules.length;
    setForm({ ...form, rules: [...form.rules, { ...defaultPolicyRule }] });
  }

  function removeRule(index: number) {
    if (form.rules.length > 1) nextRuleFocus.current = Math.min(index, form.rules.length - 2);
    else addRuleButton.current?.focus();
    setForm({ ...form, rules: form.rules.filter((_rule, ruleIndex) => ruleIndex !== index) });
  }

  function togglePolicyAssignment(kind: "keyAssignments" | "teamAssignments", id: string) {
    const values = form[kind];
    setForm({ ...form, [kind]: values.includes(id) ? values.filter((value) => value !== id) : [...values, id] });
  }

  async function savePolicy(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setMutationError("");
    setSaving(true);
    try {
      const body = {
        ...policyPayload(form),
        assignments: [
          ...form.teamAssignments.map((target_id) => ({ target_type: "team", target_id })),
          ...form.keyAssignments.map((target_id) => ({ target_type: "key", target_id }))
        ]
      };
      const result = editingPolicy
        ? await api<{ removedAssignments?: number }>(`/api/prompt-policies/${encodeURIComponent(editingPolicy.id)}`, { method: "PATCH", body })
        : await api<{ removedAssignments?: number }>("/api/prompt-policies", { method: "POST", body });
      setRemovedOnSave(result?.removedAssignments ?? 0);
      closePolicyModal();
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
        icon={<Regex size={22} />}
        title="Policies"
        tone="blue"
        action={<div className="header-actions"><button className="secondary" onClick={reload} disabled={loading}><RefreshCcw size={16} /> {loading ? "Refreshing" : "Refresh"}</button><button className="primary" onClick={openCreatePolicy}><Plus size={16} /> Create policy</button></div>}
      />
      {pendingDelete && <DeleteConfirmation name={pendingDelete.name} resource="policy" onClose={() => setPendingDelete(null)} onDelete={async () => {
        await api(`/api/prompt-policies/${encodeURIComponent(pendingDelete.id)}`, { method: "DELETE" });
        reload();
      }} />}
      {modalOpen ? (
        <Modal title={editingPolicy ? "Edit policy" : "Create policy"} onClose={closePolicyModal} busy={saving} className="gateway-resource-dialog">
          <form onSubmit={savePolicy}>
            <fieldset className="modal-form management-fields" disabled={saving}>
              <label>Name<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required /></label>
              <label>Description<input value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /></label>
              <label className="toggle-row"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} /> <span>Enabled</span></label>
              <fieldset className="config-section">
                <legend className="field-label">Rules</legend>
                {form.rules.length === 0 && <p className="field-note compact">No rules configured.</p>}
                <div className="rule-stack">
                  {form.rules.map((rule, index) => (
                    <fieldset className="rule-editor" key={index}>
                      <legend className="field-label">Rule {index + 1}</legend>
                      <div className="rule-editor-head">
                        <label className="toggle-row"><input type="checkbox" checked={rule.enabled} onChange={(event) => updateRule(index, { enabled: event.target.checked })} /> <span>Rule enabled</span></label>
                        <button type="button" className="icon danger" aria-label={`Remove rule ${index + 1}`} onClick={() => removeRule(index)} title="Remove rule"><Trash2 size={16} /></button>
                      </div>
                      <div className="config-grid">
                        <label>Rule name<input ref={(input) => {
                          if (input && nextRuleFocus.current === index) {
                            nextRuleFocus.current = null;
                            input.focus();
                          }
                        }} value={rule.name} onChange={(event) => updateRule(index, { name: event.target.value })} required /></label>
                        <label>Action
                          <select value={rule.action} onChange={(event) => updateRule(index, { action: event.target.value as PromptPolicyRule["action"] })}>
                            <option value="redact">Redact</option>
                            <option value="block">Block</option>
                            <option value="append">Append</option>
                          </select>
                        </label>
                      </div>
                      <label>Regex pattern<input className="regex-pattern" value={rule.pattern} onChange={(event) => updateRule(index, { pattern: event.target.value })} autoCapitalize="none" spellCheck={false} required /></label>
                      <div className="weekday-checks regex-flags" role="group" aria-label="Regex flags">
                        <label className="weekday-check"><input type="checkbox" checked={rule.flags.includes("ignore_case")} onChange={() => updateRule(index, { flags: toggleValue(rule.flags, "ignore_case") })} /><span>Ignore case</span></label>
                        <label className="weekday-check"><input type="checkbox" checked={rule.flags.includes("multiline")} onChange={() => updateRule(index, { flags: toggleValue(rule.flags, "multiline") })} /><span>Multiline</span></label>
                        <label className="weekday-check"><input type="checkbox" checked={rule.flags.includes("dotall")} onChange={() => updateRule(index, { flags: toggleValue(rule.flags, "dotall") })} /><span>Dotall</span></label>
                      </div>
                      {rule.action === "redact" ? <label>Replacement<input value={rule.replacement || ""} onChange={(event) => updateRule(index, { replacement: event.target.value })} placeholder="[REDACTED]" /></label> : null}
                      {rule.action === "append" ? <label>Append text<textarea value={rule.append_text || ""} onChange={(event) => updateRule(index, { append_text: event.target.value })} required /></label> : null}
                    </fieldset>
                  ))}
                </div>
                <button type="button" ref={addRuleButton} className="secondary add-policy-rule" onClick={addRule} disabled={form.rules.length >= 64}>
                  <Plus size={16} /> Add rule
                </button>
              </fieldset>
              <TeamAssignments selected={form.teamAssignments} onToggle={(id) => togglePolicyAssignment("teamAssignments", id)} />
              <KeyAssignments selected={form.keyAssignments} onToggle={(id) => togglePolicyAssignment("keyAssignments", id)} />
              <div className="modal-actions">
                {mutationError && <div className="error" role="alert">{mutationError}</div>}
                <button type="button" className="secondary" onClick={closePolicyModal}>Cancel</button>
                <button className="primary">{saving ? "Saving" : editingPolicy ? "Save changes" : "Create policy"}</button>
              </div>
            </fieldset>
          </form>
        </Modal>
      ) : null}
      {removedOnSave + (data?.removedAssignments ?? 0) > 0 &&
        <p role="status">Removed {removedOnSave + (data?.removedAssignments ?? 0)} assignments to deleted keys or teams.</p>}
      {loadError ? <ResourceError error={loadError} retry={reload} /> : loading ? <p className="management-state" role="status">Loading policies…</p> : policies.length ? (
        <table>
          <thead><tr><th>Name</th><th>Status</th><th>Rules</th><th>Keys</th><th>Teams</th><th>Description</th><th scope="col" className="management-actions-heading">Actions</th></tr></thead>
          <tbody>{policies.map((policy) => (
            <tr key={policy.id}>
              <td data-label="Name">{policy.name}</td>
              <td data-label="Status"><span className={policy.enabled ? "status active" : "status neutral"}>{policy.enabled ? "Enabled" : "Disabled"}</span></td>
              <td data-label="Rules">{policy.rules.length}</td>
              <td data-label="Keys">{policy.assignments.filter((assignment) => assignment.target_type === "key").length}</td>
              <td data-label="Teams">{policy.assignments.filter((assignment) => assignment.target_type === "team").length}</td>
              <td data-label="Description">{policy.description || "—"}</td>
              <td data-label="Actions">
                <div className="row-actions">
                  <button className="icon" aria-label="Edit policy" onClick={() => openEditPolicy(policy)} title="Edit policy"><Pencil size={16} /></button>
                  <button className="icon danger" aria-label="Delete policy" onClick={() => setPendingDelete(policy)} title="Delete policy"><Trash2 size={16} /></button>
                </div>
              </td>
            </tr>
          ))}</tbody>
        </table>
      ) : <EmptyState text="No policies yet" />}
    </section>
  );
}
