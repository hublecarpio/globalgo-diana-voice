import React from "react";
import {
  Activity,
  BarChart3,
  PhoneCall,
  Radio,
  RefreshCw,
  TrendingDown,
  Wallet
} from "lucide-react";

const apiBase = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

// Paleta por significado (DASHBOARD_DESIGN_SYSTEM §1). NO inventar colores.
const C = {
  verde: "#1F9D57", // recuperacion / exito
  cian: "#0E8C86", // llamadas / contacto
  ambar: "#B87709", // promesas / atencion
  rojo: "#CF3B2E", // caida / cuelgue temprano
  slate: "#3C5480", // neutro / total
  violet: "#7A50C4", // en curso / manual
  line: "#E7E2D7"
};

type Kpis = {
  dialed: number;
  answered: number;
  effectiveContact: number;
  noAnswer: number;
  failed: number;
  hangupEarly: number;
  hangupMid: number;
  hangupLate: number;
  promisesCount: number;
  promisesFulfilled: number;
  promisedAmount: number;
  recoveredAmount: number;
  totalDurationSeconds: number;
  averageDurationSeconds: number;
};

type Point = { bucketStart: string; value: number };
type Bucket = { key: string | null; dialed: number };
type CampaignRow = {
  campaignRunId: string | null;
  dialed: number;
  effectiveContact: number;
  promisesCount: number;
  promisedAmount: number;
  recoveredAmount: number;
};

type RangeKey = "hoy" | "7d" | "30d";

const ZERO_KPIS: Kpis = {
  dialed: 0, answered: 0, effectiveContact: 0, noAnswer: 0, failed: 0,
  hangupEarly: 0, hangupMid: 0, hangupLate: 0, promisesCount: 0, promisesFulfilled: 0,
  promisedAmount: 0, recoveredAmount: 0, totalDurationSeconds: 0, averageDurationSeconds: 0
};

const RANGE_LABEL: Record<RangeKey, string> = { hoy: "Hoy", "7d": "Últimos 7 días", "30d": "Últimos 30 días" };

function rangeFrom(range: RangeKey): Date {
  const now = new Date();
  if (range === "hoy") {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return start;
  }
  const days = range === "7d" ? 7 : 30;
  return new Date(now.getTime() - days * 86_400_000);
}

function money(value: number): string {
  return `S/ ${Number(value || 0).toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function pct(part: number, whole: number): string {
  if (!whole) return "0%";
  return `${Math.round((part / whole) * 1000) / 10}%`;
}

function hourLabel(iso: string): string {
  const date = new Date(iso);
  return `${String(date.getHours()).padStart(2, "0")}h`;
}

// JWT de la sesion (localStorage "diana-session"): Bearer en fetch y ?token= en
// EventSource (SSE no soporta headers).
function sessionToken(): string {
  try {
    const raw = localStorage.getItem("diana-session");
    return raw ? (JSON.parse(raw)?.token ?? "") : "";
  } catch {
    return "";
  }
}

async function fetchJson<T>(path: string, fallback: T): Promise<T> {
  try {
    const token = sessionToken();
    const response = await fetch(`${apiBase}${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : undefined);
    if (!response.ok) return fallback;
    return await response.json();
  } catch {
    return fallback;
  }
}

function scopeQuery(range: RangeKey, campaignRunId: string): string {
  const qs = new URLSearchParams();
  qs.set("from", rangeFrom(range).toISOString());
  if (campaignRunId.trim()) qs.set("campaignRunId", campaignRunId.trim());
  return qs.toString();
}

