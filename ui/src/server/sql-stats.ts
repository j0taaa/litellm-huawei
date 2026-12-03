import type { Pool } from "pg";
import { z } from "zod";
import type { StatsBreakdownRow, StatsFailureRow, StatsSummary, StatsTimeSeriesRow } from "../shared/types.js";
import { HttpError } from "./litellm.js";
import { hashKey, type UiSession } from "./session.js";
import { Readable } from "node:stream";
import { spendCsvHeader, spendCsvRow } from "./stats.js";

const querySchema = z.object({
  timeframe: z.enum(["24h", "7d", "30d", "90d", "all"]).default("7d"),
  bucket: z.enum(["hour", "day", "week", "month"]).optional(),
  zone: z.enum(["utc", "utc8"]).default("utc"),
  key: z.string().min(1).max(256).optional(),
  team: z.string().min(1).max(256).optional(),
  model: z.string().min(1).max(256).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  includeNonLlm: z.enum(["true", "false"]).default("false"),
  status: z.enum(["all", "success", "failure"]).default("all")
}).strict();

const pageSize = 10;
const csvLimit = 50_000;
const hoursByTimeframe = { "24h": 24, "7d": 168, "30d": 720, "90d": 2160 };
const inferenceCalls = [
  "completion", "acompletion", "text_completion", "atext_completion",
  "embedding", "aembedding", "image_generation", "aimage_generation",
  "image_edit", "aimage_edit", "transcription", "atranscription", "speech", "aspeech",
  "rerank", "arerank", "responses", "aresponses",
  "generate_content", "agenerate_content", "generate_content_stream", "agenerate_content_stream",
  "moderation", "amoderation", "anthropic_messages", "asend_message",
  "/chat/completions", "/v1/chat/completions", "/v1/completions", "/v1/embeddings",
  "/v1/responses", "/v1/messages", "/v1/rerank", "/rerank", "/v1/images/generations",
  "/v1/audio/speech", "/v1/audio/transcriptions"
];

const dashboardKeyId = "dashboard-sessions";
const masterKeyId = "master-key";
const masterKeyMarker = "litellm_proxy_master_key";
const searchCalls = ["search", "asearch", "/search", "/v1/search"];

function maskedKeyId(value: string) {
  return /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : hashKey(value);
}

export class SqlStats {
  private readonly masterKeyHash: string;

  constructor(private readonly pool: Pool, masterKey: string) {
    this.masterKeyHash = hashKey(masterKey);
  }

