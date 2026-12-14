import { api, ago, num, type AuditEvent, type Job } from "../api";
import { IActivity } from "../components/icons";
import { Empty, ErrorBox, PageLoading, useLoad, useTitle } from "../components/ui";
import { useProject } from "../project";

const LABELS: Record<string, string> = {
  "project.create": "Created the project",
  "project.rename": "Renamed the project",
  "key.create": "Created an API key",
  "key.revoke": "Revoked an API key",
  "collection.create": "Created a collection",
  "collection.update": "Updated a collection",
  "collection.delete": "Deleted a collection",
  "collection.import": "Started an import",
  "records.delete": "Deleted records",
};

export function Activity() {
  const { project } = useProject();
  useTitle(`Activity · ${project.name}`);
  const d = useLoad(
    async (signal) => {
      const [a, j] = await Promise.all([
        api<{ events: AuditEvent[] }>("GET", `/api/projects/${project.id}/audit?limit=200`, undefined, { signal }),
        api<{ jobs: Job[] }>("GET", `/api/projects/${project.id}/jobs`, undefined, { signal }),
      ]);
      return { events: a.events, jobs: j.jobs };
    },
    [project.id],
  );
  if (d.error) return <ErrorBox error={d.error} onRetry={d.reload} />;
  if (!d.data) return <PageLoading />;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Activity</h1>
          <p>Who changed what in this project, and the status of data imports.</p>
        </div>
      </div>
      {d.data.jobs.length > 0 && (
        <div className="card" style={{ marginBottom: 20 }}>
          <div className="card-head"><h2>Imports</h2></div>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Collection</th><th>Status</th><th>Rows</th><th>Started</th><th>Note</th></tr></thead>
              <tbody>
                {d.data.jobs.map((j) => (
                  <tr key={j.id}>
                    <td className="mono">{j.collection ?? "(deleted)"}</td>
                    <td><span className={`badge ${j.status === "completed" ? (j.failed ? "warn" : "good") : j.status === "failed" ? "bad" : "accent"}`}>{j.status}</span></td>
                    <td className="small">{num(j.processed)} / {num(j.total)}{j.failed ? ` · ${num(j.failed)} skipped` : ""}</td>
                    <td className="small muted nowrap">{ago(j.created_at)}</td>
                    <td className="small muted">{j.error ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <div className="card">
        <div className="card-head"><h2>Audit log</h2></div>
        {d.data.events.length === 0 ? (
          <Empty icon={<IActivity />} title="Nothing yet">Changes to keys, collections and settings appear here.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Event</th><th>Detail</th><th>By</th><th>IP</th><th>When</th></tr></thead>
              <tbody>
                {d.data.events.map((e, i) => (
                  <tr key={i}>
                    <td>
                      <div style={{ fontWeight: 560 }}>{LABELS[e.action] ?? e.action}</div>
                      <div className="tiny muted mono">{e.action}</div>
                    </td>
                    <td className="small">{e.detail}</td>
                    <td className="small">{e.user ?? "—"}</td>
                    <td className="small muted mono">{e.ip}</td>
                    <td className="small muted nowrap" title={new Date(e.at * 1000).toLocaleString()}>{ago(e.at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
