import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { BarChart3, BrainCircuit, ExternalLink, KeyRound, Layers3, LogOut, Menu, MessageSquare, Regex, Search, Users, X } from "lucide-react";
import type { HuaweiCallbackStatus, SessionUser } from "../shared/types";
import { HuaweiCallbackNotice } from "./huawei-callback-notice";
import { api, ApiError, messageFor, useResource } from "./api";
import { KeysPage } from "./pages/keys-page";
import { KeyStatsPage, StatsPage, TeamStatsPage } from "./pages/stats-pages";
import { ModelsPage } from "./pages/models-page";
import { PoliciesPage } from "./pages/policies-page";
import { SearchToolsPage } from "./pages/search-tools-page";
import { SkillsPage } from "./pages/skills-page";
import { TeamsPage } from "./pages/teams-page";
import { TestPage } from "./pages/test-page";
import type { RoutePath } from "./types";
import "./styles.css";

const routes: Array<{ path: "/stats" | "/keys" | "/teams" | "/models" | "/policies" | "/skills" | "/search-tools" | "/test"; label: string; icon: React.ReactNode }> = [
  { path: "/stats", label: "Stats", icon: <BarChart3 size={18} /> },
  { path: "/keys", label: "Keys", icon: <KeyRound size={18} /> },
  { path: "/teams", label: "Teams", icon: <Users size={18} /> },
  { path: "/models", label: "Models", icon: <Layers3 size={18} /> },
  { path: "/policies", label: "Policies", icon: <Regex size={18} /> },
  { path: "/skills", label: "Skills", icon: <BrainCircuit size={18} /> },
  { path: "/search-tools", label: "Search Tools", icon: <Search size={18} /> },
  { path: "/test", label: "Test", icon: <MessageSquare size={18} /> }
];

function App() {
  const [session, setSession] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);
  const { route, navigate } = useRoute();
  const [sessionMessage, setSessionMessage] = useState("");
  const [lastUsername, setLastUsername] = useState("admin");
  const config = useResource<{ litellmUiUrl: string }>("/api/config");
  const capabilities = useResource<{ huaweiCallback: HuaweiCallbackStatus }>(
    session && !session.requiresPasswordChange ? "/api/capabilities" : null
  );
  const callbackStatus = capabilities.data?.huaweiCallback ?? "unknown";
  function endSession() {
    setSession(null);
    navigate("/stats");
  }

  useEffect(() => {
    try { localStorage.removeItem("huawei-litellm-ui:test-page-state"); } catch { /* Storage may be unavailable. */ }
    function expired() {
      setSession(null);
      setSessionMessage("Your session expired. Sign in again.");
    }
    window.addEventListener("maas-session-expired", expired);
    function passwordChange() {
      setSession((current) => current ? { ...current, requiresPasswordChange: true } : current);
    }
    window.addEventListener("maas-password-change", passwordChange);
    return () => {
      window.removeEventListener("maas-session-expired", expired);
      window.removeEventListener("maas-password-change", passwordChange);
    };
  }, []);

  useEffect(() => {
    api<SessionUser>("/api/session")
      .then(setSession)
      .catch(() => setSession(null))
      .finally(() => setLoading(false));
  }, []);

  const activeRoute = activeNavRoute(route);
  const pageTitle = loading ? "" : !session ? "Sign in" : session.requiresPasswordChange ? "Change password"
    : route.startsWith("/stats/keys/") ? "Key stats" : route.startsWith("/stats/teams/") ? "Team stats"
    : routes.find((item) => item.path === activeRoute)?.label;
  useEffect(() => {
    document.title = pageTitle ? `${pageTitle} · Huawei MaaS LiteLLM` : "Huawei MaaS LiteLLM";
  }, [pageTitle]);

  if (loading) return <div className="boot" role="status">Loading</div>;
  if (!session) return <Login notice={sessionMessage} initialUsername={lastUsername} onLogin={(nextSession, username) => {
    setLastUsername(username);
    setSessionMessage("");
    setSession(nextSession);
  }} />;
  if (session.requiresPasswordChange) return <ChangePassword onChanged={() => {
    if (session.username) setLastUsername(session.username);
    setSessionMessage("Password changed. Sign in with your new password.");
    endSession();
  }} />;
  const isAdmin = session.userRole === "proxy_admin";
  return (
    <AppLayout session={session} route={activeRoute} onNavigate={navigate} onLogout={endSession} adminUiUrl={config.data?.litellmUiUrl}>
      {!capabilities.loading && callbackStatus !== "active" ? <HuaweiCallbackNotice status={callbackStatus} /> : null}
      {isAdmin || allowedForUser(activeRoute) ? renderRoute(route, navigate, session, callbackStatus) : <p role="alert">You do not have access to this page.</p>}
    </AppLayout>
  );
}

