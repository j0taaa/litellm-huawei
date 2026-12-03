import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { LiteLLMClient } from "./litellm.js";

import { mutateMetadata, type KeyMetadataRow } from "./metadata-transaction.js";

export const ruleSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  pattern: z.string().min(1).max(512),
  flags: z.array(z.enum(["ignore_case", "multiline", "dotall"])).default([]),
  action: z.enum(["block", "redact", "append"]),
  replacement: z.string().optional(),
  append_text: z.string().optional()
}).superRefine((value, ctx) => {
  const regexError = validatePattern(value.pattern);
  if (regexError) ctx.addIssue({ code: "custom", message: regexError, path: ["pattern"] });
  if (value.action === "redact" && value.replacement === "") {
    ctx.addIssue({ code: "custom", message: "replacement cannot be empty", path: ["replacement"] });
  }
  if (value.action === "append" && !value.append_text) {
    ctx.addIssue({ code: "custom", message: "append text is required", path: ["append_text"] });
  }
});

function validatePattern(pattern: string): string | undefined {
  try { new RegExp(pattern, "u"); } catch { return "Invalid regular expression"; }
  // Groups may organize alternatives, but only individual characters/classes may repeat.
  // Reject Python/JS-specific group extensions, escapes and unbounded wildcard chains.
  const tokens = pattern.match(/\\.|\[(?:\\.|[^\]\\])*\]|\{\d+(?:,\d*)?\}|./gs) ?? [];
  let repeats = 0;
  let optionals = 0;
  for (const [index, token] of tokens.entries()) {
    if (token === "(" && tokens[index + 1] === "?" && tokens[index + 2] !== ":") {
      return "Use plain or noncapturing groups. Lookaround and inline flags are unsupported";
    }
    if (token === "?" && tokens[index - 1] === "(") continue;
    if (/^\\(?:[1-9pPkKcCuUxX]|0\d)/.test(token) || /^\[/.test(token) && /\\[pPcCuU]/.test(token)) {
      return "Use portable character classes and literal characters instead of this escape";
    }
    if (!/^(?:[*+?]|\{)/.test(token)) continue;
    const previous = tokens[index - 1];
    if (token === "?" && previous && /^(?:[*+?]|\{)/.test(previous)) continue;
    if (previous === ")") return "Repeating a group is unsupported. Repeat individual characters or classes";
    if (token.startsWith("{") && (token.match(/\d+/g) ?? []).some((n) => Number(n) > 256)) {
      return "A repeat cannot exceed 256 characters";
    }
    if (token === "?" && ++optionals > 6) return "Use at most six optional elements in a pattern";
    if (token !== "?" && ++repeats > 2) return "Use at most two repetitions in a pattern";
  }
  return undefined;
}

export const policyInputSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional().default(""),
  enabled: z.boolean().default(true),
  rules: z.array(ruleSchema).max(64).default([])
});

export const assignmentInputSchema = z.object({
  assignments: z.array(z.object({
    target_type: z.enum(["key", "team"]),
    target_id: z.string().min(1)
  })).default([])
});

export type PromptPolicyInput = z.infer<typeof policyInputSchema>;
export type PromptPolicyAssignment = z.infer<typeof assignmentInputSchema>["assignments"][number];

type PromptPolicyRow = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  rules: unknown;
  created_at: Date;
  updated_at: Date;
};

type AssignmentRow = {
  policy_id: string;
  target_type: "key" | "team";
  target_id: string;
};

export class PromptPolicyStore {
  constructor(private readonly pool: Pool, private readonly litellm: LiteLLMClient) {}

