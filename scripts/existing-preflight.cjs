// Run inside the Better UI image with the same network and credentials as the UI.
const { Client } = require("pg");

const minimum = [1, 112, 1];
const api = process.env.LITELLM_BASE_URL.replace(/\/$/, "");
const headers = { Authorization: `Bearer ${process.env.LITELLM_MASTER_KEY}` };

function checkApiUrl() {
  const base = new URL(api);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error("Supply an HTTP(S) LiteLLM base URL without credentials, query, or fragment.");
  }
}

async function get(path, hint, allowed = []) {
  let response;
  try {
    response = await fetch(api + path, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new Error(`Could not reach LiteLLM at the configured URL (${path}). Check the URL, network, and TLS certificate.`);
  }
  if (allowed.includes(response.status)) return null;
  if (!response.ok) throw new Error(`LiteLLM returned HTTP ${response.status} from ${path}. ${hint}`);
  return response.json().catch(() => { throw new Error("The LiteLLM URL did not return a management API response."); });
}

async function checkDatabase(keys, teams) {
  const connectionString = process.env.UI_DATABASE_URL;
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2) {
    throw new Error("Supply a PostgreSQL URL with a hostname and database name.");
  }
  if (url.searchParams.has("schema") && url.searchParams.get("schema") !== "public") {
    throw new Error("The installer supports LiteLLM's public PostgreSQL schema. For other schemas, configure the UI role's search_path manually.");
  }
  const client = new Client({ connectionString, connectionTimeoutMillis: 8_000, statement_timeout: 8_000 });
  try {
    await client.connect();
  } catch {
    throw new Error("Could not connect to Postgres from Better UI. Check the database URL, permissions, TLS and Docker network.");
  }
  try {
    const tables = [
      "LiteLLM_UserTable", "LiteLLM_VerificationToken", "LiteLLM_TeamTable", "LiteLLM_ProxyModelTable",
      "LiteLLM_SpendLogs", "LiteLLM_DeletedTeamTable", "LiteLLM_DeletedVerificationToken"
    ];
    for (const name of tables) await client.query(`SELECT 1 FROM "${name}" LIMIT 0`);
    await client.query('SELECT password_reset_required FROM "LiteLLM_UserTable" LIMIT 0');
    const { rows: [permissions] } = await client.query(
      "SELECT has_schema_privilege(current_schema(), 'CREATE') AS can_create"
    );
    if (!permissions.can_create) throw new Error("The Better UI database user needs CREATE on the current schema.");
    const keyIds = keys.filter((key) => typeof key === "string");
    const teamIds = teams.map((team) => team.team_id).filter((id) => typeof id === "string");
    const keyResult = await client.query('SELECT token FROM "LiteLLM_VerificationToken" WHERE token = ANY($1)', [keyIds]);
    const teamResult = await client.query('SELECT team_id FROM "LiteLLM_TeamTable" WHERE team_id = ANY($1)', [teamIds]);
    if (keyResult.rowCount !== keyIds.length || teamResult.rowCount !== teamIds.length) {
      throw new Error("The keys or teams returned by LiteLLM were missing from this database. Use the database URL from the running proxy.");
    }
    if (!keyIds.length && !teamIds.length) {
      console.error("LiteLLM schema verified. The proxy has no keys or teams to match against Postgres. Confirm the URL is its database.");
    } else {
      console.error("Matched existing LiteLLM keys or teams against Postgres.");
    }
    if (process.env.BETTER_UI_SEED === "true") {
      const { rows } = await client.query(`SELECT model_id, model_name,
        model_info->>'team_public_model_name' AS team_public_model_name FROM "LiteLLM_ProxyModelTable"`);
      return rows;
    }
  } catch (error) {
    if (error.code) throw new Error("The database is missing required LiteLLM tables or grants. Use the proxy database and a role with access to its tables.");
    throw error;
  } finally {
    await client.end();
  }
}

async function main() {
  checkApiUrl();
  if (process.env.BETTER_UI_NETWORK === "host") {
    const { loadConfig } = await import("./dist/server/server/config.js");
    if (loadConfig().host !== "127.0.0.1") {
      throw new Error("The selected Better UI image does not support a loopback listener. Use the current release image.");
    }
  }
  const hint = "Use the running proxy's master key and LiteLLM 1.112.1 or later.";
  const readiness = await get("/health/readiness/details", hint);
  const version = typeof readiness.litellm_version === "string" && /^(\d+)\.(\d+)\.(\d+)$/.exec(readiness.litellm_version);
  const parts = version ? version.slice(1).map(Number) : [];
  const firstDifference = parts.findIndex((part, index) => part !== minimum[index]);
  if (!version || (firstDifference >= 0 && parts[firstDifference] < minimum[firstDifference])) {
    throw new Error("Better UI requires a stable LiteLLM release at 1.112.1 or later.");
  }
  if (readiness.db !== "connected") throw new Error("LiteLLM must be connected to Postgres.");
  const [self, keys, teams, storage] = await Promise.all([
    get("/key/info", hint, [404]),
    get("/key/list?page=1&size=5", hint),
    get("/team/list", hint),
    get("/config/field/info?field_name=store_model_in_db", hint, [400, 404])
  ]);
  if (self !== null) throw new Error("This credential is a virtual key. Use the LiteLLM master key.");
  if (!Array.isArray(keys.keys) || !Array.isArray(teams)) throw new Error("The proxy did not return the expected key and team lists.");
  const modelInventory = await checkDatabase(keys.keys, teams.slice(0, 5));
  const declared = storage?.field_value;
  const env = process.env.DETECTED_STORE_MODEL_IN_DB;
  const enabled = declared === true || String(declared).toLowerCase() === "true" ||
    /^(true|1)$/i.test(env || "");
  const state = enabled ? "enabled" : declared === false || /^(false|0)$/i.test(env || "") ? "disabled" : "unconfirmed";
  console.error(`LiteLLM ${readiness.litellm_version} is ready. Database model storage: ${state}.`);
  if (!enabled) console.error("Check STORE_MODEL_IN_DB on LiteLLM before changing or seeding models.");
  if (!enabled && process.env.BETTER_UI_SEED === "true") {
    throw new Error("Huawei seeding requires confirmed database model storage. Confirm the setting on LiteLLM first.");
  }
  if (modelInventory) console.log(JSON.stringify(modelInventory));
}

main().catch((error) => {
  console.error(error instanceof TypeError ? "Invalid connection URL. Check the API and PostgreSQL URLs." : error.message);
  process.exitCode = 1;
});
