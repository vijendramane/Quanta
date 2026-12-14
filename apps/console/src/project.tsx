import { createContext, useContext, type ReactNode } from "react";
import { useParams } from "react-router-dom";
import { api, type Project } from "./api";
import { ErrorBox, PageLoading, useLoad } from "./components/ui";

const Ctx = createContext<{ project: Project; reload: () => void } | null>(null);

export function ProjectProvider({ children }: { children: ReactNode }) {
  const { pid = "" } = useParams();
  const p = useLoad((signal) => api<Project>("GET", `/api/projects/${pid}`, undefined, { signal }), [pid]);
  if (p.error) return <ErrorBox error={p.error} onRetry={p.reload} />;
  if (!p.data || p.data.id !== pid) return <PageLoading />;
  return <Ctx.Provider value={{ project: p.data, reload: p.reload }}>{children}</Ctx.Provider>;
}

export function useProject() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useProject outside ProjectProvider");
  return c;
}

export const canAdmin = (role: string) => role === "owner" || role === "admin";