function Login({ onLogin, notice, initialUsername }: {
  onLogin: (session: SessionUser, username: string) => void; notice: string; initialUsername: string;
}) {
  const [username, setUsername] = useState(initialUsername);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      onLogin(await api<SessionUser>("/api/login", { method: "POST", body: { username, password } }), username.trim());
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 401 ? "The username or password is incorrect."
        : failure instanceof ApiError && failure.status === 429 ? "Too many sign-in attempts. Wait a moment and try again."
        : messageFor(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login-screen">
      <form className="login-panel" onSubmit={submit}>
        <div>
          <p className="eyebrow">Huawei MaaS Gateway</p>
          <h1>LiteLLM Access</h1>
        </div>
        <label>
          Username
          <input required name="username" value={username} onChange={(event) => setUsername(event.target.value)}
            autoComplete="username" autoCapitalize="none" spellCheck={false} readOnly={busy} />
        </label>
        <PasswordField label="Password" name="password" autoComplete="current-password" value={password}
          onChange={(event) => setPassword(event.target.value)} readOnly={busy} />
        {notice && !error ? <p className="notice" role="status">{notice}</p> : null}
        {error ? <div className="error" role="alert">{error}</div> : null}
        <button className="primary" disabled={busy}>{busy ? "Signing in" : "Sign in"}</button>
      </form>
    </main>
  );
}

function ChangePassword({ onChanged }: { onChanged: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      await api("/api/password/change", { method: "POST", body: Object.fromEntries(form) });
      onChanged();
    } catch (failure) {
      setError(messageFor(failure));
    } finally {
      setBusy(false);
    }
  }
  return <main className="login-screen">
    <form className="login-panel" onSubmit={submit}>
      <div>
        <p className="eyebrow">Huawei MaaS Gateway</p>
        <h1>Change password</h1>
        <p className="login-help">Set a new password to continue. You’ll sign in again after the change.</p>
      </div>
      <PasswordField label="Current password" name="current_password" autoComplete="current-password" readOnly={busy} />
      <PasswordField label="New password" name="new_password" autoComplete="new-password" readOnly={busy} />
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>{busy ? "Changing password" : "Change password"}</button>
    </form>
  </main>;
}

function PasswordField({ label, ...props }: Pick<React.ComponentProps<"input">, "name" | "autoComplete" | "value" | "onChange" | "readOnly"> & { label: string }) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  return <div className="password-field">
    <label htmlFor={id} id={`${id}-label`}>{label}</label>
    <div className="password-control">
      <input {...props} id={id} required type={visible ? "text" : "password"} autoCapitalize="none" spellCheck={false} />
      <button type="button" className="text-action" aria-controls={id} aria-describedby={`${id}-label`}
        onClick={() => setVisible(!visible)}>{visible ? "Hide" : "Show"}</button>
    </div>
  </div>;
}

function allowedForUser(route: RoutePath) {
  return route === "/stats" || route === "/keys" || route === "/test";
}

