import { Link } from "react-router-dom";
import { api, apiBase, bytes, compact, num, type ApiKey, type Collection, type Usage } from "../api";
import { IDatabase, IKey, IPhone, IServer, IUpload } from "../components/icons";
import { CodeTabs, ErrorBox, Meter, PageLoading, useLoad, useTitle } from "../components/ui";
import { useProject } from "../project";
import { useSession } from "../session";
import { appSnippets, backendSnippets } from "../snippets";

export function Overview() {
  const { project } = useProject();
  const { config } = useSession();
  useTitle(project.name);
  const data = useLoad(
    async (signal) => {
      const [c, k, u] = await Promise.all([
        api<{ collections: Collection[] }>("GET", `/api/projects/${project.id}/collections`, undefined, { signal }),
        api<{ keys: ApiKey[] }>("GET", `/api/projects/${project.id}/keys`, undefined, { signal }),
        api<Usage>("GET", `/api/projects/${project.id}/usage?days=7`, undefined, { signal }),
      ]);
      return { collections: c.collections, keys: k.keys.filter((x) => !x.revoked_at), usage: u };
    },
    [project.id],
  );
  if (data.error) return <ErrorBox error={data.error} onRetry={data.reload} />;
  if (!data.data) return <PageLoading />;
  const { collections, keys, usage } = data.data;
  const records = collections.reduce((n, c) => n + c.record_count, 0);
  const storage = usage.storage_bytes;
  const requests = usage.totals.api_requests ?? 0;
  const searches = usage.totals.searches ?? 0;
  const base = apiBase(config);
  const first = collections[0]?.name ?? "products";
  const hasSecret = keys.some((k) => k.kind === "secret");
  const hasPublic = keys.some((k) => k.kind === "publishable");
  const hasData = records > 0;
  const steps = [
    { done: collections.length > 0, title: "Create a collection", body: "A collection holds one kind of thing to search: products, help articles, documents.", to: "collections?new=1", cta: "New collection", icon: <IDatabase width={16} height={16} /> },
    { done: hasSecret && hasPublic, title: "Create API keys", body: "A secret key for your backend and a publishable key for your app.", to: "keys", cta: "Manage keys", icon: <IKey width={16} height={16} /> },
    { done: hasData, title: "Add your data", body: "Import a CSV or JSON file here, or send records from your backend.", to: collections[0] ? `collections/${first}?tab=import` : "collections", cta: "Import data", icon: <IUpload width={16} height={16} /> },
  ];
  const remaining = steps.filter((s) => !s.done).length;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{project.name}</h1>
          <p>Everything your app needs for search: data in collections, keys to reach it, and usage at a glance.</p>
        </div>
      </div>

      <div className="grid cols-4" style={{ marginBottom: 20 }}>
        <div className="card card-pad stat">
          <div className="label">Collections</div>
          <div className="value">{collections.length}</div>
          <div className="sub">of {project.limits.max_collections} allowed</div>
        </div>
        <div className="card card-pad stat">
          <div className="label">Records</div>
          <div className="value">{compact(records)}</div>
          <div className="sub">{num(records)} total</div>
        </div>
        <div className="card card-pad stat">
          <div className="label">Storage</div>
          <div className="value">{bytes(storage)}</div>
          <Meter value={storage} max={project.limits.max_storage_bytes} />
          <div className="sub">of {bytes(project.limits.max_storage_bytes)}</div>
        </div>
        <div className="card card-pad stat">
          <div className="label">API requests · 7 days</div>
          <div className="value">{compact(requests)}</div>
          <div className="sub">{compact(searches)} cloud searches</div>
        </div>
      </div>

      {remaining > 0 && (
        <div className="card" style={{ marginBottom: 20 }}>
          <div className="card-head">
            <h2>Get started</h2>
            <span className="badge accent">{steps.length - remaining} of {steps.length} done</span>
          </div>
          <div className="card-body steps">
            {steps.map((s) => (
              <div key={s.title} className={`step ${s.done ? "done" : ""}`}>
                <div className="row between wrap">
                  <div className="grow">
                    <h3>{s.title}</h3>
                    <p className="muted small">{s.body}</p>
                  </div>
                  {!s.done && <Link to={s.to} className="btn sm">{s.icon} {s.cta}</Link>}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="card" style={{ marginBottom: 20 }}>
        <div className="card-head">
          <h2>How your app connects</h2>
        </div>
        <div className="card-body">
          <div className="grid cols-3">
            <div className="stack tight">
              <div className="row"><span className="avatar" style={{ background: "var(--ink-2)" }}><IServer width={16} height={16} /></span><h3>1 · Your backend writes</h3></div>
              <p className="small muted">Your server sends products, articles or documents with the <b>secret key</b>. Quanta turns text into vectors and stores them.</p>
            </div>
            <div className="stack tight">
              <div className="row"><span className="avatar"><IDatabase width={16} height={16} /></span><h3>2 · Quanta keeps the master copy</h3></div>
              <p className="small muted">Each collection is versioned. Every change gets a sequence number, so devices can fetch just the changes.</p>
            </div>
            <div className="stack tight">
              <div className="row"><span className="avatar" style={{ background: "var(--good)" }}><IPhone width={16} height={16} /></span><h3>3 · Apps search on the device</h3></div>
              <p className="small muted">Your app syncs with the <b>publishable key</b> and searches locally: instant results, works offline, queries stay private.</p>
            </div>
          </div>
        </div>
      </div>

      <div className="grid cols-2">
        <div className="card">
          <div className="card-head"><h2>In your app</h2><span className="badge good">read-only key</span></div>
          <div className="card-body">
            <CodeTabs samples={appSnippets(base, first)} />
          </div>
        </div>
        <div className="card">
          <div className="card-head"><h2>On your backend</h2><span className="badge warn">secret key</span></div>
          <div className="card-body">
            <CodeTabs samples={backendSnippets(base, first)} />
          </div>
        </div>
      </div>
    </>
  );
}
