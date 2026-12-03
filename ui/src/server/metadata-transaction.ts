import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import { HttpError, type LiteLLMClient } from "./litellm.js";

export type KeyMetadataRow = {
  token?: string;
  key_name?: string;
  team_id?: string | null;
  metadata?: Record<string, unknown> | null;
};

export type MetadataForKey = (key: KeyMetadataRow) => Record<string, unknown>;

export async function mutateMetadata<T>(
  pool: Pool, liteLLM: LiteLLMClient, token: string,
  mutate: (client: PoolClient) => Promise<T>,
  snapshot: (client: PoolClient) => Promise<MetadataForKey>,
  target?: { id: string; type: "team" | "key" }
): Promise<T> {
  const client = await pool.connect();
  const attempted = new Map<string, Record<string, unknown>>();
  const update = (key: string, metadata: Record<string, unknown>) => liteLLM.request("/key/update", token, {
    method: "POST", body: JSON.stringify({ key, metadata })
  });

  try {
    await client.query("BEGIN");
    // Policies and skills share the LiteLLM metadata object.
    await client.query("SELECT pg_advisory_xact_lock(1630137401)");
    const result = await mutate(client);
    const metadataFor = await snapshot(client);
    const apply = async (key: KeyMetadataRow) => {
      const id = key.token;
      if (!id || (target?.type === "team" && target.id !== key.team_id)) return;
      const previous = key.metadata || {};
      const metadata = metadataFor(key);
      if (isDeepStrictEqual(previous, metadata)) return;
      attempted.set(id, previous);
      await update(id, metadata);
    };
    if (target?.type === "key") {
      const key = await liteLLM.keyInfo(token, target.id);
      if (key.deleted_at) throw new HttpError(404, "Key no longer exists");
      await apply(key);
    } else {
      for await (const keys of liteLLM.keyPages(token)) await inBatches(keys, apply);
    }
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      // The advisory lock remains held while compensating writes are attempted.
      await inBatches([...attempted], async ([id, metadata]) => {
        for (let attempt = 0; ; attempt++) {
          try { await update(id, metadata); return; } catch (failure) {
            if (failure instanceof HttpError && failure.statusCode === 404) return;
            if (attempt === 1) throw failure;
          }
        }
      }, true);
    } catch {
      throw new HttpError(502, "The change was rolled back. Some key metadata could not be restored. Retry to reconcile it.");
    } finally {
      await client.query("ROLLBACK");
    }
    throw error;
  } finally {
    client.release();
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
