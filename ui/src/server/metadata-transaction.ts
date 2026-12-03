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
      throw new HttpError(502, "Some LiteLLM changes could not be restored. Review the current state before retrying.");
    } finally {
      await client.query("ROLLBACK");
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function updateWithCompensation<T>(
  existing: Record<string, unknown>, payload: Record<string, unknown>,
  compensate: (run: () => Promise<unknown>) => void,
  read: () => Promise<Record<string, unknown>>,
  write: (changes: Record<string, unknown>) => Promise<T>,
  writtenFields?: (result: T) => Record<string, unknown>
) {
  let written = payload;
  compensate(async () => {
    const previousMetadata = (existing.metadata ?? {}) as Record<string, unknown>;
    const writtenMetadata = (written.metadata ?? {}) as Record<string, unknown>;
    const metadataFields = Object.hasOwn(written, "metadata")
      ? [...new Set([...Object.keys(previousMetadata), ...Object.keys(writtenMetadata)])]
        .filter((field) => !isDeepStrictEqual(previousMetadata[field], writtenMetadata[field]))
      : [];
    const fields = Object.keys(written).filter((field) =>
      !["metadata", "key", "spend"].includes(field) &&
      !isDeepStrictEqual(existing[field] ?? null, written[field] ?? null)
    );
    if (!fields.length && !metadataFields.length) return;
    let skipped = false;
    for (let attempt = 0; ; attempt++) {
      try {
        // Read again just before restoring. LiteLLM has no conditional update, so an
        // external writer between this read and the write can still race the restore.
        const current = await read();
        if (current.deleted_at) return;
        const metadata = { ...((current.metadata ?? {}) as Record<string, unknown>) };
        const changes: Record<string, unknown> = {};
        skipped = false;
        for (const field of metadataFields) {
          if (isDeepStrictEqual(metadata[field], previousMetadata[field])) continue;
          if (!isDeepStrictEqual(metadata[field], writtenMetadata[field])) {
            skipped = true;
            continue;
          }
          if (Object.hasOwn(previousMetadata, field)) metadata[field] = previousMetadata[field];
          else delete metadata[field];
        }
        if (!isDeepStrictEqual(metadata, current.metadata ?? {})) changes.metadata = metadata;
        for (const field of fields) {
          if (isDeepStrictEqual(current[field] ?? null, existing[field] ?? null)) continue;
          if (isDeepStrictEqual(current[field] ?? null, written[field] ?? null)) changes[field] = existing[field] ?? null;
          else skipped = true;
        }
        if (Object.keys(changes).length) await write(changes);
        break;
      } catch (failure) {
        if (failure instanceof HttpError && failure.statusCode === 404) return;
        if (attempt === 1) throw failure;
      }
    }
    if (skipped) throw new Error("A concurrent LiteLLM edit prevented compensation");
  });
  const result = await write(payload);
  if (writtenFields) {
    const actual = writtenFields(result);
    written = Object.fromEntries(Object.entries(payload).map(([field, value]) =>
      [field, Object.hasOwn(actual, field) ? actual[field] : value]
    ));
  }
  return result;
}

export function updateKey(
  liteLLM: LiteLLMClient, token: string, id: string, existing: Record<string, unknown>,
  payload: Record<string, unknown>, compensate: (run: () => Promise<unknown>) => void
) {
  return updateWithCompensation(existing, payload, compensate, () => liteLLM.keyInfo(token, id),
    (changes) => liteLLM.request<Record<string, unknown>>("/key/update", token, {
      method: "POST", body: JSON.stringify({ ...changes, key: id })
    }),
    (result) => result ?? {}
  );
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
    await propagateKeyMetadata(liteLLM, token, await snapshot(client), compensate, target);
    return result;
  });
}

export async function propagateKeyMetadata(
  liteLLM: LiteLLMClient, token: string, metadataFor: MetadataForKey,
  compensate: (run: () => Promise<unknown>) => void, target?: { id: string; type: "team" | "key" }
) {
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