  async read(rawQuery: unknown, session: UiSession, route: { key?: string; team?: string }, csv: true): Promise<Readable>;
  async read(rawQuery: unknown, session: UiSession, route: { key?: string; team?: string }, csv?: false): Promise<StatsSummary>;
  async read(rawQuery: unknown, session: UiSession, route: { key?: string; team?: string }, csv = false): Promise<Readable | StatsSummary> {
    const options = querySchema.parse({ ...(rawQuery as object), ...route });
    const { timeframe, zone, team, model, page, status } = options;
    const bucket = options.bucket ?? ({ "24h": "hour", "7d": "day", "30d": "day", "90d": "week", all: "month" } as const)[timeframe];
    const userId = session.userRole === "proxy_admin" ? null : session.userId;
    const key = this.filterKey(options.key);
    const values: unknown[] = [];
    const parameter = (value: unknown) => { values.push(value); return `$${values.length}`; };

    // Huawei charges some dashboard calls to a parent key even when the upstream credential is the master key.
    const parentKey = `COALESCE(NULLIF(l.metadata #>> '{spend_logs_metadata,huawei_parent_key_id}', ''),
                                NULLIF(l.metadata->>'huawei_parent_key_id', ''))`;
    const rawKey = `COALESCE(${parentKey}, NULLIF(l.metadata->>'user_api_key_hash', ''),
                            NULLIF(l.metadata #>> '{spend_logs_metadata,user_api_key_hash}', ''),
                            NULLIF(NULLIF(NULLIF(l.api_key, ''), 'None'), 'unknown'),
                            NULLIF(NULLIF(l.metadata->>'user_api_key', ''), 'None'))`;
    const recordedSession = `(${parentKey} IS NULL AND (l.team_id = 'litellm-dashboard'
      OR l.metadata->>'user_api_key_team_id' = 'litellm-dashboard'))`;
    const normalizedKey = `CASE WHEN raw.key ~ '^[a-fA-F0-9]{64}$' THEN lower(raw.key)
      ELSE encode(sha256(convert_to(raw.key, 'UTF8')), 'hex') END`;
    const keyId = (masterParameter: string) => `CASE
      WHEN raw.key = '${masterKeyMarker}' OR ${normalizedKey} = ${masterParameter} THEN '${masterKeyId}'
      WHEN raw.key IS NULL AND ${recordedSession} THEN '${dashboardKeyId}'
      ELSE COALESCE(${normalizedKey}, 'unknown') END`;
    const logStatus = `CASE WHEN lower(COALESCE(NULLIF(l.status, ''), NULLIF(l.metadata->>'status', ''),
      CASE WHEN l.metadata->'error_information' NOT IN ('null'::jsonb, '{}'::jsonb) THEN 'failure' END,
      'success')) IN ('success', 'succeeded') THEN 'success' ELSE 'failure' END`;
    const modelName = `COALESCE(NULLIF(l.model_group, ''), NULLIF(l.model, ''), 'unknown')`;
    const requestedModel = `COALESCE(NULLIF(l.metadata->>'original_model_group', ''), NULLIF(l.model_group, ''),
                                    NULLIF(l.model, ''), 'Unknown')`;
    const teamId = `COALESCE(NULLIF(l.team_id, ''), 'none')`;
    const nowUtc = "(now() AT TIME ZONE 'UTC')";
    const windowStart = timeframe === "all" ? null : `${nowUtc} - ${parameter(hoursByTimeframe[timeframe])}::int * interval '1 hour'`;
    const clauses = [`l."startTime" <= ${nowUtc} + interval '2 minutes'`];
    if (windowStart) clauses.push(`l."startTime" >= ${windowStart}`);
    if (options.includeNonLlm !== "true") {
      clauses.push(`(l.call_type = ANY(${parameter([...inferenceCalls, ...searchCalls])}::text[]) OR l.call_type ~ ':(streamGenerateContent|generateContent)$')`);
    }
    const owner = userId !== null ? parameter(userId) : null;
    if (owner) clauses.push(`l."user" = ${owner}`);
    if (team) clauses.push(`${teamId} = ${parameter(team)}`);
    if (model) clauses.push(`${modelName} = ${parameter(model)}`);
    const keyParameter = key ? parameter(key) : null;
    const statusParameter = status === "all" ? null : parameter(status);
    const selectedStatus = statusParameter ? `status = ${statusParameter}` : "true";
    const source = `FROM "LiteLLM_SpendLogs" l CROSS JOIN LATERAL (SELECT ${rawKey} AS key) raw`;
    const countMasterParameter = keyParameter && key !== dashboardKeyId ? parameter(this.masterKeyHash) : null;
    const countSource = `${source} WHERE ${clauses.join(" AND ")}
      ${countMasterParameter ? `AND ${keyId(countMasterParameter)} = ${keyParameter}` : ""}
      ${statusParameter ? `AND ${logStatus} = ${statusParameter}` : ""}`;
    // The count can stop at the export limit before resolving any display labels.
    const countValues = values.slice();
    const scopedKeyId = keyId(countMasterParameter ?? parameter(this.masterKeyHash));
    const search = `l.call_type = ANY(${parameter(searchCalls)}::text[])`;
    if (userId !== null && route.key && key !== dashboardKeyId) {
      const access = await this.pool.query(
        `SELECT 1 ${source} WHERE l."user" = $2 AND ${keyId("$1")} = $3
         UNION ALL SELECT 1 FROM "LiteLLM_VerificationToken" WHERE user_id = $2 AND token = $3 LIMIT 1`,
        [this.masterKeyHash, userId, key]
      );
      if (!access.rowCount) throw new HttpError(403, "You do not have access to this key");
    }

    const ctes = `
      WITH scoped AS MATERIALIZED (
        SELECT l."startTime" AS started, ${scopedKeyId} AS token_id, ${teamId} AS team_id,
               CASE WHEN ${search} THEN 'search:' || ${modelName} ELSE ${modelName} END AS model_id,
               CASE WHEN ${search} THEN 'Search · ' || ${modelName} ELSE ${modelName} END AS model_name,
               CASE WHEN ${search} THEN 'Search · ' || ${requestedModel} ELSE ${requestedModel} END AS requested_model,
               ${search} AS is_search,
               COALESCE(NULLIF(l.metadata->>'user_api_key_alias', ''),
                        NULLIF(l.metadata #>> '{spend_logs_metadata,user_api_key_alias}', ''),
                        NULLIF(l.metadata->>'key_alias', '')) AS recorded_alias,
               ${recordedSession} AS recorded_session,
               ${logStatus} AS status,
               l.metadata #>> '{error_information,error_code}' AS error_code,
               l.metadata #>> '{error_information,error_class}' AS error_class,
               l.metadata #>> '{error_information,error_message}' AS error_message,
               l.spend, l.prompt_tokens, l.completion_tokens, l.total_tokens,
               l.end_user, l.request_id, l.call_type
        ${source} WHERE ${clauses.join(" AND ")}
      ),
      observed_keys AS (
        SELECT token_id, COALESCE(max(recorded_alias) FILTER (WHERE status = 'success'), max(recorded_alias)) AS recorded_alias,
               bool_or(recorded_session) AS recorded_session
        FROM scoped GROUP BY token_id
        ${keyParameter && key !== dashboardKeyId ? `UNION ALL SELECT ${keyParameter}, NULL, false
          WHERE NOT EXISTS (SELECT 1 FROM scoped WHERE token_id = ${keyParameter})` : ""}
      ),
      key_details AS (
        SELECT o.token_id, o.recorded_alias,
               COALESCE(k.key_alias, dk.key_alias) AS registered_alias,
               COALESCE(NULLIF(k.key_name, ''), NULLIF(dk.key_name, '')) AS key_name,
               dk.token IS NOT NULL AS deleted,
               o.recorded_session OR k.team_id = 'litellm-dashboard' OR dk.team_id = 'litellm-dashboard' AS dashboard
        FROM observed_keys o
        LEFT JOIN "LiteLLM_VerificationToken" k ON k.token = o.token_id${owner ? ` AND k.user_id = ${owner}` : ""}
        LEFT JOIN LATERAL (
          SELECT token, key_alias, key_name, team_id FROM "LiteLLM_DeletedVerificationToken"
          WHERE k.token IS NULL AND token = o.token_id${owner ? ` AND user_id = ${owner}` : ""}
          ORDER BY deleted_at DESC NULLS LAST, id DESC LIMIT 1
        ) dk ON true
      ),
      key_names AS (
        SELECT token_id, CASE WHEN dashboard AND token_id <> '${masterKeyId}' THEN '${dashboardKeyId}' ELSE token_id END AS key_id,
               CASE WHEN token_id = '${masterKeyId}' THEN 'Master key'
                    WHEN dashboard OR token_id = '${dashboardKeyId}' THEN 'Dashboard sessions'
                    WHEN token_id = 'unknown' THEN 'Unknown key'
                    ELSE COALESCE(NULLIF(registered_alias, ''), recorded_alias,
                                  CASE WHEN key_name IS NOT NULL THEN 'sk-…' || right(key_name, 4) END,
                                  'Key ' || left(token_id, 8) || '…')
                         || CASE WHEN deleted THEN ' (deleted)' ELSE '' END
               END AS name
        FROM key_details
      ),
      distinct_key_names AS (
        SELECT DISTINCT key_id, name FROM key_names
      ),
      key_labels AS (
        SELECT key_id, CASE WHEN key_id IN ('${masterKeyId}', '${dashboardKeyId}', 'unknown')
                              OR count(*) OVER (PARTITION BY name) = 1 THEN name
          ELSE name || ' (' || left(key_id, 8) || '… · ' || row_number() OVER (PARTITION BY name ORDER BY key_id) || ')' END AS name
        FROM distinct_key_names
      ),
      logs AS (
        SELECT s.*, k.key_id FROM scoped s JOIN key_names k USING (token_id)
        ${keyParameter ? `WHERE k.key_id = ${keyParameter} OR k.token_id = ${keyParameter}` : ""}
      )
    `;
    const teamLabel = `COALESCE(NULLIF(t.team_alias, ''),
      CASE WHEN dt.team_id IS NOT NULL THEN COALESCE(NULLIF(dt.team_alias, ''), shortened.name) || ' (deleted)' END,
      shortened.name, 'No team')`;
    const teamJoin = `
      LEFT JOIN "LiteLLM_TeamTable" t ON t.team_id = r.team_id
      LEFT JOIN LATERAL (
        SELECT team_id, team_alias FROM "LiteLLM_DeletedTeamTable"
        WHERE t.team_id IS NULL AND team_id = r.team_id
        ORDER BY deleted_at DESC NULLS LAST, id DESC LIMIT 1
      ) dt ON true
      CROSS JOIN LATERAL (
        SELECT CASE WHEN r.team_id = 'none' THEN NULL
          WHEN length(r.team_id) > 12 THEN left(r.team_id, 8) || '…' ELSE r.team_id END AS name
      ) shortened
    `;
    const recentOrder = "ORDER BY started DESC, request_id DESC";
    const ordered = (limit = "") => `
      SELECT to_char(r.started, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "startTime",
             CASE WHEN r.status = 'failure' THEN r.requested_model ELSE r.model_name END AS model,
             k.name AS api_key, ${teamLabel} AS team_id,
             r.spend, r.prompt_tokens, r.completion_tokens, r.total_tokens, r.end_user, r.request_id, r.call_type, r.status
      FROM (SELECT * FROM logs WHERE ${selectedStatus} ${recentOrder} ${limit}) r
      JOIN key_labels k USING (key_id)
      ${teamJoin}
      ${recentOrder}
    `;
    if (csv) {
      const dashboard = key === dashboardKeyId;
      const countQuery = `${dashboard ? ctes : ""} SELECT count(*)::int AS count FROM (
        SELECT 1 ${dashboard ? `FROM logs WHERE ${selectedStatus}` : countSource} LIMIT ${csvLimit + 1}
      ) bounded`;
      return this.exportCsv(`${ctes} ${ordered(`LIMIT ${csvLimit}`)}`, values,
        { query: countQuery, values: dashboard ? values : countValues });
    }

    const shift = zone === "utc8" ? 8 : 0;
    const bucketSize = parameter(bucket);
    const localBucket = (utcTime: string) => `date_trunc(${bucketSize}, (${utcTime}) + interval '${shift} hours')`;
    const bucketStart = localBucket("started");
    // Use the same rolling window as the log filter, including any successful
    // requests accepted by its clock-skew allowance in the next bucket.
    const totalGroup = `GROUPING(model_id, key_id, team_id, ${bucketStart}) = 15`;
    const grouped = await this.pool.query<{
      model_id: string | null; key_id: string | null; team_id: string | null; id: string | null;
      name: string; spend: number; requests: number; keys: number; teams: number; models: number;
      is_total: boolean; start: string | null; end: string | null;
      time_series: StatsTimeSeriesRow[];
      recent: StatsSummary["recent"];
      failures: StatsFailureRow[]; failed_total: number; key_label: string | null;
    }>(`
      ${ctes},
      success_usage AS (
        SELECT model_id, key_id, team_id, max(model_name) AS model_name,
               COALESCE(sum(spend), 0) AS spend, count(*)::int AS requests,
               ${totalGroup} AS is_total,
               CASE WHEN ${totalGroup}
                 THEN count(DISTINCT NULLIF(key_id, 'unknown'))::int END AS keys,
               CASE WHEN ${totalGroup}
                 THEN count(DISTINCT NULLIF(team_id, 'none'))::int END AS teams,
               CASE WHEN ${totalGroup}
                 THEN count(DISTINCT model_id) FILTER (WHERE NOT is_search AND model_id <> 'unknown')::int END AS models,
               sum(prompt_tokens)::double precision AS prompt_tokens,
               sum(completion_tokens)::double precision AS completion_tokens,
               sum(total_tokens)::double precision AS total_tokens,
               to_char(min(started), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS start,
               to_char(max(started), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS end,
               ${bucketStart} AS bucket_start
        FROM logs WHERE status = 'success'
        GROUP BY GROUPING SETS ((), (model_id), (key_id), (team_id), (bucket_start))
      ),
      time_series AS (
        SELECT to_char(buckets.start, 'YYYY-MM-DD"T"HH24:MI:SS') || '${shift ? "+08:00" : "Z"}' AS start,
               to_char(buckets.start, '${bucket === "hour" ? "YYYY-MM-DD HH24:MI" : bucket === "month" ? "YYYY-MM" : "YYYY-MM-DD"}') AS label,
               COALESCE(u.spend, 0) AS spend, COALESCE(u.requests, 0) AS requests,
               COALESCE(u.prompt_tokens, 0) AS prompt_tokens, COALESCE(u.completion_tokens, 0) AS completion_tokens,
               COALESCE(u.total_tokens, 0) AS total_tokens
        FROM generate_series(
          ${localBucket(windowStart ?? "(SELECT min(started) FROM logs)")},
          GREATEST(${localBucket(nowUtc)}, (SELECT max(bucket_start) FROM success_usage)),
          ('1 ' || ${bucketSize})::interval
        ) AS buckets(start)
        LEFT JOIN success_usage u ON u.bucket_start = buckets.start
      ),
      failed_groups AS (
        SELECT requested_model AS model, reason, count(*)::int AS requests,
               to_char(max(started), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastSeen"
        FROM logs
        CROSS JOIN LATERAL (SELECT CASE
          WHEN error_class ~* 'policy|guardrail|contentfilter' OR error_message ~* 'blocked by (a )?(policy|guardrail)|policy violation'
            THEN 'Policy blocked'
          WHEN error_code = '401' OR error_class ~* 'authentication|keynotfound|unauthorized'
            OR error_message ~* 'missing (api key|credentials)|no api key|invalid api key'
            THEN 'Auth rejected'
          WHEN error_code = '404' OR error_class ~* 'notfound|invalidmodel'
            OR error_message ~* 'model.{0,80}(not found|does not exist|doesn.t exist|not supported)|invalid model'
            THEN 'Model not found'
          WHEN error_code = '403' OR error_class ~* 'permissiondenied|forbidden' THEN 'Access denied'
          WHEN error_code = '429' OR error_class ~* 'ratelimit' THEN 'Rate limited'
          WHEN error_code ~ '^5[0-9]{2}$' OR error_class ~* 'serviceunavailable|internalserver|apiconnection|timeout'
            THEN 'Provider error'
          ELSE 'Other request error'
        END AS reason) failure
        WHERE status = 'failure' GROUP BY requested_model, reason
      )
      SELECT r.*, COALESCE(r.model_id, r.key_id, r.team_id) AS id,
             CASE WHEN r.key_id IS NOT NULL THEN k.name WHEN r.team_id IS NOT NULL THEN ${teamLabel}
                  ELSE r.model_name END AS name,
             CASE WHEN r.is_total THEN COALESCE((SELECT json_agg(s ORDER BY s.start) FROM time_series s), '[]'::json) END AS time_series,
             CASE WHEN r.is_total
               THEN COALESCE((SELECT json_agg(recent) FROM (${ordered(`LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`)}) recent), '[]'::json)
             END AS recent,
             CASE WHEN r.is_total THEN COALESCE((SELECT sum(requests)::int FROM failed_groups), 0) END AS failed_total,
             CASE WHEN r.is_total THEN COALESCE((SELECT json_agg(f) FROM (
               SELECT * FROM failed_groups ORDER BY requests DESC, "lastSeen" DESC, model, reason LIMIT 20
             ) f), '[]'::json) END AS failures,
             ${keyParameter ? `(SELECT name FROM key_labels WHERE key_id = COALESCE(
               (SELECT key_id FROM key_names WHERE token_id = ${keyParameter}), ${keyParameter}))` : "NULL"} AS key_label
      FROM success_usage r LEFT JOIN key_labels k USING (key_id)
      ${teamJoin}
      WHERE r.bucket_start IS NULL
      ORDER BY spend DESC, id
    `, values);

    const total = grouped.rows.find((row) => row.is_total)!;
    const rows = (field: "model_id" | "key_id" | "team_id"): StatsBreakdownRow[] => grouped.rows
      .filter((row) => row[field] !== null)
      .map(({ id, name, spend, requests }) => ({ id: id!, name, spend, requests }));
    return {
      totals: { spend: total.spend, requests: total.requests, keys: total.keys, teams: total.teams, models: total.models },
      byModel: rows("model_id"), byKey: rows("key_id"), byTeam: rows("team_id"), timeSeries: total.time_series,
      range: { timeframe, bucket, start: total.start, end: total.end },
      keyLabel: total.key_label ?? (key === dashboardKeyId ? "Dashboard sessions" : null),
      failedTotal: total.failed_total, failedAttempts: total.failures,
      recentTotal: (status === "failure" ? 0 : total.requests) + (status === "success" ? 0 : total.failed_total),
      recent: total.recent
    };
  }

