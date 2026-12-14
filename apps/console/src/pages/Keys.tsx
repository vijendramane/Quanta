import { useState } from "react";
import { api, ago, date, type ApiKey, type Collection } from "../api";
import { IKey, IPlus, IShield } from "../components/icons";
import { Button, ConfirmDialog, CopyButton, Empty, ErrorBox, Field, Modal, PageLoading, TextInput, errorMessage, useLoad, useTitle, useToast } from "../components/ui";
import { canAdmin, useProject } from "../project";

export function Keys() {
  const { project } = useProject();
  useTitle(`API keys · ${project.name}`);
  const admin = canAdmin(project.role);
  const toast = useToast();
  const keys = useLoad((signal) => api<{ keys: ApiKey[] }>("GET", `/api/projects/${project.id}/keys`, undefined, { signal }), [project.id]);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<ApiKey | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>API keys</h1>
          <p>Keys let your backend and your apps reach this project. Keep secret keys on servers; publishable keys are safe to ship inside apps.</p>
        </div>
        {admin && <Button variant="primary" onClick={() => setCreating(true)}><IPlus width={16} height={16} /> Create key</Button>}
      </div>
      <div className="grid cols-2" style={{ marginBottom: 20 }}>
        <div className="card card-pad">
          <div className="row"><span className="badge warn">Secret</span><span className="mono tiny muted">qk_secret_…</span></div>
          <p className="small" style={{ marginTop: 8 }}>Full access: create collections, write and delete records. Use only on your server, in an environment variable. Never put it in an app or website.</p>
        </div>
        <div className="card card-pad">
          <div className="row"><span className="badge good">Publishable</span><span className="mono tiny muted">qk_public_…</span></div>
          <p className="small" style={{ marginTop: 8 }}>Read-only: sync and search. Safe inside mobile apps and web pages. You can limit it to some collections and website addresses.</p>
        </div>
      </div>
      <div className="card">
        {keys.error ? (
          <div className="card-body"><ErrorBox error={keys.error} onRetry={keys.reload} /></div>
        ) : !keys.data ? (
          <PageLoading />
        ) : keys.data.keys.length === 0 ? (
          <Empty icon={<IKey />} title="No keys yet" action={admin && <Button variant="primary" onClick={() => setCreating(true)}>Create your first key</Button>}>
            Most projects need two: a secret key for the backend and a publishable key for the app.
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Name</th><th>Key</th><th>Access</th><th>Last used</th><th>Created</th><th /></tr></thead>
              <tbody>
                {keys.data.keys.map((k) => (
                  <tr key={k.id} className={k.revoked_at ? "revoked" : ""}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{k.name}</div>
                      <span className={`badge ${k.kind === "secret" ? "warn" : "good"}`} style={{ marginTop: 4 }}>{k.kind}</span>
                    </td>
                    <td className="mono small nowrap">{k.display}</td>
                    <td className="small">
                      <div>{k.collections?.length ? k.collections.join(", ") : "All collections"}</div>
                      {k.allowed_origins?.length ? <div className="tiny muted">Sites: {k.allowed_origins.join(", ")}</div> : null}
                    </td>
                    <td className="small nowrap muted">{ago(k.last_used_at)}</td>
                    <td className="small nowrap muted">{date(k.created_at)}</td>
                    <td className="actions">
                      {k.revoked_at ? (
                        <span className="badge bad">revoked</span>
                      ) : admin ? (
                        <Button size="sm" variant="danger" onClick={() => setRevoking(k)}>Revoke</Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {creating && (
        <CreateKey
          onClose={() => setCreating(false)}
          onCreated={(k) => {
            setCreating(false);
            setCreated(k);
            keys.reload();
          }}
        />
      )}
      {created && <RevealKey k={created} onClose={() => setCreated(null)} />}
      {revoking && (
        <ConfirmDialog
          title={`Revoke “${revoking.name}”?`}
          body={<>Requests using <span className="inline-code">{revoking.display}</span> stop working immediately. Apps already shipped with this key will no longer sync (their saved data keeps working offline).</>}
          confirmWord={revoking.kind === "secret" ? undefined : "revoke"}
          actionLabel="Revoke key"
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            await api("DELETE", `/api/projects/${project.id}/keys/${revoking.id}`);
            toast("Key revoked");
            keys.reload();
          }}
        />
      )}
    </>
  );
}

function CreateKey({ onClose, onCreated }: { onClose: () => void; onCreated: (k: ApiKey) => void }) {
  const { project } = useProject();
  const cols = useLoad((signal) => api<{ collections: Collection[] }>("GET", `/api/projects/${project.id}/collections`, undefined, { signal }), [project.id]);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"secret" | "publishable">("publishable");
  const [limit, setLimit] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [origins, setOrigins] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    const body: Record<string, unknown> = { name: name.trim(), kind };
    if (limit) body.collections = chosen;
    const o = origins.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    if (kind === "publishable" && o.length) body.allowed_origins = o;
    try {
      onCreated(await api<ApiKey>("POST", `/api/projects/${project.id}/keys`, body));
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      wide
      title="Create API key"
      onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!name.trim() || (limit && chosen.length === 0)} onClick={submit}>Create key</Button></>}
    >
      <div className="stack">
        <TextInput label="Name" placeholder={kind === "secret" ? "Production backend" : "Android app"} value={name} onChange={(e) => setName(e.target.value)} hint="Only for you, to recognise the key later." />
        <Field label="Type">
          <div className="grid cols-2">
            {(["publishable", "secret"] as const).map((k) => (
              <label key={k} className="check card card-pad" style={{ padding: 12, boxShadow: "none", borderColor: kind === k ? "var(--accent)" : undefined }}>
                <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} />
                <span>
                  <b>{k === "secret" ? "Secret" : "Publishable"}</b>
                  <span className="tiny muted" style={{ display: "block" }}>
                    {k === "secret" ? "For your server. Read and write." : "For apps and websites. Read-only."}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </Field>
        <label className="check">
          <input type="checkbox" checked={limit} onChange={(e) => setLimit(e.target.checked)} />
          <span>Only allow some collections</span>
        </label>
        {limit && (
          <div className="card card-pad" style={{ boxShadow: "none" }}>
            {!cols.data ? (
              <span className="muted small">Loading…</span>
            ) : cols.data.collections.length === 0 ? (
              <span className="muted small">There are no collections yet.</span>
            ) : (
              <div className="grid cols-3">
                {cols.data.collections.map((c) => (
                  <label key={c.name} className="check small">
                    <input type="checkbox" checked={chosen.includes(c.name)} onChange={(e) => setChosen(e.target.checked ? [...chosen, c.name] : chosen.filter((x) => x !== c.name))} />
                    <span className="mono">{c.name}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
        )}
        {kind === "publishable" && (
          <TextInput
            label="Allowed websites (optional)"
            placeholder="https://shop.example.com, https://www.example.com"
            value={origins}
            onChange={(e) => setOrigins(e.target.value)}
            hint="Browsers on other sites are refused. Leave empty for mobile apps or to allow any site."
          />
        )}
        {err && <div className="alert bad">{err}</div>}
      </div>
    </Modal>
  );
}

function RevealKey({ k, onClose }: { k: ApiKey; onClose: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <Modal
      title="Copy your new key"
      description="For your security, this is the only time the full key is shown."
      onClose={() => saved && onClose()}
      footer={<Button variant="primary" disabled={!saved} onClick={onClose}>Done</Button>}
    >
      <div className="stack">
        <div className="secret-box">
          <span className="grow" data-testid="new-key">{k.key}</span>
          <CopyButton text={k.key ?? ""} />
        </div>
        {k.kind === "secret" ? (
          <div className="alert warn small"><IShield width={18} height={18} /> Store it as an environment variable on your server, e.g. <span className="inline-code">QUANTA_SECRET_KEY</span>. Anyone with it can change your data.</div>
        ) : (
          <div className="alert info small">This key is read-only and safe to include in your app's code.</div>
        )}
        <label className="check small">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          I've copied the key somewhere safe
        </label>
      </div>
    </Modal>
  );
}
