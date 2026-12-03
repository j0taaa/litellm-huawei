import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import { HttpError, type LiteLLMClient } from "./litellm.js";

export type KeyMetadataRow = {
  token?: string;
  team_id?: string | null;
  metadata?: Record<string, unknown> | null;
};

export type MetadataForKey = (key: KeyMetadataRow) => Record<string, unknown>;

export async function withMetadataLock<T>(
  pool: Pool, action: (client: PoolClient, compensate: (run: () => Promise<unknown>) => void) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  const undo: Array<() => Promise<unknown>> = [];
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(1630137401)");
    const result = await action(client, (run) => undo.push(run));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      // Keep the lock until the attempted upstream changes are compensated.
      await inBatches(undo, (run) => run(), true);
    } catch {
      throw new HttpError(502, "The change was rolled back. Some LiteLLM changes could not be restored. Retry to reconcile them.");
    } finally {
      await client.query("ROLLBACK");
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function updateKey(
  liteLLM: LiteLLMClient, token: string, id: string, existing: Record<string, unknown>,
  payload: Record<string, unknown>, compensate: (run: () => Promise<unknown>) => void
) {
  const previous = (existing.metadata ?? {}) as Record<string, unknown>;
  const next = (payload.metadata ?? {}) as Record<string, unknown>;
  const fields = [...new Set([...Object.keys(previous), ...Object.keys(next)])]
    .filter((field) => !isDeepStrictEqual(previous[field], next[field]));
  const update = (changes: Record<string, unknown>) => liteLLM.request("/key/update", token, {
    method: "POST", body: JSON.stringify({ ...changes, key: id })
  });
  compensate(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        const current = await liteLLM.keyInfo(token, id);
        if (current.deleted_at) return;
        const metadata = { ...((current.metadata ?? {}) as Record<string, unknown>) };
        const changes: Record<string, unknown> = {};
        for (const field of fields) {
          if (!isDeepStrictEqual(metadata[field], next[field])) continue;
          if (Object.hasOwn(previous, field)) metadata[field] = previous[field];
          else delete metadata[field];
        }
        if (!isDeepStrictEqual(metadata, current.metadata ?? {})) changes.metadata = metadata;
        for (const [field, value] of Object.entries(payload)) {
          if (field === "metadata" || field === "key" || field === "spend") continue;
          if (isDeepStrictEqual(current[field], value) && !isDeepStrictEqual(existing[field], value)) {
            changes[field] = existing[field] ?? null;
          }
        }
        if (Object.keys(changes).length) await update(changes);
        return;
      } catch (failure) {
        if (failure instanceof HttpError && failure.statusCode === 404) return;
        if (attempt === 1) throw failure;
      }
    }
  });
  return update(payload);
}

type AssignmentTable = "prompt_policy_assignments" | "prompt_skill_assignments";

export async function pruneAssignments(client: PoolClient, table: AssignmentTable, replacingId?: string) {
  const owner = table === "prompt_policy_assignments" ? "policy_id" : "skill_id";
  const result = await client.query(`
    DELETE FROM ${table} a
    WHERE ($1::text IS NULL OR a.${owner} <> $1)
      AND ((a.target_type = 'key' AND NOT EXISTS (SELECT 1 FROM "LiteLLM_VerificationToken" k WHERE k.token = a.target_id))
        OR (a.target_type = 'team' AND NOT EXISTS (SELECT 1 FROM "LiteLLM_TeamTable" t WHERE t.team_id = a.target_id)))
  `, [replacingId ?? null]);
  return result.rowCount ?? 0;
}

type AssignmentTarget = { target_type: "key" | "team"; target_id: string };

export function missingTargets(requested: AssignmentTarget[], saved: AssignmentTarget[]) {
  const distinct = new Set(requested.map(({ target_type, target_id }) => `${target_type}:${target_id}`));
  return distinct.size - saved.length;
}

export async function mutateMetadata<T>(
  pool: Pool, liteLLM: LiteLLMClient, token: string,
  mutate: (client: PoolClient) => Promise<T>,
  snapshot: (client: PoolClient) => Promise<MetadataForKey>,
  target?: { id: string; type: "team" | "key" }
): Promise<T> {
  return withMetadataLock(pool, async (client, compensate) => {
    const result = await mutate(client);
    const metadataFor = await snapshot(client);
    const apply = async (key: KeyMetadataRow) => {
      const id = key.token;
      if (!id || (target?.type === "team" && target.id !== key.team_id)) return;
      const metadata = metadataFor(key);
      if (isDeepStrictEqual(key.metadata || {}, metadata)) return;
      await updateKey(liteLLM, token, id, key, { metadata }, compensate);
    };
    if (target?.type === "key") {
      const key = await liteLLM.keyInfo(token, target.id);
      if (key.deleted_at) throw new HttpError(404, "Key no longer exists");
      await apply(key);
    } else {
      for await (const keys of liteLLM.keyPages(token)) await inBatches(keys, apply);
    }
    return result;
  });
}

async function inBatches<T>(items: T[], apply: (item: T) => Promise<unknown>, finishAll = false) {
  let failure: unknown;
  for (let index = 0; index < items.length; index += 5) {
    const batch = await Promise.allSettled(items.slice(index, index + 5).map(apply));
    const rejected = batch.find((result) => result.status === "rejected");
    if (rejected?.status === "rejected") {
      if (!finishAll) throw rejected.reason;
      failure ??= rejected.reason;
    }
  }
  if (failure) throw failure;
}