  async ready() {
    const pool = this.pool;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS prompt_policies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        rules JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS prompt_policy_assignments (
        policy_id TEXT NOT NULL REFERENCES prompt_policies(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK (target_type IN ('key', 'team')),
        target_id TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (policy_id, target_type, target_id)
      )
    `);
  }

  async list() {
    const [policies, assignments] = await Promise.all([this.policyRows(), this.assignmentRows()]);
    return policies.map((policy) => serializePolicy(policy, assignments.filter((assignment) => assignment.policy_id === policy.id)));
  }

  async create(input: PromptPolicyInput, token: string, assignments: PromptPolicyAssignment[] = []) {
    const normalized = normalizePolicyInput(input);
    const id = `policy-${randomUUID()}`;
    const insert = async (client?: PoolClient) => {
      const db = client ?? this.pool;
      const row = await db.query<PromptPolicyRow>(
        `INSERT INTO prompt_policies (id, name, description, enabled, rules)
         VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING *`,
        [id, normalized.name, normalized.description, normalized.enabled, JSON.stringify(normalized.rules)]
      );
      const effective = assignments.length && client ? await this.replaceAssignments(client, id, assignments) : [];
      return serializePolicy(row.rows[0], effective);
    };
    return assignments.length ? this.change(token, insert) : insert();
  }

  async update(id: string, input: PromptPolicyInput, token: string, assignments?: PromptPolicyAssignment[]) {
    const normalized = normalizePolicyInput(input);
    return this.change(token, async (client) => {
      const row = await client.query<PromptPolicyRow>(
        `UPDATE prompt_policies SET name = $2, description = $3, enabled = $4,
          rules = $5::jsonb, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, normalized.name, normalized.description, normalized.enabled, JSON.stringify(normalized.rules)]
      );
      if (!row.rows[0]) throw Object.assign(new Error("policy_not_found"), { statusCode: 404 });
      const effective = assignments === undefined
        ? (await this.assignmentRows(client)).filter((assignment) => assignment.policy_id === id)
        : await this.replaceAssignments(client, id, assignments);
      return serializePolicy(row.rows[0], effective);
    });
  }

  async delete(id: string, token: string) {
    return this.change(token, async (client) => {
      await client.query("DELETE FROM prompt_policies WHERE id = $1", [id]);
      return { ok: true };
    });
  }

  async setAssignments(id: string, assignments: PromptPolicyAssignment[], token: string) {
    return this.change(token, async (client) => {
      const exists = await client.query<PromptPolicyRow>("SELECT * FROM prompt_policies WHERE id = $1", [id]);
      if (!exists.rows[0]) throw Object.assign(new Error("policy_not_found"), { statusCode: 404 });
      return serializePolicy(exists.rows[0], await this.replaceAssignments(client, id, assignments));
    });
  }

  private async replaceAssignments(client: PoolClient, id: string, assignments: PromptPolicyAssignment[]) {
    for (const target of assignments) {
      const targetTable = target.target_type === "team" ? '"LiteLLM_TeamTable"' : '"LiteLLM_VerificationToken"';
      const identifier = target.target_type === "team" ? "team_id" : "token";
      const row = await client.query(`SELECT 1 FROM ${targetTable} WHERE ${identifier} = $1`, [target.target_id]);
      if (!row.rowCount) throw Object.assign(new Error("Assignment target no longer exists"), { statusCode: 400 });
    }
    await client.query("DELETE FROM prompt_policy_assignments WHERE policy_id = $1", [id]);
    for (const assignment of assignments) {
      await client.query(
        `INSERT INTO prompt_policy_assignments (policy_id, target_type, target_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [id, assignment.target_type, assignment.target_id]
      );
    }
    return (await this.assignmentRows(client)).filter((assignment) => assignment.policy_id === id);
  }

  async setKeyPolicyAssignments(id: string, ids: string[], token: string) {
    return this.setTargetAssignments("key", id, ids, token);
  }

  async setTeamPolicyAssignments(id: string, ids: string[], token: string) {
    return this.setTargetAssignments("team", id, ids, token);
  }

  private async setTargetAssignments(type: "team" | "key", id: string, ids: string[], token: string) {
    return this.change(token, async (client) => {
      await client.query("DELETE FROM prompt_policy_assignments WHERE target_type = $1 AND target_id = $2", [type, id]);
      const result = await client.query(
        `INSERT INTO prompt_policy_assignments (policy_id, target_type, target_id)
         SELECT id, $1, $2 FROM prompt_policies WHERE id = ANY($3::text[])`, [type, id, ids]
      );
      if (result.rowCount !== new Set(ids).size) {
        throw Object.assign(new Error("An assigned policy no longer exists"), { statusCode: 400 });
      }
      return { ok: true };
    }, { type, id });
  }

  async metadataForKey(keyId: string | null, teamId: string | null, existingMetadata: Record<string, unknown> | null | undefined) {
    const createMetadata = await this.snapshot(this.pool);
    return createMetadata({ token: keyId || undefined, team_id: teamId, metadata: existingMetadata });
  }

  private change<T>(token: string, mutate: (client: PoolClient) => Promise<T>, target?: { id: string; type: "team" | "key" }) {
    return mutateMetadata(this.pool, this.litellm, token, mutate, (client) => this.snapshot(client), target);
  }

  private async snapshot(db: Pool | PoolClient) {
    const items = await this.policyRows(db);
    const assignments = await this.assignmentRows(db);
    const byTarget = new Map<string, Array<Record<string, unknown>>>();
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const assignment of assignments) {
      const item = byId.get(assignment.policy_id);
      if (!item) continue;
      const target = `${assignment.target_type}:${assignment.target_id}`;
      const assigned = byTarget.get(target) ?? [];
      assigned.push({ id: item.id, name: item.name, source: assignment.target_type,
        enabled: item.enabled, rules: item.rules });
      byTarget.set(target, assigned);
    }
    return (key: KeyMetadataRow) => mergePolicyMetadata(key.metadata, [
      ...(byTarget.get(`team:${key.team_id}`) ?? []),
      ...(byTarget.get(`key:${key.token}`) ?? [])
    ]);
  }

  private async policyRows(db: Pool | PoolClient = this.pool) {
    return (await db.query<PromptPolicyRow>("SELECT * FROM prompt_policies ORDER BY created_at DESC")).rows;
  }

  private async assignmentRows(db: Pool | PoolClient = this.pool) {
    return (await db.query<AssignmentRow>(
      "SELECT policy_id, target_type, target_id FROM prompt_policy_assignments ORDER BY created_at ASC, policy_id"
    )).rows;
  }

}

export function keyIdentifier(row: KeyMetadataRow): string {
  return row.token || row.key_name || "";
}

export function mergePolicyMetadata(existing: Record<string, unknown> | null | undefined, policies: Array<Record<string, unknown>>) {
  const metadata = { ...(existing || {}) };
  if (policies.length) {
    metadata.huawei_prompt_policies = { policies };
  } else {
    delete metadata.huawei_prompt_policies;
  }
  return metadata;
}

function serializePolicy(policy: PromptPolicyRow, assignments: AssignmentRow[]) {
  return {
    id: policy.id,
    name: policy.name,
    description: policy.description,
    enabled: policy.enabled,
    rules: policy.rules,
    assignments: assignments.map(({ target_type, target_id }) => ({ target_type, target_id })),
    created_at: policy.created_at,
    updated_at: policy.updated_at
  };
}

function normalizePolicyInput(input: PromptPolicyInput) {
  return {
    ...input,
    rules: input.rules.map((rule) => ({
      ...rule,
      id: rule.id || `rule-${randomUUID()}`,
      replacement: rule.action === "redact" ? rule.replacement || "[REDACTED]" : undefined,
      append_text: rule.action === "append" ? rule.append_text : undefined
    }))
  };
}
