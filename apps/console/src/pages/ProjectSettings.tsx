import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, bytes, date, num } from "../api";
import { Button, ConfirmDialog, TextInput, errorMessage, useTitle, useToast } from "../components/ui";
import { canAdmin, useProject } from "../project";
import { useSession } from "../session";

export function ProjectSettings() {
  const { project, reload } = useProject();
  const { refresh } = useSession();
  useTitle(`Settings · ${project.name}`);
  const toast = useToast();
  const nav = useNavigate();
  const [name, setName] = useState(project.name);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const admin = canAdmin(project.role);
  const owner = project.role === "owner";
  const l = project.limits;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Project settings</h1>
          <p>Name, plan limits and deletion.</p>
        </div>
      </div>
      <div className="stack">
        <form
          className="card"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              await api("PATCH", `/api/projects/${project.id}`, { name: name.trim() });
              await Promise.all([refresh(), reload()]);
              toast("Project renamed");
            } catch (e) {
              toast(errorMessage(e), "bad");
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="card-head"><h2>General</h2></div>
          <div className="card-body stack">
            <TextInput label="Project name" value={name} disabled={!admin} onChange={(e) => setName(e.target.value)} maxLength={80} />
            <dl className="kv">
              <dt>Project id</dt><dd className="mono small">{project.id}</dd>
              <dt>Created</dt><dd>{date(project.created_at)}</dd>
              <dt>Your role</dt><dd>{project.role}</dd>
            </dl>
          </div>
          {admin && (
            <div className="card-foot row end">
              <Button type="submit" variant="primary" loading={busy} disabled={!name.trim() || name.trim() === project.name}>Save</Button>
            </div>
          )}
        </form>
        <div className="card">
          <div className="card-head"><h2>Plan</h2><span className="badge accent">{project.plan}</span></div>
          <div className="card-body">
            <p className="small muted" style={{ marginBottom: 14 }}>Quanta Cloud is free during the beta. Paid plans with higher limits come later; you'll be told well in advance.</p>
            <dl className="kv">
              <dt>Collections</dt><dd>{num(l.max_collections)}</dd>
              <dt>Records per collection</dt><dd>{num(l.max_records_per_collection)}</dd>
              <dt>Storage</dt><dd>{bytes(l.max_storage_bytes)}</dd>
              <dt>API keys</dt><dd>{num(l.max_keys)}</dd>
              <dt>Requests per minute</dt><dd>{num(l.api_requests_per_minute)} per key</dd>
              <dt>Searches on devices</dt><dd>Unlimited (they run on your users' devices)</dd>
            </dl>
          </div>
        </div>
        {owner && (
          <div className="card" style={{ borderColor: "color-mix(in srgb, var(--bad) 35%, var(--line))" }}>
            <div className="card-head"><h2>Delete project</h2></div>
            <div className="card-body row between wrap">
              <p className="muted small grow">Deletes all collections, records and keys of this project. Apps using its keys stop syncing.</p>
              <Button variant="danger" onClick={() => setDeleting(true)}>Delete project</Button>
            </div>
          </div>
        )}
      </div>
      {deleting && (
        <ConfirmDialog
          title={`Delete ${project.name}?`}
          body="Everything in this project is deleted permanently. This can't be undone."
          confirmWord={project.name}
          actionLabel="Delete project"
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            await api("DELETE", `/api/projects/${project.id}`);
            await refresh();
            toast("Project deleted");
            nav("/");
          }}
        />
      )}
    </>
  );
}
