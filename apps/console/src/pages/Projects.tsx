import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, compact, date, type ProjectSummary } from "../api";
import { initials } from "../components/Layout";
import { IDatabase, IPlus } from "../components/icons";
import { Button, Empty, ErrorBox, Modal, PageLoading, TextInput, errorMessage, useLoad, useTitle } from "../components/ui";
import { VerifyBanner } from "../components/VerifyBanner";
import { useSession } from "../session";

export function Projects() {
  useTitle("Projects");
  const { me } = useSession();
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(params.get("new") === "1");
  useEffect(() => {
    if (params.get("new") === "1") setCreating(true);
  }, [params]);
  const list = useLoad((signal) => api<{ projects: ProjectSummary[] }>("GET", "/api/projects", undefined, { signal }), []);
  const close = () => {
    setCreating(false);
    if (params.has("new")) setParams({}, { replace: true });
  };

  const firstName = me?.user.name?.split(" ")[0];
  return (
    <>
      <VerifyBanner />
      <div className="page-head">
        <div>
          <h1>{firstName ? `Welcome, ${firstName}` : "Your projects"}</h1>
          <p>A project holds the collections, API keys and usage for one app or website.</p>
        </div>
        <Button variant="primary" onClick={() => setCreating(true)}>
          <IPlus width={16} height={16} /> New project
        </Button>
      </div>
      {list.error ? (
        <ErrorBox error={list.error} onRetry={list.reload} />
      ) : list.loading && !list.data ? (
        <PageLoading />
      ) : list.data!.projects.length === 0 ? (
        <div className="card">
          <Empty
            icon={<IDatabase />}
            title="Create your first project"
            action={<Button variant="primary" onClick={() => setCreating(true)}>New project</Button>}
          >
            Start with one project per app, for example “Shop app” or “Help center”. You can add more later.
          </Empty>
        </div>
      ) : (
        <div className="grid cols-3">
          {list.data!.projects.map((p) => (
            <Link key={p.id} to={`/p/${p.id}`} className="card card-pad" style={{ color: "inherit", textDecoration: "none" }}>
              <div className="row">
                <span className="avatar" style={{ width: 36, height: 36, fontSize: 14 }}>{initials(p.name)}</span>
                <div className="grow" style={{ overflow: "hidden" }}>
                  <h3 style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</h3>
                  <div className="tiny muted">Created {date(p.created_at)}</div>
                </div>
                <span className="badge accent">{p.plan}</span>
              </div>
              <div className="row" style={{ marginTop: 18, gap: 24 }}>
                <div>
                  <div className="tiny muted">Collections</div>
                  <div style={{ fontWeight: 650, fontSize: 18 }}>{p.collections ?? 0}</div>
                </div>
                <div>
                  <div className="tiny muted">Records</div>
                  <div style={{ fontWeight: 650, fontSize: 18 }}>{compact(p.records ?? 0)}</div>
                </div>
                <div className="grow" />
                <span className="badge">{p.role}</span>
              </div>
            </Link>
          ))}
        </div>
      )}
      {creating && <CreateProject onClose={close} />}
    </>
  );
}

function CreateProject({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nav = useNavigate();
  const { refresh } = useSession();
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const p = await api<ProjectSummary>("POST", "/api/projects", { name: name.trim() });
      await refresh();
      nav(`/p/${p.id}`);
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      title="New project"
      description="Usually one project per app. Collections and keys live inside it."
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!name.trim()} onClick={submit}>Create project</Button>
        </>
      }
    >
      <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) submit(); }} className="stack">
        <TextInput label="Project name" placeholder="Shop app" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
        {err && <div className="alert bad">{err}</div>}
      </form>
    </Modal>
  );
}
