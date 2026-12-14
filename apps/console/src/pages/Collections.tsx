import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, ago, bytes, num, type Collection, type Provider } from "../api";
import { IDatabase, IPlus } from "../components/icons";
import { Button, Empty, ErrorBox, Field, Modal, PageLoading, TextInput, errorMessage, useLoad, useTitle } from "../components/ui";
import { canAdmin, useProject } from "../project";
import { useSession } from "../session";

export function Collections() {
  const { project } = useProject();
  useTitle(`Collections · ${project.name}`);
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(params.get("new") === "1");
  const nav = useNavigate();
  const list = useLoad(
    (signal) => api<{ collections: Collection[] }>("GET", `/api/projects/${project.id}/collections`, undefined, { signal }),
    [project.id],
  );
  const admin = canAdmin(project.role);
  const close = () => {
    setCreating(false);
    if (params.has("new")) setParams({}, { replace: true });
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Collections</h1>
          <p>Each collection is a searchable set of records, such as products or help articles. Apps sync whole collections to the device.</p>
        </div>
        {admin && (
          <Button variant="primary" onClick={() => setCreating(true)}>
            <IPlus width={16} height={16} /> New collection
          </Button>
        )}
      </div>
      {list.error ? (
        <ErrorBox error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <PageLoading />
      ) : list.data.collections.length === 0 ? (
        <div className="card">
          <Empty
            icon={<IDatabase />}
            title="No collections yet"
            action={admin && <Button variant="primary" onClick={() => setCreating(true)}>Create a collection</Button>}
          >
            Create one for each kind of thing your users search, for example “products” or “faq”.
          </Empty>
        </div>
      ) : (
        <div className="card table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Records</th>
                <th>Embedding</th>
                <th>Size</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {list.data.collections.map((c) => (
                <tr
                  key={c.id}
                  className="clickable"
                  tabIndex={0}
                  onClick={() => nav(c.name)}
                  onKeyDown={(e) => e.key === "Enter" && nav(c.name)}
                >
                  <td>
                    <div style={{ fontWeight: 600 }} className="mono">{c.name}</div>
                    {c.description && <div className="tiny muted">{c.description}</div>}
                  </td>
                  <td>{num(c.record_count)}</td>
                  <td>
                    {c.embedding ? (
                      <span className="badge accent">{c.embedding.model}</span>
                    ) : (
                      <span className="badge">own vectors · {c.dimension}d</span>
                    )}
                  </td>
                  <td className="nowrap">{bytes(c.storage_bytes)}</td>
                  <td className="nowrap muted">{ago(c.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creating && <CreateCollection onClose={close} />}
    </>
  );
}

function CreateCollection({ onClose }: { onClose: () => void }) {
  const { project } = useProject();
  const { config } = useSession();
  const providers = useMemo<Provider[]>(() => config?.embedding_providers ?? [], [config]);
  const nav = useNavigate();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [embedding, setEmbedding] = useState("default");
  const [dimension, setDimension] = useState("384");
  const [metric, setMetric] = useState("cosine");
  const [advanced, setAdvanced] = useState(false);
  const [m, setM] = useState("");
  const [efSearch, setEfSearch] = useState("");
  const [compression, setCompression] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const d = providers.find((p) => p.default);
    if (d) setEmbedding(d.name);
  }, [providers]);

  const nameOk = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name);
  const byo = embedding === "none";
  const chosen = providers.find((p) => p.name === embedding);

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const body: Record<string, unknown> = { name, description, embedding, metric };
      if (byo) body.dimension = Number(dimension);
      const index: Record<string, unknown> = { compression };
      if (m) index.m = Number(m);
      if (efSearch) index.ef_search = Number(efSearch);
      body.index = index;
      await api("POST", `/api/projects/${project.id}/collections`, body);
      nav(`/p/${project.id}/collections/${name}`);
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      wide
      title="New collection"
      description="Pick how text becomes vectors. This can't be changed later without re-importing."
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!nameOk || (byo && !(Number(dimension) > 0))} onClick={submit}>
            Create collection
          </Button>
        </>
      }
    >
      <div className="stack">
        <TextInput
          label="Name"
          placeholder="products"
          value={name}
          onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
          error={name && !nameOk ? "Use lowercase letters, numbers, - and _ (start with a letter or number)." : null}
          hint="Used in the API and SDK, e.g. quanta.sync(“products”)."
          className="input mono"
        />
        <TextInput label="Description (optional)" placeholder="Shop catalogue" value={description} onChange={(e) => setDescription(e.target.value)} />
        <Field label="Embedding">
          <div className="stack tight" role="radiogroup">
            {providers.map((p) => (
              <label key={p.name} className="check card card-pad" style={{ padding: 12, boxShadow: "none", borderColor: embedding === p.name ? "var(--accent)" : undefined }}>
                <input type="radio" name="embedding" checked={embedding === p.name} onChange={() => setEmbedding(p.name)} />
                <span className="grow">
                  <span className="row wrap" style={{ gap: 8 }}>
                    <b>{p.label}</b>
                    <span className="badge">{p.dimensions} dims</span>
                    {p.on_device ? <span className="badge good">text search offline</span> : <span className="badge">query embedding online</span>}
                    {p.default && <span className="badge accent">default</span>}
                  </span>
                  <span className="tiny muted" style={{ display: "block", marginTop: 2 }}>
                    {p.on_device
                      ? "Matches words and phrases. Runs on the device too, so text search works with no internet."
                      : `Understands meaning (${p.model}). Devices ask the server to embed new queries.`}
                  </span>
                </span>
              </label>
            ))}
            <label className="check card card-pad" style={{ padding: 12, boxShadow: "none", borderColor: byo ? "var(--accent)" : undefined }}>
              <input type="radio" name="embedding" checked={byo} onChange={() => setEmbedding("none")} />
              <span className="grow">
                <b>Bring your own vectors</b>
                <span className="tiny muted" style={{ display: "block", marginTop: 2 }}>
                  You send vectors from your own model (OpenAI, CLIP, Cohere…). Search with vectors.
                </span>
              </span>
            </label>
          </div>
        </Field>
        {byo && (
          <div className="grid cols-2">
            <TextInput label="Dimension" type="number" min={1} max={config?.limits.max_dimension} value={dimension} onChange={(e) => setDimension(e.target.value)} hint="Length of your vectors, e.g. 384, 768, 1536." />
            <Field label="Distance">
              <select className="select" value={metric} onChange={(e) => setMetric(e.target.value)}>
                <option value="cosine">Cosine (most models)</option>
                <option value="dot">Dot product</option>
                <option value="l2">Euclidean (L2)</option>
              </select>
            </Field>
          </div>
        )}
        {!byo && chosen && (
          <div className="alert info small">Vectors will have {chosen.dimensions} dimensions and use cosine similarity.</div>
        )}
        <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={() => setAdvanced(!advanced)}>
          {advanced ? "Hide" : "Show"} index settings
        </button>
        {advanced && (
          <div className="grid cols-3">
            <TextInput label="Links per node (M)" type="number" placeholder="16" value={m} onChange={(e) => setM(e.target.value)} hint="More = better recall, more memory." />
            <TextInput label="Search breadth (ef)" type="number" placeholder="128" value={efSearch} onChange={(e) => setEfSearch(e.target.value)} hint="More = more accurate, slower." />
            <Field label="Compression" hint="Shrinks vectors 8–32× once enough are stored.">
              <label className="check" style={{ marginTop: 8 }}>
                <input type="checkbox" checked={compression} onChange={(e) => setCompression(e.target.checked)} /> Product quantization
              </label>
            </Field>
          </div>
        )}
        {err && <div className="alert bad">{err}</div>}
      </div>
    </Modal>
  );
}