/** Grafico de linea data-driven (contacto efectivo por hora). Tema cian. */
function LineTrend({ points }: { points: Point[] }) {
  const width = 720, height = 240, left = 44, top = 16;
  const plotW = width - left - 16, plotH = height - top - 34;
  if (points.length === 0) return <p className="emptyState">Sin datos en el rango seleccionado.</p>;
  const max = Math.max(1, ...points.map((p) => p.value));
  const step = points.length > 1 ? plotW / (points.length - 1) : 0;
  const coord = (value: number, index: number): [number, number] => [
    left + step * index,
    top + plotH - (value / max) * plotH
  ];
  const path = points.map((p, i) => coord(p.value, i).join(",")).join(" ");
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  return (
    <div className="anChartBox">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Contacto efectivo por hora">
        {ticks.map((t) => {
          const y = top + plotH - t * plotH;
          return (
            <g key={t}>
              <line x1={left} x2={width - 16} y1={y} y2={y} className="gridLine" />
              <text x={8} y={y + 4} className="axisText">{Math.round(max * t)}</text>
            </g>
          );
        })}
        <polyline points={path} fill="none" stroke={C.cian} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
        {points.map((p, i) => {
          const [x, y] = coord(p.value, i);
          return <circle key={p.bucketStart} cx={x} cy={y} r="4" fill={C.cian} stroke="#fff" strokeWidth="2" />;
        })}
        {points.map((p, i) => {
          if (points.length > 12 && i % 2 !== 0) return null;
          const [x] = coord(p.value, i);
          return <text key={`l-${p.bucketStart}`} x={x} y={height - 10} className="axisText" textAnchor="middle">{hourLabel(p.bucketStart)}</text>;
        })}
      </svg>
    </div>
  );
}

/** Barra apilada de cuelgues por franja (DS §8): temprano/medio/tardio. */
function HangupStack({ kpis }: { kpis: Kpis }) {
  const segments = [
    { label: "Temprano", value: kpis.hangupEarly, color: C.rojo },
    { label: "Medio", value: kpis.hangupMid, color: C.ambar },
    { label: "Tardío", value: kpis.hangupLate, color: C.verde }
  ];
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  return (
    <div className="anStack">
      {total === 0
        ? <p className="emptyState">Sin cuelgues registrados en el rango.</p>
        : (
          <>
            <div className="anStackBar" role="img" aria-label="Distribución de cuelgues por franja">
              {segments.map((s) => s.value > 0 && (
                <span key={s.label} style={{ width: `${(s.value / total) * 100}%`, background: s.color }} title={`${s.label}: ${s.value}`} />
              ))}
            </div>
            <div className="anStackLegend">
              {segments.map((s) => (
                <div key={s.label}>
                  <i style={{ background: s.color }} />
                  <span>{s.label}</span>
                  <strong>{s.value}</strong>
                </div>
              ))}
            </div>
          </>
        )}
    </div>
  );
}

/** Donut data-driven con colores por significado. */
function DonutChart({ buckets, palette, labelFor }: { buckets: Bucket[]; palette: string[]; labelFor: (key: string | null) => string }) {
  const total = buckets.reduce((sum, b) => sum + b.dialed, 0);
  if (total === 0) return <p className="emptyState">Sin datos en el rango seleccionado.</p>;
  let offset = 25;
  return (
    <div className="donutWrap">
      <svg viewBox="0 0 120 120" className="donut">
        <circle cx="60" cy="60" r="42" fill="transparent" stroke="#F1EDE4" strokeWidth="18" />
        {buckets.map((bucket, index) => {
          const portion = (bucket.dialed / total) * 100;
          const node = (
            <circle
              key={bucket.key ?? `k-${index}`}
              cx="60" cy="60" r="42" fill="transparent"
              stroke={palette[index % palette.length]} strokeWidth="18"
              strokeDasharray={`${portion} ${100 - portion}`} strokeDashoffset={offset} pathLength="100"
            />
          );
          offset -= portion;
          return node;
        })}
        <text x="60" y="57" textAnchor="middle" className="donutNumber">{total}</text>
        <text x="60" y="72" textAnchor="middle" className="donutLabel">llamadas</text>
      </svg>
      <div className="stageList">
        {buckets.map((bucket, index) => (
          <div key={bucket.key ?? `k-${index}`}>
            <span style={{ background: palette[index % palette.length] }} />
            <p>{labelFor(bucket.key)}</p>
            <strong>{bucket.dialed}</strong>
          </div>
        ))}
      </div>
    </div>
  );
}

function KpiCard({ label, value, hint, theme, icon: Icon }: { label: string; value: string; hint: string; theme: string; icon: typeof Activity }) {
  return (
    <section className={`statCard t-${theme}`}>
      <div className="statCopy">
        <span className="statIcon"><Icon size={17} /></span>
        <p>{label}</p>
        <strong>{value}</strong>
        <small className="anHint">{hint}</small>
      </div>
    </section>
  );
}

