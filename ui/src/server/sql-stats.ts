import type { Pool } from "pg";
import { z } from "zod";
import type { StatsBreakdownRow, StatsSummary, StatsTimeSeriesRow } from "../shared/types.js";
import { HttpError } from "./litellm.js";
import type { UiSession } from "./session.js";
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
  includeNonLlm: z.enum(["true", "false"]).default("false")
}).strict();

const pageSize = 10;
const hoursByTimeframe = { "24h": 24, "7d": 168, "30d": 720, "90d": 2160 };
const inferenceCalls = [
  "completion", "acompletion", "text_completion", "atext_completion",
  "embedding", "aembedding", "image_generation", "aimage_generation",
  "image_edit", "aimage_edit", "transcription", "atranscription", "speech", "aspeech",
  "rerank", "arerank", "responses", "aresponses", "search", "asearch",
  "generate_content", "agenerate_content", "generate_content_stream", "agenerate_content_stream",
  "moderation", "amoderation", "anthropic_messages", "asend_message",
  "/chat/completions", "/v1/chat/completions", "/v1/completions", "/v1/embeddings",
  "/v1/responses", "/v1/messages", "/v1/rerank", "/rerank", "/v1/images/generations",
  "/v1/audio/speech", "/v1/audio/transcriptions"
];

export class SqlStats {
  constructor(private readonly pool: Pool) {}

