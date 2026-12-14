import { useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate, useParams } from "react-router-dom";
import { useSession, getTheme, setTheme, type Theme } from "../session";
import {
  IActivity, IBook, IChart, IChevron, IDatabase, IHome, IKey, ILogout, IMenu, IMoon, IPlus, ISettings, ISun, IUser,
} from "./icons";

export function initials(s: string): string {
  const parts = s.trim().split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "")).toUpperCase();
}


export function Logo() {
  return (
    <Link to="/" className="brand" aria-label="Quanta home">
      <img src="/icon.svg" alt="" />
      Quanta <span className="tag">Console</span>
    </Link>
  );
}

export function AppLayout() {
  const { me, config } = useSession();
  const { pid } = useParams();
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => setOpen(false), [loc.pathname]);
  const project = me?.projects.find((p) => p.id === pid);

  return (
    <div className={`shell ${open ? "open" : ""}`}>
      <div className="scrim" onClick={() => setOpen(false)} />
      <aside className="sidebar" aria-label="Main navigation">
        <Logo />
        <ProjectSwitcher currentId={pid} />
        <nav className="nav">
          {pid && project ? (
            <>
              <div className="nav-label">Project</div>
              <NavLink to={`/p/${pid}`} end><IHome /> Overview</NavLink>
              <NavLink to={`/p/${pid}/collections`}><IDatabase /> Collections</NavLink>
              <NavLink to={`/p/${pid}/keys`}><IKey /> API keys</NavLink>
              <NavLink to={`/p/${pid}/usage`}><IChart /> Usage</NavLink>
              <NavLink to={`/p/${pid}/activity`}><IActivity /> Activity</NavLink>
              <NavLink to={`/p/${pid}/settings`}><ISettings /> Settings</NavLink>
            </>
          ) : (
            <NavLink to="/" end><IHome /> Projects</NavLink>
          )}
        </nav>
        <div className="spacer" />
        <nav className="nav">
          {config?.docs_url && <a href={config.docs_url} target="_blank" rel="noreferrer"><IBook /> Documentation</a>}
        </nav>
        <AccountMenu />
      </aside>
      <div className="main">
        <header className="topbar">
          <button className="btn ghost icon-btn" aria-label="Open menu" onClick={() => setOpen(true)}>
            <IMenu width={20} height={20} />
          </button>
          <Link to="/" className="brand" style={{ padding: 0 }}>
            <img src="/icon.svg" alt="" /> Quanta
          </Link>
          <span style={{ width: 32 }} />
        </header>
        <main className="content" id="main">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);
  return ref;
}

function ProjectSwitcher({ currentId }: { currentId?: string }) {
  const { me } = useSession();
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const nav = useNavigate();
  const projects = me?.projects ?? [];
  const cur = projects.find((p) => p.id === currentId);
  return (
    <div ref={ref} style={{ position: "relative", marginBottom: 4 }}>
      <button className="project-switch" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="avatar">{cur ? initials(cur.name) : "∗"}</span>
        <span className="grow" style={{ overflow: "hidden" }}>
          <span className="tiny muted" style={{ display: "block" }}>Project</span>
          <span style={{ display: "block", fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {cur?.name ?? "All projects"}
          </span>
        </span>
        <IChevron width={16} height={16} />
      </button>
      {open && (
        <div className="menu" role="menu" style={{ top: "calc(100% + 6px)", left: 0, right: 0 }}>
          {projects.map((p) => (
            <button key={p.id} role="menuitem" onClick={() => { setOpen(false); nav(`/p/${p.id}`); }}>
              <span className="avatar" style={{ width: 22, height: 22, fontSize: 11 }}>{initials(p.name)}</span>
              <span className="grow" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</span>
              {p.id === currentId && <span className="tiny muted">current</span>}
            </button>
          ))}
          {projects.length > 0 && <hr />}
          <button role="menuitem" onClick={() => { setOpen(false); nav("/"); }}>All projects</button>
          <button role="menuitem" onClick={() => { setOpen(false); nav("/?new=1"); }}>
            <IPlus width={16} height={16} /> New project
          </button>
        </div>
      )}
    </div>
  );
}

function AccountMenu() {
  const { me, logout } = useSession();
  const [open, setOpen] = useState(false);
  const [theme, setT] = useState<Theme>(getTheme());
  const ref = useDismiss(open, () => setOpen(false));
  const nav = useNavigate();
  if (!me) return null;
  const choose = (t: Theme) => {
    setT(t);
    setTheme(t);
  };
  return (
    <div ref={ref} style={{ position: "relative" }}>
      {open && (
        <div className="menu" role="menu" style={{ bottom: "calc(100% + 6px)", left: 0, right: 0 }}>
          <div className="small" style={{ padding: "6px 10px 8px" }}>
            <div style={{ fontWeight: 600 }}>{me.user.name || "Your account"}</div>
            <div className="muted tiny" style={{ overflowWrap: "anywhere" }}>{me.user.email}</div>
          </div>
          <hr />
          <button role="menuitem" onClick={() => { setOpen(false); nav("/account"); }}><IUser width={16} height={16} /> Account settings</button>
          <div className="row" style={{ padding: "6px 10px" }}>
            <span className="small muted grow">Theme</span>
            <div className="segmented" role="group" aria-label="Theme">
              <button aria-pressed={theme === "light"} onClick={() => choose("light")} title="Light"><ISun width={14} height={14} /></button>
              <button aria-pressed={theme === "system"} onClick={() => choose("system")} title="System">Auto</button>
              <button aria-pressed={theme === "dark"} onClick={() => choose("dark")} title="Dark"><IMoon width={14} height={14} /></button>
            </div>
          </div>
          <hr />
          <button role="menuitem" onClick={async () => { await logout(); nav("/login"); }}><ILogout width={16} height={16} /> Sign out</button>
        </div>
      )}
      <button className="project-switch" style={{ background: "transparent" }} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="avatar round" style={{ background: "var(--ink-2)" }}>{initials(me.user.name || me.user.email)}</span>
        <span className="grow" style={{ overflow: "hidden" }}>
          <span style={{ display: "block", fontWeight: 600, fontSize: 13, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {me.user.name || me.user.email}
          </span>
          <span className="tiny muted" style={{ display: "block", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{me.user.email}</span>
        </span>
      </button>
    </div>
  );
}