  private filterKey(key: string | undefined) {
    if (!key || key === dashboardKeyId || key === masterKeyId || key === "unknown") return key;
    if (key === masterKeyMarker) return masterKeyId;
    const id = maskedKeyId(key);
    return id === this.masterKeyHash ? masterKeyId : id;
  }

  private async exportCsv(query: string, values: unknown[], count: { query: string; values: unknown[] }): Promise<Readable> {
    const client = await this.pool.connect();
    const release = async () => {
      try { await client.query("ROLLBACK"); } finally { client.release(); }
    };
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result = await client.query<{ count: number }>(count.query, count.values);
      if (result.rows[0].count > csvLimit) {
        throw new HttpError(422, "CSV exports are limited to 50,000 requests. Select a shorter timeframe or filter by model, key or team.");
      }
      await client.query(`DECLARE spend_export NO SCROLL CURSOR FOR ${query}`, values);
    } catch (error) {
      await release();
      throw error;
    }
    async function* rows() {
      yield spendCsvHeader;
      for (;;) {
        const page = await client.query("FETCH FORWARD 500 FROM spend_export");
        for (const row of page.rows) yield spendCsvRow(row);
        if (page.rows.length < 500) return;
      }
    }
    const stream = Readable.from(rows());
    stream.once("close", () => { void release().catch(() => {}); });
    return stream;
  }
}