  async read(rawQuery: unknown, session: UiSession, route: { key?: string; team?: string }, csv: true): Promise<Readable>;
  async read(rawQuery: unknown, session: UiSession, route: { key?: string; team?: string }, csv?: false): Promise<StatsSummary>;
  async read(rawQuery: unknown, session: UiSession, route: { key?: string; team?: string }, csv = false): Promise<Readable | StatsSummary> {
    const options = querySchema.parse({ ...(rawQuery as object), ...route });
    const { timeframe, zone, key, team, model, page } = options;
    const bucket = options.bucket ?? ({ "24h": "hour", "7d": "day", "30d": "day", "90d": "week", all: "month" } as const)[timeframe];
    const userId = session.userRole === "proxy_admin" ? null : session.userId;
    const values: unknown[] = [];
    const parameter = (value: unknown) => { values.push(value); return `$${values.length}`; };
    const parentKey = `COALESCE(NULLIF(l.metadata #>> '{spend_logs_metadata,huawei_parent_key_id}', ''),
                                NULLIF(l.metadata->>'huawei_parent_key_id', ''), NULLIF(l.api_key, ''), 'unknown')`;
    const modelName = `COALESCE(NULLIF(l.model_group, ''), NULLIF(l.model, ''), 'unknown')`;
    const recordedAlias = `COALESCE(NULLIF(l.metadata->>'user_api_key_alias', ''), NULLIF(l.metadata->>'key_alias', ''))`;
    const liveAlias = `NULLIF(k.key_alias, '')`;
    const deletedAlias = `CASE WHEN dk.token IS NOT NULL THEN
      COALESCE(NULLIF(dk.key_alias, ''), CASE WHEN dk.token ~ '^[a-f0-9]{64}$' THEN left(dk.token, 8) || '…' END, 'Unlabelled key')
    END`;
    const teamId = `COALESCE(NULLIF(l.team_id, ''), 'none')`;
    const shortTeam = `CASE WHEN length(l.team_id) > 12 THEN left(l.team_id, 8) || '…' ELSE NULLIF(l.team_id, '') END`;
    const teamName = `CASE WHEN dt.team_id IS NOT NULL THEN COALESCE(NULLIF(dt.team_alias, ''), ${shortTeam}) || ' (deleted)'
      ELSE COALESCE(NULLIF(t.team_alias, ''), ${shortTeam}, 'No team') END`;
    const clauses = [`l."startTime" <= (now() AT TIME ZONE 'UTC') + interval '2 minutes'`];
    if (timeframe !== "all") clauses.push(`l."startTime" >= (now() AT TIME ZONE 'UTC') - ${parameter(hoursByTimeframe[timeframe])}::int * interval '1 hour'`);
    if (options.includeNonLlm !== "true") {
      clauses.push(`(l.call_type = ANY(${parameter(inferenceCalls)}::text[]) OR l.call_type ~ ':(streamGenerateContent|generateContent)$')`);
    }
    const owner = userId ? parameter(userId) : null;
    if (owner) clauses.push(`l."user" = ${owner}`);
    if (key) clauses.push(`${parentKey} = ${parameter(key)}`);
    if (team) clauses.push(`${teamId} = ${parameter(team)}`);
    if (model) clauses.push(`${modelName} = ${parameter(model)}`);

    const from = `
      FROM "LiteLLM_SpendLogs" l
      LEFT JOIN "LiteLLM_VerificationToken" k ON k.token = ${parentKey}${owner ? ` AND k.user_id = ${owner}` : ""}
      LEFT JOIN "LiteLLM_TeamTable" t ON t.team_id = NULLIF(l.team_id, '')
      LEFT JOIN LATERAL (
        SELECT team_id, team_alias FROM "LiteLLM_DeletedTeamTable"
        WHERE t.team_id IS NULL AND team_id = NULLIF(l.team_id, '')
        ORDER BY deleted_at DESC NULLS LAST, id DESC LIMIT 1
      ) dt ON true
      LEFT JOIN LATERAL (
        SELECT token, key_alias FROM "LiteLLM_DeletedVerificationToken"
        WHERE k.token IS NULL AND token = ${parentKey}${owner ? ` AND user_id = ${owner}` : ""}
        ORDER BY deleted_at DESC NULLS LAST, id DESC LIMIT 1
      ) dk ON true
      WHERE ${clauses.join(" AND ")}
    `;
    const offset = (page - 1) * pageSize;
    const ordered = `
      SELECT to_char(l."startTime", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "startTime",
             ${modelName} AS model,
             CASE WHEN dk.token IS NOT NULL THEN COALESCE(${recordedAlias}, ${deletedAlias}) || ' (deleted)'
                  ELSE COALESCE(${recordedAlias}, ${liveAlias}, 'Unlabelled key') END AS api_key,
             ${teamName} AS team_id, l.spend, l.prompt_tokens, l.completion_tokens,
             l.total_tokens, l.end_user, l.request_id, l.call_type
      ${from} ORDER BY l."startTime" DESC, l.request_id DESC
    `;
    if (userId && route.key) {
      const access = await this.pool.query(
        `SELECT 1 FROM "LiteLLM_SpendLogs" l WHERE l."user" = $1 AND ${parentKey} = $2
         UNION ALL SELECT 1 FROM "LiteLLM_VerificationToken" WHERE user_id = $1 AND token = $2 LIMIT 1`,
        [userId, key]
      );
      if (!access.rowCount) throw new HttpError(403, "You do not have access to this key");
    }
    const recent = `${ordered} LIMIT ${pageSize} OFFSET ${offset}`;
    if (csv) return this.exportCsv(ordered, values);

    const shift = zone === "utc8" ? 8 : 0;
    const grouped = await this.pool.query<{
      model: string | null; key_id: string | null; team_id: string | null; id: string | null;
      name: string; spend: number; requests: number; keys: number; teams: number; models: number;
      prompt_tokens: number; completion_tokens: number; total_tokens: number;
      start: string | null; end: string | null; period: string | null;
      recent: StatsSummary["recent"];
    }>(`
      WITH logs AS (
        SELECT l."startTime" AS started,
               date_trunc(${parameter(bucket)}, l."startTime" + interval '${shift} hours') AS period,
               ${modelName} AS model, ${parentKey} AS key_id,
               ${teamId} AS team_id, ${recordedAlias} AS recorded_alias,
               ${liveAlias} AS live_alias, ${deletedAlias} AS deleted_alias, ${teamName} AS team_alias,
               l.spend, l.prompt_tokens, l.completion_tokens, l.total_tokens
        ${from}
      )
      SELECT model, key_id, team_id, COALESCE(model, key_id, team_id) AS id,
             CASE WHEN key_id IS NOT NULL THEN
                    COALESCE(max(recorded_alias), max(live_alias), max(deleted_alias), 'Unlabelled key')
                      || CASE WHEN max(deleted_alias) IS NOT NULL AND max(live_alias) IS NULL THEN ' (deleted)' ELSE '' END
                  WHEN team_id IS NOT NULL THEN max(team_alias) ELSE model END AS name,
             to_char(period, 'YYYY-MM-DD"T"HH24:MI:SS') AS period,
             COALESCE(sum(spend), 0) AS spend, count(*)::int AS requests,
             CASE WHEN GROUPING(model,key_id,team_id,period) = 15 THEN count(DISTINCT NULLIF(key_id,'unknown'))::int END AS keys,
             CASE WHEN GROUPING(model,key_id,team_id,period) = 15 THEN count(DISTINCT NULLIF(team_id,'none'))::int END AS teams,
             CASE WHEN GROUPING(model,key_id,team_id,period) = 15 THEN count(DISTINCT NULLIF(model,'unknown'))::int END AS models,
             sum(prompt_tokens)::double precision AS prompt_tokens,
             sum(completion_tokens)::double precision AS completion_tokens,
             sum(total_tokens)::double precision AS total_tokens,
             to_char(min(started), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS start,
             to_char(max(started), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS end,
             CASE WHEN GROUPING(model,key_id,team_id,period) = 15 THEN
               COALESCE((SELECT json_agg(r) FROM (${recent}) r), '[]'::json) END AS recent
      FROM logs GROUP BY GROUPING SETS ((), (model), (key_id), (team_id), (period))
      ORDER BY spend DESC, id
    `, values);

    const total = grouped.rows.find((row) => row.id === null && row.period === null)!;
    const rows = (field: "model" | "key_id" | "team_id"): StatsBreakdownRow[] => grouped.rows
      .filter((row) => row[field] !== null)
      .map(({ id, name, spend, requests }) => ({ id: id!, name, spend, requests }));
    const timeSeries: StatsTimeSeriesRow[] = grouped.rows.flatMap((row) => {
      if (!row.period) return [];
      const { spend, requests, prompt_tokens, completion_tokens, total_tokens } = row;
      const label = bucket === "hour" ? row.period.slice(5, 13).replace("T", " ")
        : bucket === "month" ? row.period.slice(0, 7) : row.period.slice(0, 10);
      return [{ label, start: row.period + (shift ? "+08:00" : "Z"), spend, requests, prompt_tokens, completion_tokens, total_tokens }];
    }).sort((a, b) => a.start.localeCompare(b.start));
    return {
      totals: { spend: total.spend, requests: total.requests, keys: total.keys, teams: total.teams, models: total.models },
      byModel: rows("model"), byKey: rows("key_id"), byTeam: rows("team_id"), timeSeries,
      range: { timeframe, bucket, start: total.start, end: total.end },
      recentTotal: total.requests, recent: total.recent
    };
  }

  private async exportCsv(query: string, values: unknown[]): Promise<Readable> {
    const limit = 50_000;
    const client = await this.pool.connect();
    const release = async () => {
      try { await client.query("ROLLBACK"); } finally { client.release(); }
    };
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const count = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM (${query} LIMIT ${limit + 1}) AS bounded`, values
      );
      if (count.rows[0].count > limit) {
        throw new HttpError(422, "CSV exports are limited to 50,000 requests. Select a shorter timeframe or filter by model, key or team.");
      }
      await client.query(`DECLARE spend_export NO SCROLL CURSOR FOR ${query} LIMIT ${limit}`, values);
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
