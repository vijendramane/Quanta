import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, apiBase, bytes, date, num, type Collection, type Hit, type Job } from "../api";
import { IChevronRight, IPlus, ISearch, ITrash, IUpload } from "../components/icons";
import {
  Button, CodeTabs, ConfirmDialog, Empty, ErrorBox, Field, Modal, PageLoading, TextInput, errorMessage, useLoad, useTitle, useToast,
} from "../components/ui";
import { canAdmin, useProject } from "../project";
import { useSession } from "../session";
import { appSnippets } from "../snippets";

type Tab = "records" | "search" | "import" | "connect" | "settings";
const TABS: { id: Tab; label: string }[] = [
  { id: "search", label: "Search playground" },
  { id: "records", label: "Records" },
  { id: "import", label: "Import" },
  { id: "connect", label: "Connect" },
  { id: "settings", label: "Settings" },
];

export function CollectionDetail() {
  const { project } = useProject();
  const { name = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = (params.get("tab") as Tab) || "search";
  useTitle(`${name} · ${project.name}`);
  const col = useLoad(
    (signal) => api<Collection>("GET", `/api/projects/${project.id}/collections/${encodeURIComponent(name)}`, undefined, { signal }),
    [project.id, name],
  );
  if (col.error) return <ErrorBox error={col.error} onRetry={col.reload} />;
  if (!col.data) return <PageLoading />;
  const c = col.data;
  return (
    <>
      <div className="crumbs">
        <Link to={`/p/${project.id}/collections`}>Collections</Link> <IChevronRight width={14} height={14} />
        <span className="mono">{c.name}</span>
      </div>
      <div className="page-head">
        <div>
          <h1 className="mono">{c.name}</h1>
          <p>
            {c.description || "No description."} · {num(c.record_count)} records · {bytes(c.storage_bytes)} ·{" "}
            {c.embedding ? c.embedding.model : `your own ${c.dimension}-d vectors`}
          </p>
        </div>
      </div>
      <div className="tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setParams({ tab: t.id }, { replace: true })}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === "search" && <SearchTab c={c} />}
      {tab === "records" && <RecordsTab c={c} onChange={col.reload} />}
      {tab === "import" && <ImportTab c={c} onDone={col.reload} />}
      {tab === "connect" && <ConnectTab c={c} />}
      {tab === "settings" && <SettingsTab c={c} onChange={col.reload} />}
    </>
  );
}

function base(pid: string, name: string) {
  return `/api/projects/${pid}/collections/${encodeURIComponent(name)}`;
}

// ---------------------------------------------------------------- search
function SearchTab({ c }: { c: Collection }) {
  const { project } = useProject();
  const byo = !c.embedding;
  const [query, setQuery] = useState("");
  const [k, setK] = useState(10);
  const [filter, setFilter] = useState("");
  const [exact, setExact] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [res, setRes] = useState<{ results: Hit[]; took_ms: number } | null>(null);
  const run = async () => {
    setErr(null);
    let f: unknown;
    if (filter.trim()) {
      try {
        f = JSON.parse(filter);
      } catch {
        setErr("The filter isn't valid JSON. Example: {\"category\": \"shoes\", \"price\": {\"$lt\": 100}}");
        return;
      }
    }
    const body: Record<string, unknown> = { k, exact };
    if (byo) {
      try {
        const v = JSON.parse(query);
        if (!Array.isArray(v)) throw new Error();
        body.vector = v;
      } catch {
        setErr(`Enter a JSON array of ${c.dimension} numbers.`);
        return;
      }
    } else body.text = query;
    if (f !== undefined) body.filter = f;
    setBusy(true);
    try {
      setRes(await api("POST", `${base(project.id, c.name)}/search`, body));
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid" style={{ gridTemplateColumns: "minmax(0, 340px) minmax(0, 1fr)", alignItems: "start" }} data-responsive>
      <form className="card card-pad stack" onSubmit={(e) => { e.preventDefault(); run(); }}>
        <Field label={byo ? "Query vector" : "Query"} hint={byo ? `JSON array of ${c.dimension} numbers` : "Type what a user would search for."}>
          {byo ? (
            <textarea className="textarea mono-input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="[0.12, -0.4, ...]" />
          ) : (
            <input className="input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="waterproof boots for hiking" autoFocus />
          )}
        </Field>
        <Field label="Filter (optional)" hint={<>Metadata conditions, e.g. <span className="inline-code">{`{"in_stock": true}`}</span></>}>
          <textarea className="textarea mono-input" style={{ minHeight: 70 }} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder='{"price": {"$lte": 100}}' />
        </Field>
        <div className="row">
          <Field label="Results">
            <select className="select" value={k} onChange={(e) => setK(Number(e.target.value))} style={{ width: 90 }}>
              {[5, 10, 20, 50].map((n) => <option key={n}>{n}</option>)}
            </select>
          </Field>
          <label className="check small" style={{ marginTop: 22 }}>
            <input type="checkbox" checked={exact} onChange={(e) => setExact(e.target.checked)} /> Exact (no index)
          </label>
        </div>
        {err && <div className="alert bad small">{err}</div>}
        <Button type="submit" variant="primary" loading={busy} disabled={!query.trim()}>
          <ISearch width={16} height={16} /> Search
        </Button>
      </form>
      <div className="card">
        <div className="card-head">
          <h2>Results</h2>
          {res && <span className="muted small">{res.results.length} results · {res.took_ms} ms on the server</span>}
        </div>
        {!res ? (
          <Empty icon={<ISearch />} title="Try a search">
            {c.record_count === 0 ? "This collection is empty. Import some data first." : "Results show the closest records with their similarity score and metadata."}
          </Empty>
        ) : res.results.length === 0 ? (
          <Empty icon={<ISearch />} title="No matches">Try other words or remove the filter.</Empty>
        ) : (
          <div>
            {res.results.map((h, i) => (
              <div className="hit" key={h.id}>
                <div className="row between">
                  <div className="row" style={{ gap: 8 }}>
                    <span className="muted tiny">#{i + 1}</span>
                    <span className="mono hit-id" style={{ fontWeight: 600 }}>{h.id}</span>
                  </div>
                  <div className="row small" style={{ gap: 8 }}>
                    {h.score !== undefined ? (
                      <>
                        <span className="score-bar"><span style={{ width: `${Math.max(0, Math.min(1, h.score)) * 100}%` }} /></span>
                        <span className="mono">{h.score.toFixed(3)}</span>
                      </>
                    ) : (
                      <span className="mono muted">d={h.distance.toFixed(3)}</span>
                    )}
                  </div>
                </div>
                {h.metadata && <MetaPreview meta={h.metadata} />}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function MetaPreview({ meta }: { meta: Record<string, unknown> }) {
  const { text, ...rest } = meta;
  return (
    <>
      {typeof text === "string" && <p style={{ marginTop: 6 }}>{text.length > 280 ? text.slice(0, 280) + "…" : text}</p>}
      {Object.keys(rest).length > 0 && (
        <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
          {Object.entries(rest).slice(0, 12).map(([k, v]) => (
            <span key={k} className="badge" title={JSON.stringify(v)}>
              <span className="muted">{k}:</span> {short(v)}
            </span>
          ))}
        </div>
      )}
    </>
  );
}

function short(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 40 ? s.slice(0, 40) + "…" : s;
}

// ---------------------------------------------------------------- records
function RecordsTab({ c, onChange }: { c: Collection; onChange: () => void }) {
  const { project } = useProject();
  const admin = canAdmin(project.role);
  const toast = useToast();
  const [pages, setPages] = useState<string[]>([""]);
  const after = pages[pages.length - 1]!;
  const list = useLoad(
    (signal) =>
      api<{ records: { id: string; metadata: Record<string, unknown> | null }[]; next: string | null; total: number }>(
        "GET",
        `${base(project.id, c.name)}/records?limit=25&after=${encodeURIComponent(after)}`,
        undefined,
        { signal },
      ),
    [project.id, c.name, after],
  );
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [lookup, setLookup] = useState("");

  return (
    <div className="stack">
      <div className="row wrap between">
        <form className="row" onSubmit={(e) => { e.preventDefault(); if (lookup.trim()) setOpen(lookup.trim()); }}>
          <input className="input" style={{ width: 240 }} placeholder="Find by id" value={lookup} onChange={(e) => setLookup(e.target.value)} aria-label="Record id" />
          <Button type="submit" disabled={!lookup.trim()}>Open</Button>
        </form>
        {admin && <Button variant="primary" onClick={() => setAdding(true)}><IPlus width={16} height={16} /> Add record</Button>}
      </div>
      <div className="card">
        {list.error ? (
          <div className="card-body"><ErrorBox error={list.error} onRetry={list.reload} /></div>
        ) : !list.data ? (
          <PageLoading />
        ) : list.data.records.length === 0 ? (
          <Empty icon={<IUpload />} title="No records yet">Import a file or send records from your backend.</Empty>
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Id</th><th>Metadata</th><th /></tr></thead>
                <tbody>
                  {list.data.records.map((r) => (
                    <tr key={r.id} className="clickable" onClick={() => setOpen(r.id)}>
                      <td className="mono nowrap" style={{ fontWeight: 600 }}>{r.id}</td>
                      <td className="small" style={{ maxWidth: 560 }}>
                        <span className="muted" style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {r.metadata ? JSON.stringify(r.metadata) : "—"}
                        </span>
                      </td>
                      <td className="actions">
                        {admin && (
                          <button className="btn ghost icon-btn sm" aria-label={`Delete ${r.id}`} onClick={(e) => { e.stopPropagation(); setDeleting(r.id); }}>
                            <ITrash width={16} height={16} />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="card-foot row between">
              <span className="small muted">{num(list.data.total)} records</span>
              <div className="row">
                <Button size="sm" disabled={pages.length === 1} onClick={() => setPages(pages.slice(0, -1))}>Previous</Button>
                <Button size="sm" disabled={!list.data.next} onClick={() => list.data?.next && setPages([...pages, list.data.next])}>Next</Button>
              </div>
            </div>
          </>
        )}
      </div>
      {open && <RecordModal c={c} id={open} onClose={() => setOpen(null)} />}
      {adding && <AddRecord c={c} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); list.reload(); onChange(); toast("Record saved"); }} />}
      {deleting && (
        <ConfirmDialog
          title="Delete record?"
          body={<>Record <span className="inline-code">{deleting}</span> will be removed here and from every device at its next sync.</>}
          actionLabel="Delete record"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await api("DELETE", `${base(project.id, c.name)}/records/${encodeURIComponent(deleting)}`);
            toast("Record deleted");
            list.reload();
            onChange();
          }}
        />
      )}
    </div>
  );
}

function RecordModal({ c, id, onClose }: { c: Collection; id: string; onClose: () => void }) {
  const { project } = useProject();
  const r = useLoad(
    (signal) =>
      api<{ id: string; metadata: unknown; vector: number[] }>("GET", `${base(project.id, c.name)}/records/${encodeURIComponent(id)}`, undefined, { signal }),
    [id],
  );
  return (
    <Modal wide title={<span className="mono">{id}</span>} onClose={onClose}>
      {r.error ? (
        <ErrorBox error={r.error} />
      ) : !r.data ? (
        <PageLoading />
      ) : (
        <div className="stack">
          <div>
            <div className="label">Metadata</div>
            <pre className="code" style={{ marginTop: 6, maxHeight: 320, whiteSpace: "pre-wrap" }}>{JSON.stringify(r.data.metadata, null, 2) ?? "null"}</pre>
          </div>
          <div>
            <div className="label">Vector · {r.data.vector.length} numbers</div>
            <pre className="json">[{r.data.vector.slice(0, 16).map((x) => x.toFixed(4)).join(", ")}{r.data.vector.length > 16 ? ", …" : ""}]</pre>
          </div>
        </div>
      )}
    </Modal>
  );
}

function AddRecord({ c, onClose, onSaved }: { c: Collection; onClose: () => void; onSaved: () => void }) {
  const { project } = useProject();
  const byo = !c.embedding;
  const [id, setId] = useState("");
  const [text, setText] = useState("");
  const [meta, setMeta] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    setErr(null);
    const rec: Record<string, unknown> = { id: id.trim() };
    if (byo) {
      try {
        rec.vector = JSON.parse(text);
      } catch {
        setErr("The vector must be a JSON array of numbers.");
        return;
      }
    } else rec.text = text;
    if (meta.trim()) {
      try {
        rec.metadata = JSON.parse(meta);
      } catch {
        setErr("Metadata must be a JSON object.");
        return;
      }
    }
    setBusy(true);
    try {
      await api("POST", `${base(project.id, c.name)}/records`, { records: [rec] });
      onSaved();
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      wide
      title="Add or replace a record"
      description="A record with the same id is replaced."
      onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!id.trim() || !text.trim()} onClick={save}>Save record</Button></>}
    >
      <div className="stack">
        <TextInput label="Id" className="input mono" placeholder="sku-1042" value={id} onChange={(e) => setId(e.target.value)} />
        <Field label={byo ? `Vector (${c.dimension} numbers)` : "Text"} hint={byo ? undefined : "What this record is about. It's turned into a vector and searched."}>
          <textarea className={`textarea ${byo ? "mono-input" : ""}`} value={text} onChange={(e) => setText(e.target.value)} placeholder={byo ? "[0.1, 0.2, ...]" : "Waterproof hiking boots with ankle support"} />
        </Field>
        <Field label="Metadata (optional JSON)" hint="Used for filters and returned with results.">
          <textarea className="textarea mono-input" value={meta} onChange={(e) => setMeta(e.target.value)} placeholder='{"price": 129, "in_stock": true}' />
        </Field>
        {err && <div className="alert bad">{err}</div>}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- import
type Format = "csv" | "json" | "jsonl";

function ImportTab({ c, onDone }: { c: Collection; onDone: () => void }) {
  const { project } = useProject();
  const { config } = useSession();
  const admin = canAdmin(project.role);
  const byo = !c.embedding;
  const [file, setFile] = useState<File | null>(null);
  const [format, setFormat] = useState<Format>("csv");
  const [columns, setColumns] = useState<string[]>([]);
  const [sample, setSample] = useState<Record<string, unknown>[]>([]);
  const [idField, setIdField] = useState("");
  const [textFields, setTextFields] = useState<string[]>([]);
  const [vectorField, setVectorField] = useState("");
  const [metaFields, setMetaFields] = useState<string[]>([]);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const max = config?.limits.max_import_bytes ?? 200 * 1024 * 1024;

  const pick = useCallback(async (f: File) => {
    setErr(null);
    setJobId(null);
    if (f.size > max) {
      setErr(`That file is ${bytes(f.size)}. The limit is ${bytes(max)}; split it into smaller files.`);
      return;
    }
    const fmt: Format = /\.jsonl$|\.ndjson$/i.test(f.name) ? "jsonl" : /\.json$/i.test(f.name) ? "json" : "csv";
    const head = await f.slice(0, 256 * 1024).text();
    let rows: Record<string, unknown>[] = [];
    try {
      rows = previewRows(fmt, head);
    } catch (e) {
      setErr(`Couldn't read the file: ${errorMessage(e)}`);
      return;
    }
    const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    setFile(f);
    setFormat(fmt);
    setColumns(cols);
    setSample(rows.slice(0, 5));
    const find = (re: RegExp) => cols.find((x) => re.test(x)) ?? "";
    const id = find(/^(id|sku|uuid|key|_id)$/i);
    const texts = ["title", "name", "question", "text", "content", "body", "description", "answer", "summary"]
      .map((n) => cols.find((x) => x.toLowerCase() === n))
      .filter((x): x is string => !!x);
    const vec = find(/^(vector|embedding|embeddings)$/i);
    setIdField(id);
    setTextFields(byo ? [] : texts.length ? texts : cols.filter((x) => x !== id).slice(0, 1));
    setVectorField(byo ? vec : "");
    setMetaFields(cols.filter((x) => x !== id && x !== vec));
  }, [byo, max]);

  if (!admin) return <div className="alert info">Only project owners and admins can import data.</div>;
  if (jobId) return <ImportProgress jobId={jobId} onDone={onDone} onAgain={() => { setJobId(null); setFile(null); }} />;

  const start = async () => {
    if (!file) return;
    setBusy(true);
    setErr(null);
    const q = new URLSearchParams({ format });
    if (idField) q.set("id_field", idField);
    if (textFields.length) q.set("text_field", textFields.join(","));
    if (vectorField) q.set("vector_field", vectorField);
    q.set("metadata_fields", metaFields.join(","));
    try {
      const r = await api<{ job_id: string }>("POST", `${base(project.id, c.name)}/import?${q}`, undefined, {
        raw: file,
        contentType: format === "csv" ? "text/csv" : "application/json",
      });
      setJobId(r.job_id);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      {!file ? (
        <div
          className={`dropzone ${over ? "over" : ""}`}
          role="button"
          tabIndex={0}
          onClick={() => input.current?.click()}
          onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f) pick(f); }}
        >
          <IUpload width={28} height={28} style={{ color: "var(--accent)" }} />
          <h3 style={{ marginTop: 8 }}>Drop a CSV, JSON or JSON Lines file</h3>
          <p className="muted small" style={{ marginTop: 4 }}>or click to choose one · up to {bytes(max)}</p>
          <input ref={input} type="file" accept=".csv,.json,.jsonl,.ndjson,text/csv,application/json" hidden onChange={(e) => e.target.files?.[0] && pick(e.target.files[0])} />
        </div>
      ) : (
        <div className="card">
          <div className="card-head">
            <div>
              <h2>{file.name}</h2>
              <div className="small muted">{bytes(file.size)} · {format.toUpperCase()} · {columns.length} columns</div>
            </div>
            <Button size="sm" onClick={() => setFile(null)}>Choose another file</Button>
          </div>
          <div className="card-body stack">
            <div className="grid cols-3">
              <Field label="Id column" hint="Records with the same id are updated.">
                <select className="select" value={idField} onChange={(e) => setIdField(e.target.value)}>
                  <option value="">Generate ids</option>
                  {columns.map((x) => <option key={x}>{x}</option>)}
                </select>
              </Field>
              {byo ? (
                <Field label="Vector column" hint={`Arrays of ${c.dimension} numbers.`}>
                  <select className="select" value={vectorField} onChange={(e) => setVectorField(e.target.value)}>
                    <option value="">Choose…</option>
                    {columns.map((x) => <option key={x}>{x}</option>)}
                  </select>
                </Field>
              ) : (
                <Field label="Text to search" hint="Checked columns are joined and searched.">
                  <div className="stack tight" style={{ maxHeight: 140, overflow: "auto", padding: "4px 2px" }}>
                    {columns.filter((x) => x !== idField).map((x) => (
                      <label key={x} className="check small">
                        <input type="checkbox" checked={textFields.includes(x)} onChange={(e) => setTextFields(e.target.checked ? [...textFields, x] : textFields.filter((y) => y !== x))} />
                        <span className="mono">{x}</span>
                      </label>
                    ))}
                  </div>
                </Field>
              )}
              <Field label="Keep as metadata" hint="For filters and display.">
                <div className="stack tight" style={{ maxHeight: 140, overflow: "auto", padding: "4px 2px" }}>
                  {columns.filter((x) => x !== idField && x !== vectorField).map((x) => (
                    <label key={x} className="check small">
                      <input type="checkbox" checked={metaFields.includes(x)} onChange={(e) => setMetaFields(e.target.checked ? [...metaFields, x] : metaFields.filter((y) => y !== x))} />
                      <span className="mono">{x}</span>
                    </label>
                  ))}
                </div>
              </Field>
            </div>
            {sample.length > 0 && (
              <div>
                <div className="label" style={{ marginBottom: 6 }}>Preview</div>
                <div className="table-wrap card" style={{ boxShadow: "none" }}>
                  <table className="table">
                    <thead><tr>{columns.slice(0, 8).map((x) => <th key={x}>{x}</th>)}</tr></thead>
                    <tbody>
                      {sample.map((r, i) => (
                        <tr key={i}>{columns.slice(0, 8).map((x) => <td key={x} className="small">{short(r[x] ?? "")}</td>)}</tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
            {err && <div className="alert bad">{err}</div>}
          </div>
          <div className="card-foot row end">
            <Button variant="primary" loading={busy} disabled={byo ? !vectorField : textFields.length === 0} onClick={start}>
              <IUpload width={16} height={16} /> Import
            </Button>
          </div>
        </div>
      )}
      {!file && err && <div className="alert bad">{err}</div>}
      <div className="alert info small">
        <div>
          <b>Tip:</b> for a shop, use columns like <span className="inline-code">id, name, description, category, price, in_stock</span> and search
          <span className="inline-code">name</span> + <span className="inline-code">description</span>. Numbers and true/false values become typed metadata you can filter on.
        </div>
      </div>
    </div>
  );
}

function ImportProgress({ jobId, onDone, onAgain }: { jobId: string; onDone: () => void; onAgain: () => void }) {
  const { project } = useProject();
  const [job, setJob] = useState<Job | null>(null);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const j = await api<Job>("GET", `/api/projects/${project.id}/jobs/${jobId}`);
        if (stop) return;
        setJob(j);
        if (j.status === "running" || j.status === "queued") setTimeout(tick, 700);
        else onDone();
      } catch (e) {
        if (!stop) setErr(e);
      }
    };
    tick();
    return () => {
      stop = true;
    };
  }, [jobId, project.id, onDone]);
  if (err) return <ErrorBox error={err} />;
  if (!job) return <PageLoading />;
  const pct = job.total ? Math.round(((job.processed + job.failed) / job.total) * 100) : 0;
  const running = job.status === "running" || job.status === "queued";
  return (
    <div className="card card-pad stack">
      <div className="row between">
        <h2>{running ? "Importing…" : job.status === "completed" ? "Import finished" : "Import failed"}</h2>
        <span className={`badge ${running ? "accent" : job.failed || job.status === "failed" ? "warn" : "good"}`}>{job.status}</span>
      </div>
      <div className="progress"><span style={{ width: `${pct}%` }} /></div>
      <div className="small muted">
        {num(job.processed)} imported · {num(job.failed)} skipped · {num(job.total)} rows
      </div>
      {job.error && <div className="alert warn small">{job.error}</div>}
      {!running && (
        <div className="row">
          <Button onClick={onAgain}>Import another file</Button>
        </div>
      )}
    </div>
  );
}

/** Parse the first part of a file for the preview (the server parses the whole file). */
function previewRows(format: Format, text: string): Record<string, unknown>[] {
  text = text.replace(/^﻿/, "");
  if (format === "jsonl") {
    return text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 50).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return []; // the last line may be cut off
      }
    });
  }
  if (format === "json") {
    try {
      const v = JSON.parse(text);
      if (!Array.isArray(v)) throw new Error("the file must contain an array of objects");
      return v.slice(0, 50);
    } catch (e) {
      // Large file cut at 256 KB: take the complete objects at its start.
      const m = text.match(/\{[^{}]*\}/g);
      if (!m) throw e;
      return m.slice(0, 50).flatMap((s) => {
        try {
          return [JSON.parse(s)];
        } catch {
          return [];
        }
      });
    }
  }
  const lines = parseCsv(text).slice(0, 51);
  const header = lines[0] ?? [];
  if (header.length === 0) throw new Error("no header row found");
  return lines.slice(1).filter((r) => r.length > 1 || r[0]).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------- connect
function ConnectTab({ c }: { c: Collection }) {
  const { project } = useProject();
  const { config } = useSession();
  const url = apiBase(config);
  const offline = !c.embedding || config?.embedding_providers.find((p) => p.name === c.embedding?.provider)?.on_device;
  return (
    <div className="stack">
      <div className="grid cols-3">
        <div className="card card-pad">
          <div className="label tiny muted">Collection</div>
          <div className="mono" style={{ fontWeight: 600, marginTop: 4 }}>{c.name}</div>
        </div>
        <div className="card card-pad">
          <div className="label tiny muted">API base URL</div>
          <div className="mono small" style={{ fontWeight: 600, marginTop: 4, overflowWrap: "anywhere" }}>{url}</div>
        </div>
        <div className="card card-pad">
          <div className="label tiny muted">Text search offline</div>
          <div style={{ fontWeight: 600, marginTop: 4 }}>
            {c.embedding ? (offline ? "Yes, on the device" : "Cached queries only") : "Search with vectors"}
          </div>
        </div>
      </div>
      <div className="card">
        <div className="card-head">
          <h2>Use it in your app</h2>
          <Link to={`/p/${project.id}/keys`} className="btn sm">Get a publishable key</Link>
        </div>
        <div className="card-body">
          <CodeTabs samples={appSnippets(url, c.name)} />
        </div>
      </div>
      <div className="card card-pad">
        <h3>REST endpoints</h3>
        <dl className="kv" style={{ marginTop: 12 }}>
          {[
            ["Search", "POST", "/search"],
            ["Add / update", "POST", "/records"],
            ["Delete", "POST", "/records/delete"],
            ["Get one", "GET", "/records/{id}"],
            ["Download (devices)", "GET", "/snapshot"],
            ["Changes since (devices)", "GET", "/changes?since=SEQ"],
          ].map(([label, m, p]) => (
            <div key={label} style={{ display: "contents" }}>
              <dt>{label}</dt>
              <dd className="mono small"><span className="badge">{m}</span> /v1/collections/{c.name}{p}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- settings
function SettingsTab({ c, onChange }: { c: Collection; onChange: () => void }) {
  const { project } = useProject();
  const admin = canAdmin(project.role);
  const toast = useToast();
  const nav = useNavigate();
  const [desc, setDesc] = useState(c.description);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const info = useMemo(
    () =>
      [
        ["Records", num(c.record_count)],
        ["Storage", bytes(c.storage_bytes)],
        ["Dimension", String(c.dimension)],
        ["Distance", c.metric],
        ["Embedding", c.embedding ? `${c.embedding.model} (${c.embedding.provider})` : "Your own vectors"],
        ["Index", c.index ? `HNSW · M ${c.index.m} · ef ${c.index.ef_search} · build ${c.index.ef_construction}` : "—"],
        [
          "Compression",
          c.compression
            ? c.compression.trained
              ? `On · ${c.compression.bytes_per_vector} bytes/vector (${c.compression.ratio.toFixed(0)}× smaller)`
              : `Starts at ${num(c.compression.trains_at)} records`
            : "Off",
        ],
        ["Version (seq)", String(c.seq)],
        ["Created", date(c.created_at)],
        ["Id", c.id],
      ] as const,
    [c],
  );
  return (
    <div className="stack">
      <div className="card">
        <div className="card-head"><h2>Details</h2></div>
        <div className="card-body">
          <dl className="kv">
            {info.map(([k, v]) => (
              <div key={k} style={{ display: "contents" }}><dt>{k}</dt><dd className={k === "Id" ? "mono small" : ""}>{v}</dd></div>
            ))}
          </dl>
        </div>
      </div>
      {admin && (
        <>
          <form
            className="card"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              try {
                await api("PATCH", base(project.id, c.name), { description: desc });
                toast("Saved");
                onChange();
              } catch (e) {
                toast(errorMessage(e), "bad");
              } finally {
                setBusy(false);
              }
            }}
          >
            <div className="card-head"><h2>Description</h2></div>
            <div className="card-body">
              <TextInput label="Description" value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={500} />
            </div>
            <div className="card-foot row end">
              <Button type="submit" variant="primary" loading={busy} disabled={desc === c.description}>Save</Button>
            </div>
          </form>
          <div className="card" style={{ borderColor: "color-mix(in srgb, var(--bad) 35%, var(--line))" }}>
            <div className="card-head"><h2>Delete collection</h2></div>
            <div className="card-body row between wrap">
              <p className="muted small grow">Deletes every record. Apps that synced it keep their copy until they sync again, then get an error.</p>
              <Button variant="danger" onClick={() => setDeleting(true)}>Delete collection</Button>
            </div>
          </div>
        </>
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete ${c.name}?`}
          body={<>This permanently deletes <b>{num(c.record_count)} records</b>. It can't be undone.</>}
          confirmWord={c.name}
          actionLabel="Delete forever"
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            await api("DELETE", base(project.id, c.name));
            toast("Collection deleted");
            nav(`/p/${project.id}/collections`);
          }}
        />
      )}
    </div>
  );
}
