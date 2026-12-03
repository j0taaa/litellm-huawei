import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { LiteLLMClient } from "./litellm.js";

import { mutateMetadata, type KeyMetadataRow } from "./metadata-transaction.js";

export const skillInputSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional().default(""),
  enabled: z.boolean().default(true),
  instructions: z.string().min(1)
});

export const skillAssignmentInputSchema = z.object({
  assignments: z.array(z.object({
    target_type: z.enum(["key", "team"]),
    target_id: z.string().min(1)
  })).default([])
});

export type PromptSkillInput = z.infer<typeof skillInputSchema>;
export type PromptSkillAssignment = z.infer<typeof skillAssignmentInputSchema>["assignments"][number];

type SkillRow = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  instructions: string;
  created_at: Date;
  updated_at: Date;
};

type AssignmentRow = {
  skill_id: string;
  target_type: "key" | "team";
  target_id: string;
};

export class PromptSkillStore {
  constructor(private readonly pool: Pool, private readonly litellm: LiteLLMClient) {}

  async ready() {
    const pool = this.pool;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS prompt_skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        instructions TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS prompt_skill_assignments (
        skill_id TEXT NOT NULL REFERENCES prompt_skills(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK (target_type IN ('key', 'team')),
        target_id TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (skill_id, target_type, target_id)
      )
    `);
  }

  async list() {
    const [skills, assignments] = await Promise.all([this.skillRows(), this.assignmentRows()]);
    return skills.map((skill) => serializeSkill(skill, assignments.filter((assignment) => assignment.skill_id === skill.id)));
  }

  async create(input: PromptSkillInput, token: string, assignments: PromptSkillAssignment[] = []) {
    const id = `skill-${randomUUID()}`;
    const insert = async (client?: PoolClient) => {
      const db = client ?? this.pool;
      const row = await db.query<SkillRow>(
        `INSERT INTO prompt_skills (id, name, description, enabled, instructions)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [id, input.name, input.description, input.enabled, input.instructions]
      );
      const effective = assignments.length && client ? await this.replaceAssignments(client, id, assignments) : [];
      return serializeSkill(row.rows[0], effective);
    };
    return assignments.length ? this.change(token, insert) : insert();
  }

  async update(id: string, input: PromptSkillInput, token: string, assignments?: PromptSkillAssignment[]) {
    return this.change(token, async (client) => {
      const row = await client.query<SkillRow>(
        `UPDATE prompt_skills SET name = $2, description = $3, enabled = $4,
          instructions = $5, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, input.name, input.description, input.enabled, input.instructions]
      );
      if (!row.rows[0]) throw Object.assign(new Error("skill_not_found"), { statusCode: 404 });
      const effective = assignments === undefined
        ? (await this.assignmentRows(client)).filter((assignment) => assignment.skill_id === id)
        : await this.replaceAssignments(client, id, assignments);
      return serializeSkill(row.rows[0], effective);
    });
  }

  async delete(id: string, token: string) {
    return this.change(token, async (client) => {
      await client.query("DELETE FROM prompt_skills WHERE id = $1", [id]);
      return { ok: true };
    });
  }

  async setAssignments(id: string, assignments: PromptSkillAssignment[], token: string) {
    return this.change(token, async (client) => {
      const exists = await client.query<SkillRow>("SELECT * FROM prompt_skills WHERE id = $1", [id]);
      if (!exists.rows[0]) throw Object.assign(new Error("skill_not_found"), { statusCode: 404 });
      return serializeSkill(exists.rows[0], await this.replaceAssignments(client, id, assignments));
    });
  }

  private async replaceAssignments(client: PoolClient, id: string, assignments: PromptSkillAssignment[]) {
    for (const target of assignments) {
      const targetTable = target.target_type === "team" ? '"LiteLLM_TeamTable"' : '"LiteLLM_VerificationToken"';
      const identifier = target.target_type === "team" ? "team_id" : "token";
      const row = await client.query(`SELECT 1 FROM ${targetTable} WHERE ${identifier} = $1`, [target.target_id]);
      if (!row.rowCount) throw Object.assign(new Error("Assignment target no longer exists"), { statusCode: 400 });
    }
    await client.query("DELETE FROM prompt_skill_assignments WHERE skill_id = $1", [id]);
    for (const assignment of assignments) {
      await client.query(
        `INSERT INTO prompt_skill_assignments (skill_id, target_type, target_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [id, assignment.target_type, assignment.target_id]
      );
    }
    return (await this.assignmentRows(client)).filter((assignment) => assignment.skill_id === id);
  }

  async setKeySkillAssignments(id: string, ids: string[], token: string) {
    return this.setTargetAssignments("key", id, ids, token);
  }

  async setTeamSkillAssignments(id: string, ids: string[], token: string) {
    return this.setTargetAssignments("team", id, ids, token);
  }

  private async setTargetAssignments(type: "team" | "key", id: string, ids: string[], token: string) {
    return this.change(token, async (client) => {
      await client.query("DELETE FROM prompt_skill_assignments WHERE target_type = $1 AND target_id = $2", [type, id]);
      const result = await client.query(
        `INSERT INTO prompt_skill_assignments (skill_id, target_type, target_id)
         SELECT id, $1, $2 FROM prompt_skills WHERE id = ANY($3::text[])`, [type, id, ids]
      );
      if (result.rowCount !== new Set(ids).size) {
        throw Object.assign(new Error("An assigned skill no longer exists"), { statusCode: 400 });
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
    const items = await this.skillRows(db);
    const assignments = await this.assignmentRows(db);
    const byTarget = new Map<string, Array<Record<string, unknown>>>();
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const assignment of assignments) {
      const item = byId.get(assignment.skill_id);
      if (!item) continue;
      const target = `${assignment.target_type}:${assignment.target_id}`;
      const assigned = byTarget.get(target) ?? [];
      assigned.push({ id: item.id, name: item.name, source: assignment.target_type,
        enabled: item.enabled, instructions: item.instructions });
      byTarget.set(target, assigned);
    }
    return (key: KeyMetadataRow) => mergeSkillMetadata(key.metadata, [
      ...(byTarget.get(`team:${key.team_id}`) ?? []),
      ...(byTarget.get(`key:${key.token}`) ?? [])
    ]);
  }

  private async skillRows(db: Pool | PoolClient = this.pool) {
    return (await db.query<SkillRow>("SELECT * FROM prompt_skills ORDER BY created_at DESC")).rows;
  }

  private async assignmentRows(db: Pool | PoolClient = this.pool) {
    return (await db.query<AssignmentRow>(
      "SELECT skill_id, target_type, target_id FROM prompt_skill_assignments ORDER BY created_at ASC, skill_id"
    )).rows;
  }

}

export function mergeSkillMetadata(existing: Record<string, unknown> | null | undefined, skills: Array<Record<string, unknown>>) {
  const metadata = { ...(existing || {}) };
  if (skills.length) {
    metadata.huawei_prompt_skills = { skills };
  } else {
    delete metadata.huawei_prompt_skills;
  }
  return metadata;
}

function serializeSkill(skill: SkillRow, assignments: AssignmentRow[]) {
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    enabled: skill.enabled,
    instructions: skill.instructions,
    assignments: assignments.map(({ target_type, target_id }) => ({ target_type, target_id })),
    created_at: skill.created_at,
    updated_at: skill.updated_at
  };
}