export default function AnalyticsView() {
  const [range, setRange] = React.useState<RangeKey>("7d");
  const [campaignRunId, setCampaignRunId] = React.useState("");
  const [kpis, setKpis] = React.useState<Kpis>(ZERO_KPIS);
  const [contactSeries, setContactSeries] = React.useState<Point[]>([]);
  const [byProfile, setByProfile] = React.useState<Bucket[]>([]);
  const [byStage, setByStage] = React.useState<Bucket[]>([]);
  const [ranking, setRanking] = React.useState<CampaignRow[]>([]);
  const [live, setLive] = React.useState<"conectando" | "vivo" | "sin conexión">("conectando");
  const [updatedAt, setUpdatedAt] = React.useState<string>("");

  // Filtro efectivo aplicado (se congela al pulsar "Aplicar" via los estados).
  const query = scopeQuery(range, campaignRunId);

  // Carga inicial + refresco al cambiar filtros.
  React.useEffect(() => {
    let cancelled = false;
    async function load() {
      const [k, ts, prof, stage, byCamp] = await Promise.all([
        fetchJson<Kpis>(`/analytics/kpis?${query}`, ZERO_KPIS),
        fetchJson<{ points: Point[] }>(`/analytics/timeseries?metric=effectiveContact&${query}`, { points: [] }),
        fetchJson<{ buckets: Bucket[] }>(`/analytics/distribution?dimension=detectedProfile&${query}`, { buckets: [] }),
        fetchJson<{ buckets: Bucket[] }>(`/analytics/distribution?dimension=delinquencyStage&${query}`, { buckets: [] }),
        fetchJson<{ rows: CampaignRow[] }>(`/analytics/kpis-by-campaign?from=${encodeURIComponent(rangeFrom(range).toISOString())}`, { rows: [] })
      ]);
      if (cancelled) return;
      setKpis(k);
      setContactSeries(ts.points ?? []);
      setByProfile(prof.buckets ?? []);
      setByStage(stage.buckets ?? []);
      setRanking(byCamp.rows ?? []);
    }
    void load();
    return () => { cancelled = true; };
  }, [query, range]);

  // Conexion en vivo por EventSource (SSE) al snapshot de KPIs.
  React.useEffect(() => {
    setLive("conectando");
    const source = new EventSource(`${apiBase}/analytics/stream?${query}&token=${encodeURIComponent(sessionToken())}`);
    source.addEventListener("kpis", (event) => {
      try {
        const snapshot = JSON.parse((event as MessageEvent).data) as { generatedAt: string; kpis: Kpis };
        setKpis(snapshot.kpis);
        setUpdatedAt(snapshot.generatedAt);
        setLive("vivo");
      } catch {
        /* frame ignorado */
      }
    });
    source.onopen = () => setLive("vivo");
    source.onerror = () => setLive("sin conexión");
    return () => source.close();
  }, [query]);

  const contactRate = pct(kpis.effectiveContact, kpis.dialed);
  const fulfillRate = pct(kpis.promisesFulfilled, kpis.promisesCount);
  const stageColors = [C.cian, C.ambar, C.violet, C.rojo]; // tramo 1..4 (coherente con pill.stageN)
  const profileColors = [C.cian, C.ambar, C.verde, C.violet, C.slate, C.rojo];

  return (
    <section className="pageGrid analyticsPage">
      {/* Barra de filtros + estado en vivo */}
      <section className="panel fullPanel t-slate anFilters">
        <div className="anFilterRow">
          <div className="anRangeTabs">
            {(["hoy", "7d", "30d"] as RangeKey[]).map((key) => (
              <button key={key} type="button" className={range === key ? "active" : ""} onClick={() => setRange(key)}>
                {RANGE_LABEL[key]}
              </button>
            ))}
          </div>
          <label className="anCampaignField">Campaña (run id)
            <input value={campaignRunId} onChange={(event) => setCampaignRunId(event.target.value)} placeholder="Todas las campañas" />
          </label>
          <span className={`anLiveBadge ${live === "vivo" ? "live" : live === "sin conexión" ? "bad" : ""}`}>
            <Radio size={14} /> {live === "vivo" ? "En vivo" : live === "sin conexión" ? "Sin conexión en vivo" : "Conectando…"}
            {updatedAt && live === "vivo" && <em> · {new Date(updatedAt).toLocaleTimeString("es-PE")}</em>}
          </span>
        </div>
      </section>

      {/* KPI hero + contexto */}
      <section className="anHero fullPanel t-verde">
        <span className="statIcon"><Wallet size={22} /></span>
        <p>Monto recuperado del período</p>
        <strong>{money(kpis.recoveredAmount)}</strong>
        <small>{RANGE_LABEL[range]} · {kpis.promisesFulfilled} promesas cumplidas de {kpis.promisesCount}</small>
      </section>

      <section className="anKpis fullPanel">
        <KpiCard label="Tasa de contacto efectivo" value={contactRate} hint={`${kpis.effectiveContact} de ${kpis.dialed} marcadas`} theme="cian" icon={PhoneCall} />
        <KpiCard label="Promesas capturadas (monto)" value={money(kpis.promisedAmount)} hint={`${kpis.promisesCount} promesas`} theme="ambar" icon={Wallet} />
        <KpiCard label="Cumplimiento de promesas" value={fulfillRate} hint={`${kpis.promisesFulfilled} cumplidas`} theme="verde" icon={Activity} />
        <KpiCard label="Cuelgues tempranos" value={String(kpis.hangupEarly)} hint={`${kpis.failed} llamadas fallidas`} theme="rojo" icon={TrendingDown} />
      </section>

      {/* Charts */}
      <section className="anCharts fullPanel">
        <section className="panel t-cian">
          <div className="panelHeader"><div><h2>Contacto efectivo por hora</h2><p className="muted">Llamadas con contacto útil por bucket horario</p></div></div>
          <LineTrend points={contactSeries} />
        </section>
        <section className="panel t-rojo">
          <div className="panelHeader"><div><h2>Cuelgues por franja</h2><p className="muted">Temprano / medio / tardío</p></div></div>
          <HangupStack kpis={kpis} />
        </section>
        <section className="panel t-cian">
          <div className="panelHeader"><div><h2>Distribución por perfil</h2><p className="muted">Perfil detectado del cliente</p></div></div>
          <DonutChart buckets={byProfile} palette={profileColors} labelFor={(key) => (key ? key.replaceAll("_", " ") : "Sin perfil")} />
        </section>
        <section className="panel t-ambar">
          <div className="panelHeader"><div><h2>Distribución por tramo</h2><p className="muted">Tramo de mora</p></div></div>
          <DonutChart buckets={byStage} palette={stageColors} labelFor={(key) => (key ? `Tramo ${key}` : "Sin tramo")} />
        </section>
      </section>

      {/* Ranking por campaña */}
      <section className="panel fullPanel t-slate">
        <div className="panelHeader"><div><h2>Ranking por campaña</h2><p className="muted">Contacto efectivo, promesas y recuperado por campaña</p></div><span className="anCountBadge"><BarChart3 size={14} /> {ranking.length} campañas</span></div>
        {ranking.length === 0
          ? <p className="emptyState">Aún no hay rollups por campaña en el rango seleccionado.</p>
          : (
            <div className="tableScroll">
              <table>
                <thead><tr><th>Campaña</th><th>Marcadas</th><th>Contacto %</th><th>Promesas</th><th>Monto prometido</th><th>Recuperado</th></tr></thead>
                <tbody>
                  {ranking.map((row, index) => (
                    <tr key={row.campaignRunId ?? `r-${index}`}>
                      <td><strong>{row.campaignRunId ? row.campaignRunId.slice(0, 8) : "Sin campaña"}</strong></td>
                      <td>{row.dialed}</td>
                      <td><span className="pill stage1">{pct(row.effectiveContact, row.dialed)}</span></td>
                      <td>{row.promisesCount}</td>
                      <td>{money(row.promisedAmount)}</td>
                      <td><strong>{money(row.recoveredAmount)}</strong></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </section>
    </section>
  );
}