function AppLayout({ session, route, onNavigate, onLogout, adminUiUrl, children }: {
  session: SessionUser; route: RoutePath; onNavigate: (path: RoutePath) => void; onLogout: () => void;
  adminUiUrl?: string; children: React.ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState("");
  const menuToggle = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLElement>(null);
  const isAdmin = session.userRole === "proxy_admin";
  const displayName = session.username || session.userEmail || (session.userId === "default_user_id" && isAdmin ? "Admin" : session.userId);
  const roleLabel = session.userRole.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
  async function logout() {
    setError("");
    setLoggingOut(true);
    try {
      await api("/api/logout", { method: "POST" });
      onLogout();
    } catch (failure) {
      setError(messageFor(failure));
      setLoggingOut(false);
    }
  }

  return (
    <div className="app">
      <aside className={menuOpen ? "sidebar menu-open" : "sidebar"} onKeyDown={(event) => {
        if (event.key !== "Escape" || !menuOpen) return;
        setMenuOpen(false);
        menuToggle.current?.focus();
      }}>
        <div className="brand">
          <KeyRound size={20} />
          <span>MaaS LiteLLM</span>
          <button type="button" ref={menuToggle} className="icon menu-toggle" aria-expanded={menuOpen} aria-controls="account-menu"
            aria-label={menuOpen ? "Close navigation" : "Open navigation"} onClick={() => setMenuOpen(!menuOpen)}>
            {menuOpen ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>
        <div id="account-menu" className="account-menu">
          <nav aria-label="Main navigation">
            {routes.filter(({ path }) => isAdmin || allowedForUser(path)).map((item) => (
              <NavLink key={item.path} active={route === item.path} icon={item.icon} label={item.label} path={item.path}
                onNavigate={(path) => {
                  setMenuOpen(false);
                  onNavigate(path);
                  content.current?.focus({ preventScroll: true });
                }} />
            ))}
          </nav>
          {isAdmin && <a className="nav litellm-external" href={adminUiUrl || liteLLMUiUrl()} target="_blank" rel="noreferrer">
            <ExternalLink size={18} /><span>LiteLLM UI</span>
          </a>}
          <div className="account">
            <div className="account-identity"><strong>{displayName}</strong><span>{roleLabel}</span></div>
            <button className="ghost" onClick={logout} disabled={loggingOut}><LogOut size={16} /> {loggingOut ? "Signing out" : "Logout"}</button>
            {error && <div className="error" role="alert">{error}</div>}
          </div>
        </div>
      </aside>
      <main ref={content} tabIndex={-1} className="content">{children}</main>
    </div>
  );
}

function liteLLMUiUrl(): string {
  const host = window.location.hostname.includes(":") ? `[${window.location.hostname}]` : window.location.hostname;
  return `${window.location.protocol}//${host}:4000/ui/`;
}

function NavLink({ active, icon, label, path, onNavigate }: { active: boolean; icon: React.ReactNode; label: string; path: RoutePath; onNavigate: (path: RoutePath) => void }) {
  return (
    <a
      className={active ? "nav active" : "nav"}
      href={path}
      aria-current={active ? "page" : undefined}
      onClick={(event) => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onNavigate(path);
      }}
    >
      {icon}<span>{label}</span>
    </a>
  );
}

function renderRoute(route: RoutePath, navigate: (path: RoutePath) => void, session: SessionUser, callbackStatus: HuaweiCallbackStatus): React.ReactNode {
  if (route.startsWith("/stats/keys/")) {
    return <KeyStatsPage keyId={decodeURIComponent(route.slice("/stats/keys/".length))} onBack={() => navigate("/stats")} />;
  }
  if (route.startsWith("/stats/teams/")) {
    return <TeamStatsPage teamId={decodeURIComponent(route.slice("/stats/teams/".length))} onBack={() => navigate("/stats")} />;
  }
  if (route === "/keys") return <KeysPage isAdmin={session.userRole === "proxy_admin"} huaweiCallback={callbackStatus === "active"} />;
  if (route === "/teams") return <TeamsPage huaweiCallback={callbackStatus === "active"} />;
  if (route === "/models") return <ModelsPage />;
  if (route === "/policies") return callbackStatus === "active" ? <PoliciesPage /> : <h1>Prompt policies</h1>;
  if (route === "/skills") return callbackStatus === "active" ? <SkillsPage /> : <h1>Skills</h1>;
  if (route === "/search-tools") return <SearchToolsPage />;
  if (route === "/test") return <TestPage key={session.userId} accountId={session.userId} isAdmin={session.userRole === "proxy_admin"} />;
  return <StatsPage onNavigate={navigate} />;
}

function activeNavRoute(route: RoutePath): "/stats" | "/keys" | "/teams" | "/models" | "/policies" | "/skills" | "/search-tools" | "/test" {
  if (route.startsWith("/stats")) return "/stats";
  if (route === "/keys" || route === "/teams" || route === "/models" || route === "/policies" || route === "/skills" || route === "/search-tools" || route === "/test") return route;
  return "/stats";
}

function useRoute() {
  const [route, setRoute] = useState<RoutePath>(() => normalizeRoute(window.location.pathname));

  useEffect(() => {
    if (window.location.pathname !== route) {
      window.history.replaceState({}, "", route);
    }

    function onPopState() {
      setRoute(normalizeRoute(window.location.pathname));
    }

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [route]);

  const navigate = useMemo(() => (path: RoutePath) => {
    if (window.location.pathname !== path) {
      window.history.pushState({}, "", path);
      window.scrollTo(0, 0);
    }
    setRoute(path);
  }, []);

  return { route, navigate };
}

function normalizeRoute(pathname: string): RoutePath {
  if (pathname.startsWith("/stats/keys/") && pathname.length > "/stats/keys/".length) return pathname as RoutePath;
  if (pathname.startsWith("/stats/teams/") && pathname.length > "/stats/teams/".length) return pathname as RoutePath;
  return routes.some((item) => item.path === pathname) ? pathname as RoutePath : "/stats";
}

createRoot(document.getElementById("root")!).render(<App />);
