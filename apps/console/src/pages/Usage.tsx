import { useState } from "react";
import { api, bytes, compact, num, type Usage as UsageT } from "../api";
import { BarChart } from "../components/BarChart";
import { ErrorBox, Meter, PageLoading, useLoad, useTitle } from "../components/ui";
import { useProject } from "../project";

const METRICS: { key: string; label: string; help: string; fmt?: (n: number) => string }[] = [
  { key: "api_requests", label: "API requests", help: "Every call made with your API keys." },
  { key: "searches", label: "Cloud searches", help: "Searches answered by the server. Searches on devices are free and not counted." },
  { key: "records_written", label: "Records written", help: "Records added or updated." },
  { key: "embeddings", label: "Texts embedded", help: "Texts turned into vectors (imports, writes, cloud queries)." },
  { key: "sync_requests", label: "Device syncs", help: "Change checks from apps running the SDK." },
  { key: "snapshot_downloads", label: "Full downloads", help: "Devices downloading a whole collection (first launch or after a reset)." },
  { key: "bytes_served", label: "Data sent to devices", help: "Snapshot downloads.", fmt: bytes },
  { key: "records_deleted", label: "Records deleted", help: "Records removed." },
];

export function Usage() {
  const { project } = useProject();
  useTitle(`Usage · ${project.name}`);
  const [days, setDays] = useState(30);
  const [table, setTable] = useState(false);
  const u = useLoad((signal) => api<UsageT>("GET", `/api/projects/${project.id}/usage?days=${days}`, undefined, { signal }), [project.id, days]);
  const data = u.data;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Usage</h1>
          <p>Daily activity for this project (UTC). Numbers update about every 30 seconds.</p>
        </div>
      </div>
      <div className="row wrap" style={{ marginBottom: 20 }}>
        <div className="segmented" role="group" aria-label="Time range">
          {[7, 30, 90].map((d) => (
            <button key={d} aria-pressed={days === d} onClick={() => setDays(d)}>Last {d} days</button>
          ))}
        </div>
        <div className="grow" />
        <div className="segmented" role="group" aria-label="View">
          <button aria-pressed={!table} onClick={() => setTable(false)}>Charts</button>
          <button aria-pressed={table} onClick={() => setTable(true)}>Table</button>
        </div>
      </div>
      {u.error && <ErrorBox error={u.error} onRetry={u.reload} />}
      {!data ? (
        !u.error && <PageLoading />
      ) : (
        <div style={{ opacity: u.loading ? 0.55 : 1, transition: "opacity 0.15s" }}>
          <div className="grid cols-3" style={{ marginBottom: 20 }}>
            <div className="card card-pad stat">
              <div className="label">Storage</div>
              <div className="value">{bytes(data.storage_bytes)}</div>
              <Meter value={data.storage_bytes} max={project.limits.max_storage_bytes} />
              <div className="sub">of {bytes(project.limits.max_storage_bytes)} in the beta plan</div>
            </div>
            <div className="card card-pad stat">
              <div className="label">Records</div>
              <div className="value">{compact(data.records)}</div>
              <div className="sub">in {data.collections} collection{data.collections === 1 ? "" : "s"}</div>
            </div>
            <div className="card card-pad stat">
              <div className="label">Rate limit</div>
              <div className="value">{num(project.limits.api_requests_per_minute)}</div>
              <div className="sub">requests per minute per key</div>
            </div>
          </div>
          {table ? (
            <div className="card table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Day</th>
                    {METRICS.map((m) => <th key={m.key}>{m.label}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {[...data.days].reverse().map((d) => {
                    const i = data.days.indexOf(d);
                    return (
                      <tr key={d}>
                        <td className="mono nowrap">{d}</td>
                        {METRICS.map((m) => {
                          const v = data.series[m.key]?.[i] ?? 0;
                          return <td key={m.key}>{m.fmt ? m.fmt(v) : num(v)}</td>;
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="grid cols-2">
              {METRICS.map((m) => {
                const values = data.series[m.key] ?? data.days.map(() => 0);
                const total = data.totals[m.key] ?? 0;
                return (
                  <div key={m.key} className="card card-pad">
                    <div className="row between" style={{ alignItems: "flex-start" }}>
                      <div>
                        <h3>{m.label}</h3>
                        <p className="tiny muted">{m.help}</p>
                      </div>
                      <div style={{ textAlign: "right" }} className="nowrap">
                        <div style={{ fontWeight: 650, fontSize: 20 }}>{m.fmt ? m.fmt(total) : compact(total)}</div>
                        <div className="tiny muted">{days} days</div>
                      </div>
                    </div>
                    <div style={{ marginTop: 12 }}>
                      <BarChart days={data.days} values={values} label={m.label.toLowerCase()} format={m.fmt ?? num} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
}
