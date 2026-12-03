export type ServerConfig = {
  port: number;
  host?: string;
  bodyLimitBytes: number;
  litellmBaseUrl: string;
  litellmMasterKey: string;
  databaseUrl: string;
  trustProxy: string[];
  publicOrigin?: string;
  litellmUiUrl: string;
  secureCookies: boolean;
  sessionSecret: string;
  nodeEnv: string;
  catalogUrl: string;
  generatedDir: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  if (!env.LITELLM_MASTER_KEY) {
    throw new Error("LITELLM_MASTER_KEY is required");
  }

  if (!env.UI_SESSION_SECRET) throw new Error("UI_SESSION_SECRET is required");

  return {
    port: Number(env.UI_PORT || env.PORT || 3001),
    host: env.UI_HOST,
    bodyLimitBytes: megabytesToBytes(env.UI_BODY_LIMIT_MB, 25),
    litellmBaseUrl: (env.LITELLM_BASE_URL || "http://litellm:4000").replace(/\/$/, ""),
    litellmMasterKey: env.LITELLM_MASTER_KEY,
    databaseUrl: env.UI_DATABASE_URL || env.DATABASE_URL || "",
    trustProxy: (env.UI_TRUST_PROXY || "").split(",").map((part) => part.trim()).filter(Boolean),
    publicOrigin: env.UI_PUBLIC_ORIGIN ? new URL(env.UI_PUBLIC_ORIGIN).origin : undefined,
    litellmUiUrl: env.LITELLM_UI_URL || env.VITE_LITELLM_UI_URL || "",
    sessionSecret: env.UI_SESSION_SECRET,
    secureCookies: env.UI_SECURE_COOKIES === "true",
    nodeEnv: env.NODE_ENV || "development",
    catalogUrl: env.CATALOG_URL || "https://catalog.hwctools.site/models",
    generatedDir: env.HUAWEI_GENERATED_DIR || "/app/generated"
  };
}

function megabytesToBytes(value: string | undefined, fallback: number): number {
  const parsed = Number(value || fallback);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback * 1024 * 1024;
  return Math.floor(parsed * 1024 * 1024);
}
