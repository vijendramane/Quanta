import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { ApiError, api, type Me, type PublicConfig } from "./api";

interface Session {
  config: PublicConfig | null;
  me: Me | null;
  /** True until the first /me answer arrives. */
  loading: boolean;
  refresh: () => Promise<Me | null>;
  setMe: (m: Me | null) => void;
  logout: () => Promise<void>;
}

const Ctx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const m = await api<Me>("GET", "/api/auth/me");
      setMe(m);
      return m;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setMe(null);
        return null;
      }
      throw e;
    }
  }, []);

  useEffect(() => {
    Promise.allSettled([api<PublicConfig>("GET", "/api/config").then(setConfig), refresh()]).finally(() =>
      setLoading(false),
    );
    const onUnauthorized = () => setMe(null);
    window.addEventListener("quanta:unauthorized", onUnauthorized);
    return () => window.removeEventListener("quanta:unauthorized", onUnauthorized);
  }, [refresh]);

  const logout = useCallback(async () => {
    try {
      await api("POST", "/api/auth/logout");
    } finally {
      setMe(null);
    }
  }, []);

  return <Ctx.Provider value={{ config, me, loading, refresh, setMe, logout }}>{children}</Ctx.Provider>;
}

export function useSession(): Session {
  const s = useContext(Ctx);
  if (!s) throw new Error("useSession outside SessionProvider");
  return s;
}

// ---------- theme ----------
export type Theme = "light" | "dark" | "system";
export function applyTheme(t: Theme) {
  const dark = t === "dark" || (t === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#151a2e" : "#4f46e5");
}
export function getTheme(): Theme {
  return (localStorage.getItem("quanta.theme") as Theme) || "system";
}
export function setTheme(t: Theme) {
  localStorage.setItem("quanta.theme", t);
  applyTheme(t);
}
