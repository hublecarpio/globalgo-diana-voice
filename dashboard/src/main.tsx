import React from "react";
import ReactDOM from "react-dom/client";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bell,
  CheckCircle2,
  ChevronDown,
  Clock,
  FileText,
  Headphones,
  Home,
  MessageSquare,
  Mic,
  Phone,
  Plus,
  PlayCircle,
  Search,
  Save,
  Settings,
  ShieldCheck,
  Users,
  CalendarDays,
  Database,
  Download,
  Megaphone,
  Bug,
  Wallet,
  UserCheck,
  Radio,
  RefreshCw,
  X
} from "lucide-react";
import "./styles.css";
import logo from "./globalgo-logo.png";
import { staticDemoEnabled, staticGet, staticPatch, staticPost } from "./demoStore";
import CallCenterView from "./CallCenterView";
import AnalyticsView from "./AnalyticsView";

const apiBase = import.meta.env.VITE_API_URL ?? "http://localhost:3000";
const useStaticDemo = staticDemoEnabled();

type View = "dashboard" | "analytics" | "demo" | "voice" | "voicecfg" | "customers" | "campaigns" | "dialer" | "callcenter" | "calls" | "promises" | "escalations" | "scripts" | "quality" | "debug" | "settings" | "operators" | "agentme" | "users";
type Row = Record<string, any>;
type GroupCount<T extends string> = { _count: number } & Record<T, string | number | null>;
type Summary = {
  operations?: {
    totalCalls?: number;
    answeredCalls?: number;
    effectiveContact?: number;
    averageDurationSeconds?: number;
    byResult?: Array<GroupCount<"callResult">>;
    byIntent?: Array<GroupCount<"detectedIntent">>;
    byProfile?: Array<GroupCount<"detectedProfile">>;
    byStage?: Array<GroupCount<"delinquencyStage">>;
  };
  collections?: {
    promises?: Array<GroupCount<"status">>;
    livePayments?: number;
    recoveredAmount?: number | string;
    promisesRegistered?: number;
    promisedAmount?: number | string;
    promisesFulfilled?: number;
    promisesBroken?: number;
    proofRequested?: number;
    paymentClaims?: number;
  };
  quality?: {
    escalations?: number;
    doNotCall?: number;
    askedRobot?: number;
    hostiles?: number;
    earlyHangups?: number;
    midHangups?: number;
    lateHangups?: number;
    auditedCalls?: number;
    qualityScore?: number;
  };
  technical?: { whatsappMessages?: number; errors?: number; outboxRetries?: number; failedJobs?: number; deadLetterQueue?: number };
};
type DemoScenario = { id: string; label: string; intent: string; result: string };
type Session = { token: string; user: { id: string; name: string; email: string; role: string } };
type ExternalPortfolioResponse = {
  items: Row[];
  pagination: { page: number; pageSize: number; totalItems: number; totalPages: number };
  summary: {
    sourceRecords: number;
    filteredRecords: number;
    totalDebt: number;
    averageDebt: number;
    averageOverdueInstallments: number;
    withAlternativePhones: number;
    byStage: Array<{ stage: number; count: number }>;
  };
  source: {
    provider: string;
    generatedAt: string | null;
    fetchedAt: string;
    cached: boolean;
    filters: { min: number; max: number };
  };
};
type CustomerForm = {
  externalId: string;
  dni: string;
  fullName: string;
  birthDate: string;
  phonePrimary: string;
  phoneWhatsapp: string;
  vehicleModel: string;
  currentOverdueInstallments: string;
  weeklyInstallmentAmount: string;
  totalOverdueAmount: string;
  delinquencyStage: string;
  lastPaymentDate: string;
  brokenPromisesCount: string;
  contactStatus: string;
  collectionStatus: string;
  nextAction: string;
  doNotCall: boolean;
  askedIfRobot: boolean;
};

const emptyCustomerForm: CustomerForm = {
  externalId: "",
  dni: "",
  fullName: "",
  birthDate: "",
  phonePrimary: "",
  phoneWhatsapp: "",
  vehicleModel: "",
  currentOverdueInstallments: "1",
  weeklyInstallmentAmount: "",
  totalOverdueAmount: "",
  delinquencyStage: "1",
  lastPaymentDate: "",
  brokenPromisesCount: "0",
  contactStatus: "NUEVO",
  collectionStatus: "EN_MORA",
  nextAction: "LLAMAR",
  doNotCall: false,
  askedIfRobot: false
};

// `roles` opcional: si esta, el item solo se muestra a esos roles. Sin `roles` =
// visible para todos (comportamiento previo). `hideFor` lo oculta a esos roles.
const navItems: Array<{ view: View; label: string; icon: typeof Home; roles?: string[]; hideFor?: string[] }> = [
  { view: "agentme", label: "Mi central", icon: Headphones, roles: ["OPERADOR"] },
  { view: "dashboard", label: "Dashboard", icon: Home },
  { view: "analytics", label: "Analítica", icon: BarChart3, hideFor: ["OPERADOR"] },
  { view: "customers", label: "Clientes", icon: Users, hideFor: ["OPERADOR"] },
  { view: "campaigns", label: "Campañas", icon: Megaphone, hideFor: ["OPERADOR"] },
  { view: "dialer", label: "Cobranza automática", icon: Phone, hideFor: ["OPERADOR"] },
  { view: "callcenter", label: "Call Center", icon: Radio, hideFor: ["OPERADOR"] },
  { view: "calls", label: "Historial", icon: Phone, hideFor: ["OPERADOR"] },
  { view: "promises", label: "Promesas", icon: Wallet, hideFor: ["OPERADOR"] },
  { view: "escalations", label: "Derivaciones", icon: Headphones, hideFor: ["OPERADOR"] },
  { view: "scripts", label: "Guiones", icon: FileText, hideFor: ["OPERADOR"] },
  { view: "operators", label: "Operadores", icon: UserCheck, roles: ["ADMIN"] },
  { view: "users", label: "Usuarios", icon: ShieldCheck, roles: ["ADMIN"] },
  { view: "voicecfg", label: "Voz", icon: Mic, roles: ["ADMIN", "SUPERVISOR"] },
  { view: "settings", label: "Configuración", icon: Settings, hideFor: ["OPERADOR"] }
];

function visibleNavItems(role: string | undefined) {
  return navItems.filter((item) => {
    if (item.roles && (!role || !item.roles.includes(role))) return false;
    if (item.hideFor && role && item.hideFor.includes(role)) return false;
    return true;
  });
}

// Rutas reales por seccion: cada vista tiene su URL (/callcenter, /clientes, ...).
// El nginx sirve index.html para rutas desconocidas (SPA fallback).
const viewPaths: Record<View, string> = {
  dashboard: "/",
  analytics: "/analitica",
  demo: "/demo",
  voice: "/voz-demo",
  voicecfg: "/voz",
  customers: "/clientes",
  campaigns: "/campanas",
  dialer: "/cobranza",
  callcenter: "/callcenter",
  calls: "/historial",
  promises: "/promesas",
  escalations: "/derivaciones",
  scripts: "/guiones",
  quality: "/calidad",
  debug: "/debug",
  settings: "/configuracion",
  operators: "/operadores",
  agentme: "/mi-central",
  users: "/usuarios"
};
const pathToView = (path: string): View | null => {
  const entry = (Object.entries(viewPaths) as Array<[View, string]>).find(([, p]) => p === path);
  return entry ? entry[0] : null;
};

const months = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct"];
const lineSeries = [
  { name: "Contacto efectivo", color: "#0E8C86", values: [42, 58, 64, 61, 69, 63, 76, 72, 81, 84] },
  { name: "Identidad validada", color: "#3C5480", values: [35, 52, 56, 64, 71, 68, 70, 77, 79, 82] },
  { name: "Promesa/Pago", color: "#1F9D57", values: [21, 39, 47, 43, 55, 48, 61, 65, 72, 75] }
];

function statusLabel(value?: string | number | null) {
  if (!value) return "Sin dato";
  return String(value).replaceAll("_", " ");
}

function money(value?: string | number | null) {
  if (value === undefined || value === null) return "S/ 0.00";
  return `S/ ${Number(value).toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function buildCallScript(customer?: Row) {
  if (!customer) return "";
  const firstName = String(customer.fullName ?? "cliente").split(" ")[0];
  const installments = Number(customer.currentOverdueInstallments ?? 0);
  const total = money(customer.totalOverdueAmount);
  const stage = Number(customer.delinquencyStage ?? 1);
  const urgency = stage >= 3
    ? "Quiero ayudarte a evitar que el caso pase a revision manual."
    : "La idea es resolverlo rapido y dejar una alternativa registrada.";
  return [
    `Hola, buenas. Hablo con ${firstName}? Soy DIANA, asistente de Global Go.`,
    `Te llamo por la gestion de tu cuenta. Tengo registrado ${installments} cuota${installments === 1 ? "" : "s"} pendiente${installments === 1 ? "" : "s"} por un total de ${total}.`,
    urgency,
    "Puedes pagar ahora, prometer una fecha cercana, o contarme si ya pagaste."
  ].join(" ");
}

function dateLabel(value?: string | null) {
  if (!value) return "-";
  return new Date(value).toLocaleDateString("es-PE");
}

function dateTimeLabel(value?: string | null) {
  if (!value) return "Ahora";
  return new Date(value).toLocaleString("es-PE", { dateStyle: "short", timeStyle: "short" });
}

// Bearer del JWT guardado en el login (localStorage "diana-session"). Las rutas
// protegidas (settings de voz, operadores) lo exigen; las publicas lo ignoran.
function authHeaders(): Record<string, string> {
  try {
    const raw = localStorage.getItem("diana-session");
    if (!raw) return {};
    const token = JSON.parse(raw)?.token;
    return token ? { authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

async function getJson<T>(path: string, fallback: T): Promise<T> {
  if (useStaticDemo) return (await staticGet(path)) as T ?? fallback;
  try {
    const response = await fetch(`${apiBase}${path}`, { headers: authHeaders() });
    if (!response.ok) return fallback;
    return await response.json();
  } catch {
    return fallback;
  }
}

async function postJson<T>(path: string, payload: unknown, fallback: T): Promise<T> {
  if (useStaticDemo) return (await staticPost(path, payload)) as T ?? fallback;
  try {
    const response = await fetch(`${apiBase}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({}));
      return { error: true, status: response.status, message: errorBody.message ?? response.statusText } as T;
    }
    return await response.json();
  } catch {
    return fallback;
  }
}

async function patchJson<T>(path: string, payload: unknown, fallback: T): Promise<T> {
  if (useStaticDemo) return (await staticPatch(path, payload)) as T ?? fallback;
  try {
    const response = await fetch(`${apiBase}${path}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(payload ?? {})
    });
    if (!response.ok) return fallback;
    return await response.json();
  } catch {
    return fallback;
  }
}

async function putJson<T>(path: string, payload: unknown, fallback: T): Promise<T> {
  if (useStaticDemo) return (await staticPatch(path, payload)) as T ?? fallback;
  try {
    const response = await fetch(`${apiBase}${path}`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(payload ?? {})
    });
    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({}));
      return { error: true, status: response.status, message: errorBody.message ?? response.statusText } as T;
    }
    return await response.json();
  } catch {
    return fallback;
  }
}

function StatCard({ label, value, delta, trend, icon: Icon, bars = [], danger, theme }: { label: string; value: string | number; delta: string; trend: "up" | "down"; icon: typeof Activity; bars?: number[]; danger?: boolean; theme?: string }) {
  return (
    <section className={`statCard${theme ? ` t-${theme}` : ""}`}>
      <div className="statCopy">
        <span className="statIcon"><Icon size={17} /></span>
        <p>{label}</p>
        <strong>{value}</strong>
        <small className={trend === "up" ? "positive" : "negative"}>{delta}</small>
      </div>
      {bars.length > 0 && <div className="miniBars">{bars.map((bar, index) => <span key={index} className={danger ? "dangerBar" : ""} style={{ height: `${bar}%` }} />)}</div>}
    </section>
  );
}

function DataTable({ columns, rows, onRowClick }: { columns: Array<{ key: string; label: React.ReactNode; render?: (row: Row) => React.ReactNode }>; rows: Row[]; onRowClick?: (row: Row) => void }) {
  return (
    <div className="tableScroll">
      <table>
        <thead><tr>{columns.map((column) => <th key={column.key}>{column.label}</th>)}</tr></thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={row.id ?? index} onClick={() => onRowClick?.(row)} className={onRowClick ? "clickRow" : ""}>
              {columns.map((column) => <td key={column.key}>{column.render ? column.render(row) : statusLabel(row[column.key])}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LineChart() {
  const width = 860, height = 280, left = 48, top = 18;
  const plotWidth = width - left - 18, plotHeight = height - top - 42;
  const point = (value: number, index: number) => `${left + (plotWidth / (months.length - 1)) * index},${top + plotHeight - (value / 100) * plotHeight}`;
  return (
    <div className="chartPanel">
      <div className="panelHeader">
        <div>
          <h2>Calidad de cobranza por mes</h2>
          <div className="legend">{lineSeries.map((item) => <span key={item.name}><i style={{ background: item.color }} />{item.name}</span>)}</div>
        </div>
        <button className="ghostButton" type="button">Ultimos 10 meses <ChevronDown size={15} /></button>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} role="img">
        {[0, 20, 40, 60, 80, 100].map((tick) => {
          const y = top + plotHeight - (tick / 100) * plotHeight;
          return <g key={tick}><line x1={left} x2={width - 18} y1={y} y2={y} className="gridLine" /><text x={8} y={y + 4} className="axisText">{tick}%</text></g>;
        })}
        {lineSeries.map((series) => (
          <g key={series.name}>
            <polyline points={series.values.map(point).join(" ")} fill="none" stroke={series.color} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
            {series.values.map((value, index) => {
              const [x, y] = point(value, index).split(",").map(Number);
              return <circle key={`${series.name}-${index}`} cx={x} cy={y} r="5" fill={series.color} stroke="#fff" strokeWidth="2" />;
            })}
          </g>
        ))}
        {months.map((month, index) => <text key={month} x={left + (plotWidth / (months.length - 1)) * index} y={height - 12} className="axisText" textAnchor="middle">{month}</text>)}
      </svg>
    </div>
  );
}

function Donut({ stages }: { stages: Array<GroupCount<"delinquencyStage">> }) {
  const colors = ["#1F9D57", "#B87709", "#0E8C86", "#CF3B2E"];
  const total = stages.reduce((sum, row) => sum + row._count, 0) || 1;
  let offset = 25;
  return (
    <section className="panel donutPanel">
      <div className="panelHeader"><h2>Cartera por tramo</h2></div>
      <div className="donutWrap">
        <svg viewBox="0 0 120 120" className="donut">
          <circle cx="60" cy="60" r="42" fill="transparent" stroke="#F1EDE4" strokeWidth="18" />
          {stages.map((stage, index) => {
            const portion = (stage._count / total) * 100;
            const node = <circle key={String(stage.delinquencyStage)} cx="60" cy="60" r="42" fill="transparent" stroke={colors[index % colors.length]} strokeWidth="18" strokeDasharray={`${portion} ${100 - portion}`} strokeDashoffset={offset} pathLength="100" />;
            offset -= portion;
            return node;
          })}
          <text x="60" y="57" textAnchor="middle" className="donutNumber">{total}</text>
          <text x="60" y="72" textAnchor="middle" className="donutLabel">clientes</text>
        </svg>
        <div className="stageList">{stages.map((stage, index) => <div key={String(stage.delinquencyStage)}><span style={{ background: colors[index % colors.length] }} /><p>Tramo {stage.delinquencyStage}</p><strong>{stage._count}</strong></div>)}</div>
      </div>
    </section>
  );
}

function DashboardView({ summary, customers, calls, campaigns, promises, dialerQueue, navigate }: { summary: Summary; customers: Row[]; calls: Row[]; campaigns: Row[]; promises: Row[]; dialerQueue: any; navigate: (view: View) => void }) {
  const stages = summary.operations?.byStage ?? [];
  const activeCampaigns = campaigns.filter((campaign) => campaign.status === "ACTIVA");
  const pendingPromises = promises.filter((promise) => promise.status === "PENDIENTE");
  const queuePending = (dialerQueue?.statusCounts ?? []).filter((item: Row) => ["PENDIENTE", "REINTENTAR"].includes(item.status)).reduce((sum: number, item: Row) => sum + Number(item._count ?? 0), 0);
  return (
    <>
      <section className="statsGrid">
        <StatCard label="Clientes registrados" value={customers.length} delta={`${customers.filter((customer) => !customer.doNotCall && !customer.askedIfRobot).length} habilitados`} trend="up" icon={Users} theme="slate" />
        <StatCard label="Campañas activas" value={activeCampaigns.length} delta={`${campaigns.length} grupos creados`} trend="up" icon={Megaphone} theme="ambar" />
        <StatCard label="Cola pendiente" value={queuePending} delta={`${summary.operations?.totalCalls ?? 0} llamadas registradas`} trend="up" icon={Phone} theme="cian" />
        <StatCard label="Promesas pendientes" value={pendingPromises.length} delta={money(pendingPromises.reduce((sum, item) => sum + Number(item.amount ?? 0), 0))} trend="up" icon={Wallet} theme="verde" />
      </section>
      <section className="wideGrid">
        <section className="panel tablePanel">
          <div className="panelHeader"><div><h2>Clientes prioritarios</h2><p className="muted">Ordenados por tramo y deuda</p></div><button className="ghostButton" type="button" onClick={() => navigate("customers")}>Ver clientes</button></div>
          <DataTable rows={customers.slice(0, 8)} columns={[
            { key: "fullName", label: "Cliente", render: (r) => <><strong>{r.fullName}</strong><span>{r.vehicleModel}</span></> },
            { key: "delinquencyStage", label: "Tramo", render: (r) => `Tramo ${r.delinquencyStage}` },
            { key: "currentOverdueInstallments", label: "Mora", render: (r) => `${r.currentOverdueInstallments} cuotas` },
            { key: "totalOverdueAmount", label: "Monto", render: (r) => money(r.totalOverdueAmount) },
            { key: "collectionStatus", label: "Estado", render: (r) => <span className={`pill stage${r.delinquencyStage}`}>{statusLabel(r.collectionStatus)}</span> },
            { key: "nextAction", label: "Siguiente accion" }
          ]} />
        </section>
        <section className="panel">
          <div className="panelHeader"><div><h2>Campañas activas</h2><p className="muted">Grupos disponibles para la cola</p></div><button className="ghostButton" type="button" onClick={() => navigate("campaigns")}>Administrar</button></div>
          {activeCampaigns.length === 0 ? <p className="emptyState">No hay campañas activas.</p> : <div className="dashboardCampaigns">{activeCampaigns.slice(0, 6).map((campaign) => <button key={campaign.id} onClick={() => navigate("dialer")} type="button"><span><strong>{campaign.name}</strong><small>{campaign.allowedStartTime} - {campaign.allowedEndTime}</small></span><b>{campaign._count?.customers ?? 0}</b></button>)}</div>}
        </section>
      </section>
      <section className="bottomGrid">
        <Donut stages={stages} />
        <section className="panel timelinePanel"><div className="panelHeader"><h2>Ultimas llamadas</h2><button className="ghostButton" type="button" onClick={() => navigate("calls")}>Ver historial</button></div><div className="timeline">{calls.slice(0, 5).map((call) => <article key={call.id}><span className="timelineDot" /><div><strong>{call.customer?.fullName ?? "Cliente"}</strong><p>{call.summary ?? statusLabel(call.callResult)}</p><small>{dateTimeLabel(call.createdAt)} | {call.durationSeconds ?? 0}s</small></div></article>)}</div></section>
        <section className="panel healthPanel"><div className="panelHeader"><h2>Promesas proximas</h2><button className="ghostButton" type="button" onClick={() => navigate("promises")}>Ver acuerdos</button></div><div className="healthRows">{pendingPromises.slice(0, 5).map((promise) => <div key={promise.id}><CalendarDays size={16} /> {promise.customer?.fullName ?? "Cliente"}<strong>{money(promise.amount)} | {dateLabel(promise.promisedDate)}</strong></div>)}</div></section>
      </section>
    </>
  );
}

function DemoView({ customers, campaigns, scenarios, selectedCustomerId, setSelectedCustomerId, selectedScenario, setSelectedScenario, runDemo, demoResult, running }: { customers: Row[]; campaigns: Row[]; scenarios: DemoScenario[]; selectedCustomerId: string; setSelectedCustomerId: (value: string) => void; selectedScenario: string; setSelectedScenario: (value: string) => void; runDemo: () => void; demoResult: any; running: boolean }) {
  const selectedCustomer = customers.find((customer) => customer.id === selectedCustomerId);
  return (
    <section className="pageGrid">
      <section className="panel fullPanel">
        <div className="panelHeader">
          <div><h2>Simulador de llamada DIANA</h2><p className="muted">Ejecuta escenarios mock de Retell para probar llamadas, promesas, WhatsApp, derivaciones, logs y trace.</p></div>
          <button className="primaryButton" onClick={runDemo} disabled={!selectedCustomerId || running} type="button"><PlayCircle size={17} /> {running ? "Ejecutando" : "Ejecutar escenario"}</button>
        </div>
        <div className="formGrid">
          <label>Cliente<select value={selectedCustomerId} onChange={(event) => setSelectedCustomerId(event.target.value)}><option value="">Selecciona cliente</option>{customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.fullName} | Tramo {customer.delinquencyStage} | {customer.collectionStatus}</option>)}</select></label>
          <label>Escenario<select value={selectedScenario} onChange={(event) => setSelectedScenario(event.target.value)}>{scenarios.map((scenario) => <option key={scenario.id} value={scenario.id}>{scenario.label}</option>)}</select></label>
          <label>Campaña demo<input value={campaigns[0]?.name ?? "Sin campaña"} readOnly /></label>
        </div>
        {selectedCustomer && <div className="scenarioGrid">
          <div><strong>Cuotas vencidas</strong><span>{selectedCustomer.currentOverdueInstallments}</span></div>
          <div><strong>Monto semanal</strong><span>{money(selectedCustomer.weeklyInstallmentAmount)}</span></div>
          <div><strong>Total vencido</strong><span>{money(selectedCustomer.totalOverdueAmount)}</span></div>
          <div><strong>Flags</strong><span>{selectedCustomer.doNotCall ? "No llamar" : selectedCustomer.askedIfRobot ? "Humano obligatorio" : "Bot permitido"}</span></div>
        </div>}
      </section>
      <section className="panel fullPanel">
        <div className="panelHeader"><h2>Resultado de prueba</h2><span className="muted">usa el trace en Debug</span></div>
        {demoResult ? <pre>{JSON.stringify(demoResult, null, 2)}</pre> : <p className="emptyState">Ejecuta un escenario para crear llamada, eventos, acciones post llamada y trazabilidad.</p>}
      </section>
    </section>
  );
}

function VoiceView({ customers, voiceConfig, voiceSessions, roles, openAiStatus, selectedCustomerId, setSelectedCustomerId, voiceText, setVoiceText, runVoiceDemo, runRealCall, checkOpenAi, voiceResult, running, select }: { customers: Row[]; voiceConfig: Row; voiceSessions: Row[]; roles: any; openAiStatus: any; selectedCustomerId: string; setSelectedCustomerId: (value: string) => void; voiceText: string; setVoiceText: (value: string) => void; runVoiceDemo: () => void; runRealCall: () => void; checkOpenAi: () => void; voiceResult: any; running: boolean; select: (row: Row) => void }) {
  const account = voiceConfig?.telephonyAccounts?.[0];
  const audioSocket = voiceConfig?.audioSocket ?? {};
  const providers = voiceConfig?.providers ?? [];
  const pipeline = voiceConfig?.voicePipeline ?? {};
  const stt = pipeline?.stt ?? {};
  const llm = pipeline?.llm ?? {};
  const tts = pipeline?.tts ?? {};
  const seededRoles = roles?.seeded ?? roles?.matrix ?? [];
  const selectedCustomer = customers.find((customer) => customer.id === selectedCustomerId);
  const callScript = buildCallScript(selectedCustomer);
  return (
    <section className="pageGrid">
      <section className="voiceHero">
        <div>
          <span className="eyebrow">Asterisk + AudioSocket</span>
          <h2>DIANA lista para pruebas de voz</h2>
          <p>Cuenta SIP, gateway, proveedores IA, roles y sesiones quedan trazados para probar el bot de cobranza de punta a punta.</p>
        </div>
        <div className="voiceStatus">
          <strong>{audioSocket.started ? "Gateway activo" : "Gateway configurado"}</strong>
          <span>{audioSocket.host ?? "0.0.0.0"}:{audioSocket.port ?? 9092}</span>
          <small>{pipeline?.pipelineMode === "modular" ? "STT + LLM + TTS modular" : voiceConfig?.voiceMode === "openai" ? "OpenAI realtime" : "Modo mock seguro"}</small>
        </div>
      </section>
      <section className="voiceGrid">
        <section className="panel">
          <div className="panelHeader"><h2>Cuenta telefonica</h2><span className="muted">{account?.provider ?? "ASTERISK"}</span></div>
          <div className="settingsGrid compact">
            <div><strong>Alias</strong><span>{account?.alias ?? "GINA2"}</span></div>
            <div><strong>Numero</strong><span>{account?.accountNumber ?? "51904341408"}</span></div>
            <div><strong>URI</strong><span>{account?.sipUri ?? "ia.conecta-bit.com"}</span></div>
            <div><strong>SIP</strong><span>{account?.allowSip ? "Permitido" : "Bloqueado"}</span></div>
            <div><strong>Interconexion</strong><span>{account?.allowInterconnection ? "Activa" : "Inactiva"}</span></div>
            <div><strong>Secreto</strong><span>{account?.passwordSecret ?? "ASTERISK_SIP_PASSWORD"}</span></div>
          </div>
        </section>
        <section className="panel">
          <div className="panelHeader"><h2>Pipeline IA</h2><button className="ghostButton" onClick={checkOpenAi} type="button"><Activity size={15} /> Probar OpenAI</button></div>
          {openAiStatus && <div className={`providerStatus ${openAiStatus.ok ? "ok" : "bad"}`}><strong>{openAiStatus.ok ? "OpenAI operativo" : "OpenAI requiere atencion"}</strong><span>{openAiStatus.message}</span></div>}
          <div className="settingsGrid compact providerCards">
            <div><strong>Oido STT</strong><span>{stt.provider ?? "openai"} | {stt.model ?? "modelo base"}</span><small>{stt.configured ? "Configurado" : "Falta credencial"}</small></div>
            <div><strong>Cerebro LLM</strong><span>{llm.provider ?? voiceConfig?.voiceMode ?? "mock"} | {llm.model ?? "modelo base"}</span><small>{llm.adaptiveRouting ? `Adaptativo: ${llm.reasoningModel} (${llm.reasoningEffort})` : llm.configured ? "Configurado" : "Fallback/mock"}</small></div>
            <div><strong>Voz TTS</strong><span>{tts.provider ?? "edge"} | {tts.model ?? "voz base"}</span><small>{tts.configured ? `Voz ${tts.voice ?? "lista"}` : "Falta voz/key"}</small></div>
          </div>
          <DataTable rows={providers} columns={[
            { key: "service", label: "Servicio" },
            { key: "provider", label: "Proveedor" },
            { key: "mode", label: "Modo", render: (r) => <span className="pill stage1">{r.mode}</span> },
            { key: "settings", label: "Modelo", render: (r) => r.settings?.model ?? (r.settings?.configured ? "configurado" : "mock") }
          ]} />
        </section>
      </section>
      <section className="panel fullPanel">
        <div className="panelHeader">
          <div><h2>Prueba de conversacion de voz</h2><p className="muted">Simula una frase del cliente y valida STT/LLM/tools/TTS a nivel orquestador.</p></div>
          <div className="rowActions">
            <button className="ghostButton" onClick={runRealCall} disabled={!selectedCustomerId || running} type="button"><Phone size={17} /> Llamar por Asterisk</button>
            <button className="primaryButton" onClick={runVoiceDemo} disabled={!selectedCustomerId || running} type="button"><Radio size={17} /> {running ? "Procesando" : "Probar turno"}</button>
          </div>
        </div>
        <div className="formGrid voiceForm">
          <label>Cliente<select value={selectedCustomerId} onChange={(event) => setSelectedCustomerId(event.target.value)}><option value="">Selecciona cliente</option>{customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.fullName} | Tramo {customer.delinquencyStage}</option>)}</select></label>
          <label className="span2">Frase del cliente<textarea value={voiceText} onChange={(event) => setVoiceText(event.target.value)} /></label>
        </div>
        {selectedCustomer && <section className="scriptPreview">
          <div>
            <strong>Dialogo inicial armado</strong>
            <span>{selectedCustomer.fullName} | {selectedCustomer.phonePrimary} | {selectedCustomer.vehicleModel ?? "sin vehiculo"}</span>
          </div>
          <p>{callScript}</p>
        </section>}
        {voiceResult ? <pre>{JSON.stringify(voiceResult, null, 2)}</pre> : <p className="emptyState">Prueba ejemplos como: "Puedo pagar manana", "ya pague por Yape", "quiero hablar con un asesor" o "no me vuelvan a llamar".</p>}
      </section>
      <section className="voiceGrid">
        <section className="panel">
          <div className="panelHeader"><h2>Sesiones recientes</h2><span className="muted">AudioSocket / dashboard</span></div>
          <DataTable rows={voiceSessions} onRowClick={select} columns={[
            { key: "channelId", label: "Canal" },
            { key: "customer", label: "Cliente", render: (r) => r.customer?.fullName ?? "Sin cliente" },
            { key: "status", label: "Estado", render: (r) => <span className="pill stage1">{r.status}</span> },
            { key: "turns", label: "Turnos", render: (r) => r.turns?.length ?? 0 }
          ]} />
        </section>
        <section className="panel">
          <div className="panelHeader"><h2>Roles y permisos</h2><span className="muted">BD</span></div>
          <DataTable rows={seededRoles.slice(0, 18)} columns={[
            { key: "role", label: "Rol" },
            { key: "permission", label: "Permiso" },
            { key: "description", label: "Descripcion" }
          ]} />
        </section>
      </section>
    </section>
  );
}

function ExternalCustomersView({ customers, select, prepareCustomer }: { customers: Row[]; select: (row: Row) => void; prepareCustomer: (row: Row) => void }) {
  const [data, setData] = React.useState<ExternalPortfolioResponse | null>(null);
  const [draftSearch, setDraftSearch] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [stage, setStage] = React.useState("");
  const [min, setMin] = React.useState("8");
  const [max, setMax] = React.useState("100");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState("");

  async function loadPortfolio(options: { page?: number; force?: boolean; nextSearch?: string } = {}) {
    setLoading(true);
    setError("");
    const query = new URLSearchParams({
      min,
      max,
      page: String(options.page ?? 1),
      pageSize: "50",
      refresh: options.force ? "true" : "false"
    });
    const activeSearch = options.nextSearch ?? search;
    if (activeSearch) query.set("search", activeSearch);
    if (stage) query.set("stage", stage);
    const result = await getJson<ExternalPortfolioResponse | null>(`/portfolio/external?${query.toString()}`, null);
    if (!result) setError("No se pudo consultar la cartera de clientes. Revisa el estado de la integracion.");
    else setData(result);
    setLoading(false);
  }

  React.useEffect(() => { void loadPortfolio(); }, []);

  function applyFilters(event: React.FormEvent) {
    event.preventDefault();
    setSearch(draftSearch.trim());
    void loadPortfolio({ page: 1, nextSearch: draftSearch.trim() });
  }

  const summary = data?.summary;
  const source = data?.source;
  const registeredByExternalId = new Map(customers.filter((customer) => customer.externalId).map((customer) => [customer.externalId, customer]));
  return <section className="externalCustomers">
    <section className="sourceOverview">
      <div className="panelHeader">
        <div><h2>Clientes DIANA</h2><p className="muted">Cartera disponible para la gestion de cobranza.</p></div>
        <button className="ghostButton" type="button" disabled={loading} onClick={() => loadPortfolio({ page: 1, force: true })}><RefreshCw size={16} /> {loading ? "Actualizando" : "Actualizar fuente"}</button>
      </div>
      <div className={`sourceStatus ${error ? "bad" : "ok"}`}>
        <span className="sourceDot" />
        <div><strong>{error ? "Fuente no disponible" : `Datos ${source?.cached ? "desde cache" : "actualizados"}`}</strong><small>{source ? `Generada ${dateTimeLabel(source.generatedAt)} | consultada ${dateTimeLabel(source.fetchedAt)}` : "Conectando con la fuente..."}</small></div>
      </div>
      <div className="portfolioStats">
        <div><span>Clientes disponibles</span><strong>{summary?.sourceRecords?.toLocaleString("es-PE") ?? "-"}</strong></div>
        <div><span>Vista actual</span><strong>{summary?.filteredRecords?.toLocaleString("es-PE") ?? "-"}</strong></div>
        <div><span>Deuda total</span><strong>{summary ? money(summary.totalDebt) : "-"}</strong></div>
        <div><span>Promedio de mora</span><strong>{summary ? `${summary.averageOverdueInstallments} cuotas` : "-"}</strong></div>
      </div>
    </section>

    <section className="sourceTable">
      <form className="portfolioFilters" onSubmit={applyFilters}>
        <label className="portfolioSearch">Buscar<input value={draftSearch} onChange={(event) => setDraftSearch(event.target.value)} placeholder="Codigo, suscripcion, correo o telefono" /></label>
        <label>Tramo<select value={stage} onChange={(event) => setStage(event.target.value)}><option value="">Todos</option><option value="1">Tramo 1</option><option value="2">Tramo 2</option><option value="3">Tramo 3</option><option value="4">Tramo 4</option></select></label>
        <label>Mora minima<input type="number" min="0" value={min} onChange={(event) => setMin(event.target.value)} /></label>
        <label>Mora maxima<input type="number" min="1" value={max} onChange={(event) => setMax(event.target.value)} /></label>
        <button className="primaryButton" type="submit" disabled={loading}><Search size={16} /> Aplicar</button>
      </form>
      {error && <p className="formMessage bad">{error}</p>}
      {!error && loading && !data && <p className="emptyState">Consultando la cartera...</p>}
      {data && <>
        <div className="stageSummary">{data.summary.byStage.map((item) => <span key={item.stage} className={`stage${item.stage}`}><i /> Tramo {item.stage}<strong>{item.count}</strong></span>)}</div>
        <DataTable rows={data.items} onRowClick={select} columns={[
          { key: "code", label: "Codigo", render: (row) => <><strong>{row.code}</strong><span>Suscripcion {row.subscriptionId}</span></> },
          { key: "email", label: "Contacto", render: (row) => <><strong className="emailCell">{row.email ?? "Sin correo"}</strong><span>{row.phonePrimary ?? "Sin telefono"}{row.phones?.length > 1 ? ` | ${row.phones.length} telefonos` : ""}</span></> },
          { key: "overdueInstallments", label: "Mora", render: (row) => `${row.overdueInstallments} cuotas` },
          { key: "totalDebt", label: "Deuda", render: (row) => money(row.totalDebt) },
          { key: "delinquencyStage", label: "Tramo", render: (row) => <span className={`pill stage${row.delinquencyStage}`}>Tramo {row.delinquencyStage}</span> },
          { key: "registration", label: "Estado", render: (row) => {
            const registered = registeredByExternalId.get(`n8n:${row.subscriptionId}`);
            return registered
              ? <button className="statusButton registered" type="button" onClick={(event) => { event.stopPropagation(); select(registered); }}><CheckCircle2 size={14} /> Registrado</button>
              : <button className="ghostButton" type="button" disabled={!row.phonePrimary} onClick={(event) => { event.stopPropagation(); prepareCustomer(row); }}><Plus size={14} /> Registrar</button>;
          } }
        ]} />
        <div className="paginationBar"><span>Pagina {data.pagination.page} de {data.pagination.totalPages} | {data.pagination.totalItems.toLocaleString("es-PE")} registros</span><div><button type="button" className="ghostButton" disabled={loading || data.pagination.page <= 1} onClick={() => loadPortfolio({ page: data.pagination.page - 1 })}>Anterior</button><button type="button" className="ghostButton" disabled={loading || data.pagination.page >= data.pagination.totalPages} onClick={() => loadPortfolio({ page: data.pagination.page + 1 })}>Siguiente</button></div></div>
      </>}
    </section>
  </section>;
}

function CustomersView({ customers, asteriskStatus, select, refresh, setActiveCustomerId, selectedCustomerIds, setSelectedCustomerIds, openCampaigns, openFicha }: { customers: Row[]; asteriskStatus: any; select: (row: Row) => void; refresh: () => Promise<void> | void; setActiveCustomerId: (value: string) => void; selectedCustomerIds: string[]; setSelectedCustomerIds: React.Dispatch<React.SetStateAction<string[]>>; openCampaigns: () => void; openFicha: (id: string) => void }) {
  const [tab, setTab] = React.useState<"registered" | "source">("source");
  const [showForm, setShowForm] = React.useState(false);
  const [form, setForm] = React.useState<CustomerForm>(emptyCustomerForm);
  const [saving, setSaving] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const [actionMessage, setActionMessage] = React.useState("");
  const [runningAction, setRunningAction] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [stage, setStage] = React.useState("");

  function updateField<K extends keyof CustomerForm>(key: K, value: CustomerForm[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function saveCustomer(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setMessage("");
    const created = await postJson<Row | null>("/customers", {
      externalId: form.externalId || undefined,
      dni: form.dni,
      fullName: form.fullName,
      birthDate: form.birthDate,
      phonePrimary: form.phonePrimary,
      phoneWhatsapp: form.phoneWhatsapp || form.phonePrimary,
      vehicleModel: form.vehicleModel || undefined,
      currentOverdueInstallments: Number(form.currentOverdueInstallments),
      weeklyInstallmentAmount: Number(form.weeklyInstallmentAmount),
      totalOverdueAmount: form.totalOverdueAmount ? Number(form.totalOverdueAmount) : undefined,
      delinquencyStage: Number(form.delinquencyStage),
      lastPaymentDate: form.lastPaymentDate || undefined,
      brokenPromisesCount: Number(form.brokenPromisesCount || 0),
      contactStatus: form.contactStatus,
      collectionStatus: form.collectionStatus,
      nextAction: form.nextAction,
      doNotCall: form.doNotCall,
      askedIfRobot: form.askedIfRobot
    }, null);
    setSaving(false);
    if (!created?.id) {
      setMessage("No se pudo registrar. Verifica nombre, DNI, fecha, telefono y montos.");
      return;
    }
    setForm(emptyCustomerForm);
    setShowForm(false);
    setMessage(`Cliente registrado: ${created.fullName}`);
    setActiveCustomerId(created.id);
    setSelectedCustomerIds((current) => current.includes(created.id) ? current : [...current, created.id]);
    select(created);
    await refresh();
  }

  function prepareExternalCustomer(row: Row) {
    const installments = Math.max(1, Number(row.overdueInstallments ?? 1));
    setForm({
      ...emptyCustomerForm,
      externalId: `n8n:${row.subscriptionId}`,
      phonePrimary: row.phonePrimary ?? "",
      phoneWhatsapp: row.phonePrimary ?? "",
      currentOverdueInstallments: String(installments),
      weeklyInstallmentAmount: (Number(row.totalDebt ?? 0) / installments).toFixed(2),
      totalOverdueAmount: Number(row.totalDebt ?? 0).toFixed(2),
      delinquencyStage: String(row.delinquencyStage ?? 1)
    });
    setTab("registered");
    setShowForm(true);
    setMessage("Completa la identidad del cliente; la deuda y el telefono ya vienen de la cartera DIANA.");
  }

  function selectCustomer(row: Row) {
    setActiveCustomerId(row.id);
    // Fase 5: clic en la fila abre la ficha central (/clientes/:id), no el drawer.
    openFicha(row.id);
  }

  function toggleCustomer(id: string) {
    setSelectedCustomerIds((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  }

  const filteredCustomers = customers.filter((customer) => {
    const query = search.trim().toLowerCase();
    if (stage && String(customer.delinquencyStage) !== stage) return false;
    if (!query) return true;
    return [customer.fullName, customer.dni, customer.phonePrimary, customer.externalId]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(query));
  });
  const callableCustomers = filteredCustomers.filter((customer) => !customer.doNotCall && !customer.askedIfRobot);
  const selectedRows = customers.filter((customer) => selectedCustomerIds.includes(customer.id));
  const allVisibleSelected = callableCustomers.length > 0 && callableCustomers.every((customer) => selectedCustomerIds.includes(customer.id));

  function toggleVisible() {
    const visibleIds = callableCustomers.map((customer) => customer.id);
    setSelectedCustomerIds((current) => allVisibleSelected
      ? current.filter((id) => !visibleIds.includes(id))
      : [...new Set([...current, ...visibleIds])]);
  }

  async function runCustomerAsteriskCall(row: Row, event: React.MouseEvent) {
    event.stopPropagation();
    setActiveCustomerId(row.id);
    setRunningAction(`call-${row.id}`);
    setActionMessage("");
    const result = await postJson<any>("/voice/calls/originate", { customerId: row.id, phoneNumber: row.phonePrimary, speechMode: "DOCUMENT_STRICT" }, null);
    setRunningAction("");
    setActionMessage(result?.error ? result.message : result ? `Llamada enviada a ${row.fullName}.` : "No se pudo iniciar la llamada.");
    await refresh();
  }

  async function runSelectedCalls() {
    const eligible = selectedRows.filter((customer) => !customer.doNotCall && !customer.askedIfRobot);
    if (!eligible.length || !window.confirm(`Se iniciaran llamadas para ${eligible.length} clientes. Deseas continuar?`)) return;
    setRunningAction("bulk");
    setActionMessage("");
    const concurrency = Math.min(10, eligible.length);
    const created = await postJson<any>("/campaigns/from-selection", {
      name: `Llamada rapida ${new Date().toLocaleString("es-PE")}`,
      description: "Grupo creado desde Clientes para llamada inmediata",
      customerIds: eligible.map((customer) => customer.id),
      concurrencyLimit: concurrency,
      maxAttemptsPerDay: 3,
      maxAttemptsPerWeek: 5,
      speechMode: "DOCUMENT_STRICT",
      activate: true
    }, null);
    if (!created?.campaign?.id) {
      setActionMessage("No se pudo crear el grupo de llamadas.");
      setRunningAction("");
      return;
    }
    const launched = await postJson<any>(`/campaigns/${created.campaign.id}/dial-batch`, { limit: concurrency }, null);
    setActionMessage(launched ? `Campaña ${created.campaign.name} creada. Se procesaron ${launched.processed ?? concurrency} llamadas iniciales.` : "La campaña se creó, pero el lote no pudo iniciarse.");
    setRunningAction("");
    await refresh();
  }

  return <section className="pageGrid">
    <section className="panel fullPanel clientsPanel">
      <div className="panelHeader clientsHeader">
        <div><h2>Clientes</h2><p className="muted">{tab === "source" ? "Cartera de clientes DIANA" : `${customers.length} registros manuales`}</p></div>
        <button className={showForm ? "ghostButton" : "primaryButton"} onClick={() => { setTab("registered"); setShowForm((value) => !value); }} type="button">{showForm ? <X size={16} /> : <Plus size={16} />} {showForm ? "Cerrar" : "Registrar cliente"}</button>
      </div>
      <div className="viewTabs" role="tablist">
        <button className={tab === "source" ? "active" : ""} onClick={() => setTab("source")} type="button"><Database size={16} /> Clientes DIANA</button>
        <button className={tab === "registered" ? "active" : ""} onClick={() => setTab("registered")} type="button"><Users size={16} /> Registro manual <span>{customers.length}</span></button>
      </div>

      {tab === "source" ? <ExternalCustomersView customers={customers} select={select} prepareCustomer={prepareExternalCustomer} /> : <>
        <div className="clientStatusRow">
          <div className={`connectionBadge ${asteriskStatus?.ok ? "ok" : "bad"}`}><Radio size={15} /><span>{asteriskStatus?.ok ? "Telefonia disponible" : "Telefonia no disponible"}</span></div>
          <div className="clientFilters">
            <label><Search size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar cliente, DNI o telefono" /></label>
            <select value={stage} onChange={(event) => setStage(event.target.value)}><option value="">Todos los tramos</option><option value="1">Tramo 1</option><option value="2">Tramo 2</option><option value="3">Tramo 3</option><option value="4">Tramo 4</option></select>
          </div>
        </div>
        {message && <p className={message.startsWith("No se") ? "formMessage bad" : "formMessage ok"}>{message}</p>}
        {actionMessage && <p className={actionMessage.startsWith("No se") ? "formMessage bad" : "formMessage ok"}>{actionMessage}</p>}
        {showForm && <form className="customerForm registrationForm" onSubmit={saveCustomer}>
          <div className="formSectionTitle span4"><strong>Identidad y contacto</strong><span>Datos usados para identificar correctamente al cliente.</span></div>
          <label>Codigo interno<input value={form.externalId} onChange={(event) => updateField("externalId", event.target.value)} placeholder="GG-5001" /></label>
          <label>DNI<input required value={form.dni} onChange={(event) => updateField("dni", event.target.value)} minLength={6} maxLength={15} placeholder="70123456" /></label>
          <label className="span2">Nombre completo<input required value={form.fullName} onChange={(event) => updateField("fullName", event.target.value)} placeholder="Luis Alberto Perez" /></label>
          <label>Fecha nacimiento<input required type="date" value={form.birthDate} onChange={(event) => updateField("birthDate", event.target.value)} /></label>
          <label>Telefono<input required value={form.phonePrimary} onChange={(event) => updateField("phonePrimary", event.target.value)} minLength={7} maxLength={15} placeholder="999999999" /></label>
          <label>WhatsApp<input value={form.phoneWhatsapp} onChange={(event) => updateField("phoneWhatsapp", event.target.value)} placeholder="Igual al telefono" /></label>
          <label>Vehiculo<input value={form.vehicleModel} onChange={(event) => updateField("vehicleModel", event.target.value)} placeholder="Toyota Yaris" /></label>
          <div className="formSectionTitle span4"><strong>Deuda y gestion</strong><span>Base del discurso y prioridad de cobranza.</span></div>
          <label>Cuotas vencidas<input required type="number" min="1" value={form.currentOverdueInstallments} onChange={(event) => updateField("currentOverdueInstallments", event.target.value)} /></label>
          <label>Monto semanal<input required type="number" min="1" step="0.01" value={form.weeklyInstallmentAmount} onChange={(event) => updateField("weeklyInstallmentAmount", event.target.value)} /></label>
          <label>Total vencido<input type="number" min="1" step="0.01" value={form.totalOverdueAmount} onChange={(event) => updateField("totalOverdueAmount", event.target.value)} /></label>
          <label>Tramo<select value={form.delinquencyStage} onChange={(event) => updateField("delinquencyStage", event.target.value)}><option value="1">Tramo 1</option><option value="2">Tramo 2</option><option value="3">Tramo 3</option><option value="4">Tramo 4</option></select></label>
          <label>Ultimo pago<input type="date" value={form.lastPaymentDate} onChange={(event) => updateField("lastPaymentDate", event.target.value)} /></label>
          <label>Promesas rotas<input type="number" min="0" value={form.brokenPromisesCount} onChange={(event) => updateField("brokenPromisesCount", event.target.value)} /></label>
          <label>Contacto<select value={form.contactStatus} onChange={(event) => updateField("contactStatus", event.target.value)}><option>NUEVO</option><option>CONTACTADO</option><option>NO_CONTESTA</option><option>NO_LLAMAR</option></select></label>
          <label>Cobranza<select value={form.collectionStatus} onChange={(event) => updateField("collectionStatus", event.target.value)}><option>EN_MORA</option><option>PROMESA</option><option>YA_PAGO</option><option>PAGO_EN_VIVO</option><option>DERIVADO</option><option>BLOQUEADO</option></select></label>
          <label>Accion<select value={form.nextAction} onChange={(event) => updateField("nextAction", event.target.value)}><option>LLAMAR</option><option>RECORDAR_PROMESA</option><option>GESTOR_HUMANO</option><option>NO_LLAMAR_BOT</option><option>HUMANO_OBLIGATORIO</option></select></label>
          <label className="checkLabel"><input type="checkbox" checked={form.doNotCall} onChange={(event) => updateField("doNotCall", event.target.checked)} /> No llamar</label>
          <label className="checkLabel"><input type="checkbox" checked={form.askedIfRobot} onChange={(event) => updateField("askedIfRobot", event.target.checked)} /> Gestion humana</label>
          <div className="formActions"><button className="ghostButton" type="button" onClick={() => setForm(emptyCustomerForm)}>Limpiar</button><button className="primaryButton" type="submit" disabled={saving}><Save size={16} /> {saving ? "Guardando" : "Guardar cliente"}</button></div>
        </form>}

        {selectedCustomerIds.length > 0 && <div className="selectionToolbar">
          <div><strong>{selectedCustomerIds.length} seleccionados</strong><span>{selectedRows.filter((row) => row.doNotCall || row.askedIfRobot).length} excluidos de llamadas automaticas</span></div>
          <div>
            <button className="ghostButton" type="button" onClick={() => setSelectedCustomerIds([])}>Limpiar</button>
            <button className="ghostButton" type="button" onClick={openCampaigns}><Megaphone size={16} /> Crear campaña</button>
            <button className="primaryButton" type="button" disabled={!asteriskStatus?.ok || runningAction === "bulk"} onClick={runSelectedCalls}><Phone size={16} /> {runningAction === "bulk" ? "Lanzando" : "Llamar seleccion"}</button>
          </div>
        </div>}

        <DataTable rows={filteredCustomers} onRowClick={selectCustomer} columns={[
          { key: "selected", label: <input aria-label="Seleccionar clientes visibles" type="checkbox" checked={allVisibleSelected} onChange={toggleVisible} />, render: (row) => <input aria-label={`Seleccionar ${row.fullName}`} type="checkbox" checked={selectedCustomerIds.includes(row.id)} disabled={row.doNotCall || row.askedIfRobot} onClick={(event) => event.stopPropagation()} onChange={() => toggleCustomer(row.id)} /> },
          { key: "fullName", label: "Cliente", render: (row) => <><strong>{row.fullName}</strong><span>{row.dni} | {row.phonePrimary}</span></> },
          { key: "delinquencyStage", label: "Tramo", render: (row) => <span className={`pill stage${row.delinquencyStage}`}>Tramo {row.delinquencyStage}</span> },
          { key: "currentOverdueInstallments", label: "Mora", render: (row) => `${row.currentOverdueInstallments} cuotas` },
          { key: "totalOverdueAmount", label: "Deuda", render: (row) => money(row.totalOverdueAmount) },
          { key: "collectionStatus", label: "Estado", render: (row) => <><strong>{statusLabel(row.collectionStatus)}</strong><span>{statusLabel(row.nextAction)}</span></> },
          { key: "call", label: "Llamada", render: (row) => <button className="rowCallButton" onClick={(event) => runCustomerAsteriskCall(row, event)} disabled={runningAction === `call-${row.id}` || !asteriskStatus?.ok || row.doNotCall || row.askedIfRobot} type="button"><Phone size={14} /> {runningAction === `call-${row.id}` ? "Llamando" : "Llamar"}</button> }
        ]} />
      </>}
    </section>
  </section>;
}

function CallsView({ calls, select }: { calls: Row[]; select: (row: Row) => void }) {
  return <section className="pageGrid"><section className="panel fullPanel"><div className="panelHeader"><div><h2>Historial de llamadas</h2><p className="muted">{calls.length} gestiones recientes</p></div></div><DataTable rows={calls} onRowClick={select} columns={[
    { key: "createdAt", label: "Fecha", render: (row) => dateTimeLabel(row.createdAt) },
    { key: "customer", label: "Cliente", render: (row) => <><strong>{row.customer?.fullName ?? "Cliente"}</strong><span>{row.phoneCalled}</span></> },
    { key: "status", label: "Estado", render: (r) => <span className="pill stage1">{statusLabel(r.status)}</span> },
    { key: "callResult", label: "Resultado" },
    { key: "summary", label: "Resumen", render: (row) => <span className="callSummary">{row.summary ?? statusLabel(row.detectedIntent)}</span> },
    { key: "durationSeconds", label: "Duracion", render: (r) => `${r.durationSeconds ?? 0}s` },
    { key: "nextAction", label: "Siguiente accion" }
  ]} /></section></section>;
}

function CampaignsView({ campaigns, customers, selectedCustomerIds, setSelectedCustomerIds, select, refresh, openOperation }: { campaigns: Row[]; customers: Row[]; selectedCustomerIds: string[]; setSelectedCustomerIds: React.Dispatch<React.SetStateAction<string[]>>; select: (row: Row) => void; refresh: () => Promise<void> | void; openOperation: () => void }) {
  const [form, setForm] = React.useState({
    name: `Campaña ${new Date().toLocaleDateString("es-PE")}`,
    description: "Grupo de cobranza DIANA",
    allowedStartTime: "08:00",
    allowedEndTime: "21:00",
    maxAttemptsPerDay: "3",
    maxAttemptsPerWeek: "5",
    concurrencyLimit: "3",
    activate: true
  });
  const [search, setSearch] = React.useState("");
  const [stage, setStage] = React.useState("");
  const [message, setMessage] = React.useState("");
  const [saving, setSaving] = React.useState(false);

  function updateField(key: keyof typeof form, value: string | boolean) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  const availableCustomers = customers.filter((customer) => {
    if (customer.doNotCall || customer.askedIfRobot) return false;
    if (stage && String(customer.delinquencyStage) !== stage) return false;
    const query = search.trim().toLowerCase();
    if (!query) return true;
    return [customer.fullName, customer.dni, customer.phonePrimary]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(query));
  });
  const allVisibleSelected = availableCustomers.length > 0 && availableCustomers.every((customer) => selectedCustomerIds.includes(customer.id));

  function toggleCustomer(id: string) {
    setSelectedCustomerIds((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  }

  function toggleVisible() {
    const ids = availableCustomers.map((customer) => customer.id);
    setSelectedCustomerIds((current) => allVisibleSelected ? current.filter((id) => !ids.includes(id)) : [...new Set([...current, ...ids])]);
  }

  async function createCampaign(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedCustomerIds.length) {
      setMessage("Selecciona al menos un cliente para crear la campaña.");
      return;
    }
    setSaving(true);
    setMessage("");
    const response = await postJson<any>("/campaigns/from-selection", {
      name: form.name,
      description: form.description,
      customerIds: selectedCustomerIds,
      allowedStartTime: form.allowedStartTime,
      allowedEndTime: form.allowedEndTime,
      maxAttemptsPerDay: Number(form.maxAttemptsPerDay),
      maxAttemptsPerWeek: Number(form.maxAttemptsPerWeek),
      concurrencyLimit: Number(form.concurrencyLimit),
      speechMode: "DOCUMENT_STRICT",
      activate: form.activate
    }, null);
    setSaving(false);
    if (!response?.campaign?.id) {
      setMessage("No se pudo crear la campaña.");
      return;
    }
    setMessage(`${response.campaign.name}: ${response.eligibleCustomers} clientes listos y ${response.excludedCustomers} excluidos.`);
    setSelectedCustomerIds([]);
    await refresh();
  }

  async function changeCampaign(row: Row, action: "start" | "pause" | "stop", event: React.MouseEvent) {
    event.stopPropagation();
    const result = await postJson<any>(`/campaigns/${row.id}/${action}`, {}, null);
    setMessage(result ? `${row.name}: estado actualizado.` : `No se pudo actualizar ${row.name}.`);
    await refresh();
  }

  return <section className="pageGrid campaignsPage">
    <section className="panel fullPanel campaignComposer">
      <div className="panelHeader">
        <div><h2>Nueva campaña</h2><p className="muted">{selectedCustomerIds.length} clientes seleccionados</p></div>
        {selectedCustomerIds.length > 0 && <button className="ghostButton" type="button" onClick={() => setSelectedCustomerIds([])}>Limpiar seleccion</button>}
      </div>
      <div className="campaignComposeGrid">
        <section className="customerPicker">
          <div className="pickerFilters">
            <label><Search size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar cliente" /></label>
            <select value={stage} onChange={(event) => setStage(event.target.value)}><option value="">Todos los tramos</option><option value="1">Tramo 1</option><option value="2">Tramo 2</option><option value="3">Tramo 3</option><option value="4">Tramo 4</option></select>
          </div>
          <div className="pickerSelectAll"><label><input type="checkbox" checked={allVisibleSelected} onChange={toggleVisible} /> Seleccionar visibles</label><span>{availableCustomers.length} disponibles</span></div>
          <div className="pickerList">{availableCustomers.map((customer) => <label key={customer.id} className={selectedCustomerIds.includes(customer.id) ? "selected" : ""}><input type="checkbox" checked={selectedCustomerIds.includes(customer.id)} onChange={() => toggleCustomer(customer.id)} /><span><strong>{customer.fullName}</strong><small>{customer.phonePrimary} | Tramo {customer.delinquencyStage} | {money(customer.totalOverdueAmount)}</small></span></label>)}</div>
        </section>
        <form className="campaignForm" onSubmit={createCampaign}>
          <label>Nombre<input value={form.name} onChange={(event) => updateField("name", event.target.value)} required /></label>
          <label>Descripcion<textarea value={form.description} onChange={(event) => updateField("description", event.target.value)} /></label>
          <div className="formPair"><label>Desde<input type="time" value={form.allowedStartTime} onChange={(event) => updateField("allowedStartTime", event.target.value)} /></label><label>Hasta<input type="time" value={form.allowedEndTime} onChange={(event) => updateField("allowedEndTime", event.target.value)} /></label></div>
          <div className="formPair"><label>Intentos por dia<input type="number" min="1" max="5" value={form.maxAttemptsPerDay} onChange={(event) => updateField("maxAttemptsPerDay", event.target.value)} /></label><label>Intentos por semana<input type="number" min="1" max="10" value={form.maxAttemptsPerWeek} onChange={(event) => updateField("maxAttemptsPerWeek", event.target.value)} /></label></div>
          <label>Llamadas simultaneas<input type="number" min="1" max="100" value={form.concurrencyLimit} onChange={(event) => updateField("concurrencyLimit", event.target.value)} /></label>
          <label className="checkField"><input type="checkbox" checked={form.activate} onChange={(event) => updateField("activate", event.target.checked)} /> Dejar activa al crear</label>
          <button className="primaryButton" type="submit" disabled={saving || !selectedCustomerIds.length}><Plus size={16} /> {saving ? "Creando" : "Crear campaña"}</button>
        </form>
      </div>
      {message && <p className={message.startsWith("No se") || message.startsWith("Selecciona") ? "formMessage bad" : "formMessage ok"}>{message}</p>}
    </section>
    <section className="panel fullPanel">
      <div className="panelHeader"><div><h2>Campañas creadas</h2><p className="muted">{campaigns.length} grupos configurados</p></div><button className="ghostButton" type="button" onClick={openOperation}><Phone size={15} /> Abrir cola</button></div>
      <DataTable rows={campaigns} onRowClick={select} columns={[
        { key: "name", label: "Campaña", render: (row) => <><strong>{row.name}</strong><span>{row.description}</span></> },
        { key: "status", label: "Estado", render: (row) => <span className={`pill ${row.status === "ACTIVA" ? "ok" : row.status === "PAUSADA" ? "stage2" : "ccNeutral"}`}>{row.status}</span> },
        { key: "allowedStartTime", label: "Horario", render: (row) => `${row.allowedStartTime} - ${row.allowedEndTime}` },
        { key: "_count", label: "Clientes", render: (row) => row._count?.customers ?? 0 },
        { key: "concurrencyLimit", label: "Simultaneas" },
        { key: "calls", label: "Llamadas", render: (row) => row._count?.calls ?? 0 },
        { key: "actions", label: "Acciones", render: (row) => <div className="rowActions"><button onClick={(event) => changeCampaign(row, "start", event)} type="button"><PlayCircle size={14} /> Activar</button><button onClick={(event) => changeCampaign(row, "pause", event)} type="button"><Clock size={14} /> Pausar</button><button onClick={(event) => changeCampaign(row, "stop", event)} type="button"><X size={14} /> Cerrar</button></div> }
      ]} />
    </section>
  </section>;
}

function DialerView({ campaigns, dialerQueue, actionResult, running, runNext, runBatch, select }: { campaigns: Row[]; dialerQueue: any; actionResult: any; running: string; runNext: (campaignId: string) => void; runBatch: (campaignId: string, limit: number) => void; select: (row: Row) => void }) {
  const activeCampaigns = campaigns.filter((campaign) => campaign.status === "ACTIVA");
  const [batchSizes, setBatchSizes] = React.useState<Record<string, number>>({});
  const rows = dialerQueue?.rows ?? [];
  const statusCounts = dialerQueue?.statusCounts ?? [];
  const nextRow = rows.find((row: Row) => ["PENDIENTE", "REINTENTAR"].includes(row.status)) ?? rows[0];
  const pendingCount = statusCounts.find((item: Row) => item.status === "PENDIENTE")?._count ?? 0;
  const retryCount = statusCounts.find((item: Row) => item.status === "REINTENTAR")?._count ?? 0;
  return <section className="pageGrid">
    <section className="opsHero">
      <div>
        <span className="eyebrow">Operacion DIANA</span>
        <h2>Cola real de cobranza por voz</h2>
        <p>Trabaja por listas activas: toma el siguiente cliente, respeta no llamar/robot, registra intentos y deja trazabilidad para llamadas, promesas y derivaciones.</p>
      </div>
      <div className="nextCallBox">
        <span>Siguiente contacto</span>
        <strong>{nextRow?.customer?.fullName ?? "Sin cola pendiente"}</strong>
        <small>{nextRow ? `${nextRow.customer?.phonePrimary} | ${money(nextRow.customer?.totalOverdueAmount)} | ${nextRow.status}` : "Activa o crea una lista para empezar"}</small>
      </div>
    </section>
    <section className="opsSummary">
      <div><span>Campañas activas</span><strong>{activeCampaigns.length}</strong></div>
      <div><span>Pendientes</span><strong>{pendingCount}</strong></div>
      <div><span>Reintentos</span><strong>{retryCount}</strong></div>
      <div><span>Cola visible</span><strong>{rows.length}</strong></div>
    </section>
    <section className="panel fullPanel">
      <div className="panelHeader"><div><h2>Listas activas para llamar</h2><p className="muted">Lanza un contacto o un lote concurrente; cada llamada mantiene su propia sesion, audio y trazabilidad.</p></div></div>
      <div className="dialerGrid">
        {activeCampaigns.length === 0 ? <div className="emptyState">No hay campañas activas. Crea o activa una lista en Campañas.</div> : activeCampaigns.map((campaign) => (
          <article className="dialerCard" key={campaign.id}>
            <div>
              <strong>{campaign.name}</strong>
              <span>{campaign.allowedStartTime} - {campaign.allowedEndTime} | {campaign.speechMode === "NAME_ONLY_DEMO" ? "Demo por nombre" : "Documento estricto"}</span>
            </div>
            <div className="batchControls">
              <label title="Cantidad de llamadas simultaneas"><Users size={15} /><input type="number" min="1" max={campaign.concurrencyLimit ?? 3} value={batchSizes[campaign.id] ?? campaign.concurrencyLimit ?? 3} onChange={(e) => setBatchSizes((current) => ({ ...current, [campaign.id]: Math.max(1, Number(e.target.value) || 1) }))} /></label>
              <button className="ghostButton" onClick={() => runNext(campaign.id)} disabled={running === campaign.id} type="button"><Phone size={16} /> Una</button>
              <button className="primaryButton" onClick={() => runBatch(campaign.id, batchSizes[campaign.id] ?? campaign.concurrencyLimit ?? 3)} disabled={running === campaign.id} type="button"><PlayCircle size={16} /> {running === campaign.id ? "Lanzando" : "Lanzar lote"}</button>
            </div>
          </article>
        ))}
      </div>
      <div className="metricStrip">
        {["PENDIENTE", "REINTENTAR", "LLAMANDO", "EN_CURSO", "EXCLUIDO"].map((status) => <div key={status}><span>{status}</span><strong>{statusCounts.find((item: Row) => item.status === status)?._count ?? 0}</strong></div>)}
      </div>
      {actionResult && <pre className="compactResult">{JSON.stringify(actionResult, null, 2)}</pre>}
    </section>
    <section className="panel fullPanel">
      <div className="panelHeader"><div><h2>Cola activa</h2><p className="muted">Orden real de trabajo para llamadas, reintentos y exclusiones.</p></div></div>
      <DataTable rows={rows} onRowClick={select} columns={[
        { key: "campaign", label: "Lista", render: (r) => <><strong>{r.campaign?.name}</strong><span>{r.campaign?.status}</span></> },
        { key: "customer", label: "Cliente", render: (r) => <><strong>{r.customer?.fullName}</strong><span>{r.customer?.phonePrimary}</span></> },
        { key: "stage", label: "Tramo", render: (r) => <span className={`pill stage${r.customer?.delinquencyStage ?? 1}`}>Tramo {r.customer?.delinquencyStage}</span> },
        { key: "amount", label: "Deuda", render: (r) => money(r.customer?.totalOverdueAmount) },
        { key: "attemptsCount", label: "Intentos", render: (r) => `${r.attemptsCount ?? 0} total | ${r.attemptsThisWeek ?? 0} sem.` },
        { key: "nextAttemptAt", label: "Proxima", render: (r) => dateTimeLabel(r.nextAttemptAt) },
        { key: "status", label: "Estado", render: (r) => <span className="pill stage1">{r.status}</span> }
      ]} />
    </section>
  </section>;
}

function PromisesView({ promises, select, refresh }: { promises: Row[]; select: (row: Row) => void; refresh: () => void }) {
  const [search, setSearch] = React.useState("");
  const [status, setStatus] = React.useState("");
  async function patchPromise(id: string, action: "fulfilled" | "broken") {
    await patchJson(`/promises/${id}/${action}`, {}, null);
    await refresh();
  }
  const filtered = promises.filter((promise) => {
    if (status && promise.status !== status) return false;
    const query = search.trim().toLowerCase();
    if (!query) return true;
    return [promise.customer?.fullName, promise.customer?.dni, promise.call?.summary, promise.notes]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(query));
  });
  const pending = promises.filter((promise) => promise.status === "PENDIENTE");
  const fulfilled = promises.filter((promise) => promise.status === "CUMPLIDA");
  const broken = promises.filter((promise) => promise.status === "INCUMPLIDA");
  return <section className="pageGrid promisesPage">
    <section className="promiseStats fullPanel">
      <div><span>Pendientes</span><strong>{pending.length}</strong><small>{money(pending.reduce((sum, item) => sum + Number(item.amount ?? 0), 0))}</small></div>
      <div><span>Cumplidas</span><strong>{fulfilled.length}</strong><small>{money(fulfilled.reduce((sum, item) => sum + Number(item.amount ?? 0), 0))}</small></div>
      <div><span>Incumplidas</span><strong>{broken.length}</strong><small>{money(broken.reduce((sum, item) => sum + Number(item.amount ?? 0), 0))}</small></div>
    </section>
    <section className="panel fullPanel">
      <div className="panelHeader"><div><h2>Acuerdos de pago</h2><p className="muted">{filtered.length} compromisos visibles</p></div><div className="promiseFilters"><label><Search size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar cliente o acuerdo" /></label><select value={status} onChange={(event) => setStatus(event.target.value)}><option value="">Todos los estados</option><option value="PENDIENTE">Pendientes</option><option value="CUMPLIDA">Cumplidas</option><option value="INCUMPLIDA">Incumplidas</option></select></div></div>
      <DataTable rows={filtered} onRowClick={select} columns={[
        { key: "customer", label: "Cliente", render: (row) => <><strong>{row.customer?.fullName ?? "Cliente"}</strong><span>{row.customer?.phonePrimary ?? "Sin telefono"}</span></> },
        { key: "agreement", label: "Acordado en llamada", render: (row) => <><strong>{money(row.amount)} para el {dateLabel(row.promisedDate)}</strong><span className="agreementSummary">{row.notes ?? row.call?.summary ?? "Promesa registrada durante la conversacion"}</span></> },
        { key: "createdAt", label: "Registrada", render: (row) => dateTimeLabel(row.createdAt) },
        { key: "status", label: "Estado", render: (row) => <span className={`pill ${row.status === "CUMPLIDA" ? "ok" : row.status === "INCUMPLIDA" ? "stage4" : "stage2"}`}>{row.status}</span> },
        { key: "reminderDayBeforeSent", label: "Recordatorio", render: (row) => row.reminderDayBeforeSent || row.reminderSameDaySent ? <span className="reminderSent"><CheckCircle2 size={14} /> Enviado</span> : <span className="muted">Pendiente</span> },
        { key: "actions", label: "Acciones", render: (row) => row.status === "PENDIENTE" ? <div className="rowActions"><button onClick={(event) => { event.stopPropagation(); void patchPromise(row.id, "fulfilled"); }} type="button"><CheckCircle2 size={14} /> Cumplida</button><button onClick={(event) => { event.stopPropagation(); void patchPromise(row.id, "broken"); }} type="button"><X size={14} /> Incumplida</button></div> : <span className="muted">Cerrada</span> }
      ]} />
    </section>
  </section>;
}

function EscalationsView({ escalations, select, refresh }: { escalations: Row[]; select: (row: Row) => void; refresh: () => void }) {
  async function closeEscalation(row: Row) {
    await patchJson(`/escalations/${row.id}/status`, { status: "CERRADA", notes: "Cerrado desde dashboard demo" }, null);
    await refresh();
  }
  return <section className="pageGrid"><section className="panel fullPanel"><div className="panelHeader"><div><h2>Derivaciones humanas</h2><p className="muted">Casos por jefe, prioridad, canal y motivo</p></div></div><DataTable rows={escalations} onRowClick={select} columns={[
    { key: "customer", label: "Cliente", render: (r) => r.customer?.fullName },
    { key: "reason", label: "Motivo" },
    { key: "priority", label: "Prioridad", render: (r) => <span className={`pill ${r.priority === "ALTA" ? "stage4" : "stage2"}`}>{r.priority}</span> },
    { key: "status", label: "Estado" },
    { key: "scheduledAt", label: "Agendado", render: (r) => dateLabel(r.scheduledAt) },
    { key: "preferredChannel", label: "Canal" },
    { key: "actions", label: "Acciones", render: (r) => <div className="rowActions"><button onClick={(e) => { e.stopPropagation(); closeEscalation(r); }} type="button">Cerrar</button></div> }
  ]} /></section></section>;
}

function QualityView({ reviews, calls, select }: { reviews: Row[]; calls: Row[]; select: (row: Row) => void }) {
  return <section className="pageGrid"><section className="panel fullPanel"><div className="panelHeader"><div><h2>Calidad QA</h2><p className="muted">Auditoria de tono humano, legalidad e identidad</p></div></div><DataTable rows={reviews} onRowClick={select} columns={[
    { key: "call", label: "Llamada", render: (r) => r.call?.retellCallId },
    { key: "customer", label: "Cliente", render: (r) => r.call?.customer?.fullName },
    { key: "score", label: "Score" },
    { key: "soundedHuman", label: "Humano", render: (r) => r.soundedHuman ? "OK" : "Revisar" },
    { key: "legalComplianceOk", label: "Legal", render: (r) => r.legalComplianceOk ? "OK" : "Revisar" },
    { key: "identityValidationOk", label: "Identidad", render: (r) => r.identityValidationOk ? "OK" : "Revisar" },
    { key: "notes", label: "Notas" }
  ]} /></section><section className="panel fullPanel"><div className="panelHeader"><h2>Llamadas pendientes de QA</h2></div><DataTable rows={calls.filter((c) => c.status === "COMPLETED").slice(0, 5)} onRowClick={select} columns={[{ key: "retellCallId", label: "Retell" }, { key: "customer", label: "Cliente", render: (r) => r.customer?.fullName }, { key: "callResult", label: "Resultado" }, { key: "summary", label: "Resumen" }]} /></section></section>;
}

function DebugView({ traceId, setTraceId, trace, loadTrace, logs, outbox }: { traceId: string; setTraceId: (v: string) => void; trace: any; loadTrace: () => void; logs: Row[]; outbox: Row[] }) {
  return <section className="pageGrid"><section className="panel fullPanel"><div className="panelHeader"><div><h2>Debug trace</h2><p className="muted">Ruta completa: logs, llamadas, eventos, outbox y errores</p></div></div><div className="traceSearch"><input value={traceId} onChange={(e) => setTraceId(e.target.value)} placeholder="seed-trace-001" /><button onClick={loadTrace} type="button"><Search size={17} /> Buscar</button></div>{trace ? <pre>{JSON.stringify(trace, null, 2)}</pre> : <p className="emptyState">Busca seed-trace-001 a seed-trace-010, o ejecuta una accion desde Operacion.</p>}</section><section className="panel fullPanel"><div className="panelHeader"><h2>System logs</h2></div><DataTable rows={logs.slice(0, 20)} columns={[{ key: "level", label: "Nivel" }, { key: "service", label: "Servicio" }, { key: "traceId", label: "Trace" }, { key: "action", label: "Accion" }, { key: "message", label: "Mensaje" }]} /></section><section className="panel fullPanel"><div className="panelHeader"><h2>Outbox</h2></div><DataTable rows={outbox} columns={[{ key: "eventType", label: "Evento" }, { key: "status", label: "Estado" }, { key: "retries", label: "Reintentos" }, { key: "nextRetryAt", label: "Proximo", render: (r) => dateLabel(r.nextRetryAt) }]} /></section></section>;
}

function integrationLabel(status: any, key: "sms" | "whatsapp" | "chatwoot") {
  const item = status?.[key];
  if (!item) return "Sin validar";
  if (item.ok) return `OK real (${item.provider})`;
  return `No configurado: ${(item.missing ?? []).join(", ")}`;
}

type ScriptBlock = {
  id: string;
  key: string;
  stage: number | null;
  etapa: string;
  variant: number;
  text: string;
  audioPath: string | null;
  audioStatus: "PENDING" | "RENDERED" | "FAILED";
  active: boolean;
};

const scriptTramos: Array<{ id: string; label: string }> = [
  { id: "1", label: "Tramo 1" },
  { id: "2", label: "Tramo 2" },
  { id: "3", label: "Tramo 3" },
  { id: "4", label: "Tramo 4" },
  { id: "global", label: "Globales" }
];

function scriptStatusPill(status: ScriptBlock["audioStatus"]) {
  if (status === "RENDERED") return <span className="pill ok">Audio listo</span>;
  if (status === "FAILED") return <span className="pill stage4">Audio fallido</span>;
  return <span className="pill stage2">Audio pendiente</span>;
}

function ScriptsView() {
  const [blocks, setBlocks] = React.useState<ScriptBlock[]>([]);
  const [tramo, setTramo] = React.useState("1");
  const [drafts, setDrafts] = React.useState<Record<string, string>>({});
  const [audioVersion, setAudioVersion] = React.useState<Record<string, number>>({});
  const [busyId, setBusyId] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [message, setMessage] = React.useState("");

  async function loadBlocks() {
    setLoading(true);
    const data = await getJson<ScriptBlock[]>("/scripts", []);
    setBlocks(Array.isArray(data) ? data : []);
    setLoading(false);
  }

  React.useEffect(() => { void loadBlocks(); }, []);

  const visible = blocks.filter((block) => (tramo === "global" ? block.stage === null : String(block.stage) === tramo));
  const byEtapa = new Map<string, ScriptBlock[]>();
  for (const block of visible) {
    const group = byEtapa.get(block.etapa) ?? [];
    group.push(block);
    byEtapa.set(block.etapa, group);
  }
  for (const group of byEtapa.values()) group.sort((a, b) => a.key.localeCompare(b.key) || a.variant - b.variant);

  function bumpAudio(id: string) {
    setAudioVersion((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 }));
  }

  async function saveBlock(block: ScriptBlock) {
    const text = (drafts[block.id] ?? block.text).trim();
    if (!text) {
      setMessage("No se puede guardar un guion vacio.");
      return;
    }
    setBusyId(`save-${block.id}`);
    setMessage("");
    const saved = await postJson<any>("/scripts", { key: block.key, etapa: block.etapa, variant: block.variant, text, active: block.active }, null);
    setBusyId("");
    if (!saved?.id) {
      setMessage(`No se pudo guardar ${block.key} v${block.variant}.`);
      return;
    }
    setMessage(`Guion ${block.key} v${block.variant} guardado. El audio se esta re-generando con la voz clonada.`);
    setDrafts((current) => { const next = { ...current }; delete next[block.id]; return next; });
    bumpAudio(block.id);
    await loadBlocks();
  }

  async function renderBlock(block: ScriptBlock) {
    setBusyId(`render-${block.id}`);
    setMessage("");
    const result = await postJson<any>(`/scripts/${block.id}/render`, {}, null);
    setBusyId("");
    if (!result || result.error) {
      setMessage(`No se pudo re-renderizar ${block.key} v${block.variant}.`);
      return;
    }
    setMessage(`Audio de ${block.key} v${block.variant}: ${result.audioStatus === "RENDERED" ? "renderizado" : result.audioStatus === "FAILED" ? "fallo el render" : "en proceso"}.`);
    bumpAudio(block.id);
    await loadBlocks();
  }

  async function toggleActive(block: ScriptBlock) {
    setBusyId(`toggle-${block.id}`);
    setMessage("");
    const updated = await patchJson<any>(`/scripts/${block.id}`, { active: !block.active }, null);
    setBusyId("");
    if (!updated?.id) {
      setMessage(`No se pudo cambiar la variante ${block.key} v${block.variant}.`);
      return;
    }
    setMessage(`Variante ${block.key} v${block.variant} ${updated.active ? "activada" : "desactivada"}.`);
    await loadBlocks();
  }

  return <section className="pageGrid">
    <section className="panel fullPanel">
      <div className="panelHeader">
        <div><h2>Guiones de DIANA</h2><p className="muted">{visible.length} bloques en la vista | edita el texto, escucha el audio y activa variantes por tramo</p></div>
        <button className="ghostButton" type="button" disabled={loading} onClick={() => loadBlocks()}><RefreshCw size={16} /> {loading ? "Cargando" : "Actualizar"}</button>
      </div>
      <p className="scriptNotice"><AlertTriangle size={15} /> Los cambios de texto re-generan el audio con la voz clonada; los placeholders [Nombre], [N], [Monto], [MontoTotal], [fecha] se reemplazan por cliente.</p>
      <div className="viewTabs" role="tablist">
        {scriptTramos.map((item) => <button key={item.id} className={tramo === item.id ? "active" : ""} onClick={() => setTramo(item.id)} type="button">{item.label} <span>{blocks.filter((block) => (item.id === "global" ? block.stage === null : String(block.stage) === item.id)).length}</span></button>)}
      </div>
      {message && <p className={message.startsWith("No se") ? "formMessage bad" : "formMessage ok"}>{message}</p>}
      {!loading && visible.length === 0 && <p className="emptyState">No hay bloques de guion para este tramo. Se crean al sembrar los guiones o al guardar una variante nueva.</p>}
      {[...byEtapa.entries()].map(([etapa, group]) => <section className="scriptEtapa" key={etapa}>
        <h3>{statusLabel(etapa)}</h3>
        <div className="scriptBlocks">
          {group.map((block) => {
            const draft = drafts[block.id] ?? block.text;
            const dirty = draft !== block.text;
            return <article className={`scriptCard ${block.active ? "" : "inactive"}`} key={block.id}>
              <div className="scriptCardHeader">
                <div><strong>{block.key}</strong><span>Variante {block.variant}</span></div>
                <div className="scriptCardStatus">
                  {scriptStatusPill(block.audioStatus)}
                  <label className="checkLabel" title="La rotacion anti-repeticion solo usa variantes activas">
                    <input type="checkbox" checked={block.active} disabled={busyId === `toggle-${block.id}`} onChange={() => toggleActive(block)} /> Activa
                  </label>
                </div>
              </div>
              <textarea value={draft} rows={3} onChange={(event) => setDrafts((current) => ({ ...current, [block.id]: event.target.value }))} />
              <div className="scriptCardActions">
                {block.audioStatus === "RENDERED"
                  ? <audio controls preload="none" src={`${apiBase}/scripts/${block.id}/audio?v=${audioVersion[block.id] ?? 0}`} />
                  : <span className="muted">{block.audioStatus === "FAILED" ? "El render fallo, vuelve a intentarlo." : "Audio aun no renderizado."}</span>}
                <div className="rowActions">
                  <button className="ghostButton" type="button" disabled={busyId === `render-${block.id}`} onClick={() => renderBlock(block)}><RefreshCw size={15} /> {busyId === `render-${block.id}` ? "Renderizando" : "Re-renderizar"}</button>
                  <button className="primaryButton" type="button" disabled={busyId === `save-${block.id}` || !dirty} onClick={() => saveBlock(block)}><Save size={15} /> {busyId === `save-${block.id}` ? "Guardando" : "Guardar"}</button>
                </div>
              </div>
            </article>;
          })}
        </div>
      </section>)}
    </section>
  </section>;
}

function SettingsView({ holidays, whatsapp, integrations }: { holidays: Row[]; whatsapp: Row[]; integrations: any }) {
  return <section className="pageGrid"><section className="panel fullPanel"><div className="panelHeader"><div><h2>Configuracion</h2><p className="muted">Reglas operativas, feriados, canales y plantillas</p></div></div><div className="settingsGrid"><div><strong>Horario llamadas</strong><span>08:00 a 21:00</span></div><div><strong>Domingos</strong><span>No llamar</span></div><div><strong>Max intentos dia</strong><span>3 franjas</span></div><div><strong>Chatwoot</strong><span>{integrationLabel(integrations, "chatwoot")}</span></div><div><strong>WhatsApp</strong><span>{integrationLabel(integrations, "whatsapp")}</span></div><div><strong>SMS</strong><span>{integrationLabel(integrations, "sms")}</span></div></div></section><section className="panel fullPanel"><div className="panelHeader"><h2>Feriados</h2></div><DataTable rows={holidays} columns={[{ key: "date", label: "Fecha", render: (r) => dateLabel(r.date) }, { key: "name", label: "Nombre" }, { key: "active", label: "Activo", render: (r) => r.active ? "Si" : "No" }]} /></section><section className="panel fullPanel"><div className="panelHeader"><h2>Mensajes WhatsApp</h2></div><DataTable rows={whatsapp.slice(0, 12)} columns={[{ key: "templateName", label: "Plantilla" }, { key: "customer", label: "Cliente", render: (r) => r.customer?.fullName }, { key: "phoneTo", label: "Telefono" }, { key: "status", label: "Estado" }, { key: "sentAt", label: "Enviado", render: (r) => dateLabel(r.sentAt) }]} /></section></section>;
}

const RECORDING_LABELS: Record<string, string> = {
  bridge: "Puente asesor-cliente",
  outbound: "Voz DIANA",
  "inbound-raw": "Cliente (crudo)",
  "inbound-fed": "Cliente (filtrado)"
};
const RECORDING_ORDER = ["bridge", "outbound", "inbound-raw", "inbound-fed"];

function RecordingActions({ sessionId }: { sessionId: string }) {
  const [recordings, setRecordings] = React.useState<Array<{ kind: string; bytes: number }>>([]);
  const [loading, setLoading] = React.useState(true);

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    getJson<{ recordings?: Array<{ kind: string; bytes: number }> }>(`/voice/sessions/${sessionId}/recordings`, { recordings: [] })
      .then((result) => { if (active) setRecordings(result?.recordings ?? []); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [sessionId]);

  const sorted = [...recordings].sort((a, b) => RECORDING_ORDER.indexOf(a.kind) - RECORDING_ORDER.indexOf(b.kind));
  // JWT por query: los <a download> no pueden mandar el header Authorization.
  const linkToken = encodeURIComponent(authHeaders().authorization?.replace(/^Bearer /, "") ?? "");
  const audioUrl = (kind: string, format: "wav" | "mp3") => `${apiBase}/voice/sessions/${sessionId}/recording?kind=${kind}&format=${format}&token=${linkToken}`;

  return (
    <section className="detailBlock">
      <h2>Grabaciones y transcripcion</h2>
      {loading
        ? <p className="muted">Buscando grabaciones...</p>
        : sorted.length === 0
          ? <p className="muted">Aun no hay grabacion de audio para esta sesion.</p>
          : <div className="recordingList">
              {sorted.map((rec) => (
                <div key={rec.kind} className="recordingRow">
                  <span>{RECORDING_LABELS[rec.kind] ?? rec.kind}</span>
                  <div className="recordingActions">
                    <a className="ghostButton" href={audioUrl(rec.kind, "wav")} download><Download size={14} /> WAV</a>
                    <a className="ghostButton" href={audioUrl(rec.kind, "mp3")} download><Download size={14} /> MP3</a>
                  </div>
                </div>
              ))}
            </div>}
      <div className="recordingActions transcriptActions">
        <a className="ghostButton" href={`${apiBase}/voice/sessions/${sessionId}/transcript?format=txt&token=${linkToken}`} download><FileText size={14} /> Descargar transcripcion</a>
      </div>
    </section>
  );
}

// Fase 4: timeline consolidado del cliente (un solo stream cronológico).
type TlEvent = { type: string; at: string; title: string; detail: string | null; actor: string | null; refId: string };

const TL_ICONS: Record<string, typeof Phone> = {
  call: Phone,
  call_attempt: Phone,
  promise: Wallet,
  promise_fulfilled: CheckCircle2,
  promise_broken: AlertTriangle,
  whatsapp: MessageSquare,
  whatsapp_in: MessageSquare,
  escalation: Headphones,
  note: FileText,
  status_change: Activity
};

function CustomerTimeline({ customerId }: { customerId: string }) {
  const [events, setEvents] = React.useState<TlEvent[] | null>(null);
  const [noteText, setNoteText] = React.useState("");
  const [saving, setSaving] = React.useState(false);

  const load = React.useCallback(() => {
    getJson<{ events: TlEvent[] } | null>(`/customers/${customerId}/timeline`, null).then((data) => {
      setEvents(data?.events ?? []);
    });
  }, [customerId]);
  React.useEffect(() => { setEvents(null); load(); }, [load]);

  async function addNote() {
    if (!noteText.trim()) return;
    setSaving(true);
    const result = await postJson<any>(`/customers/${customerId}/notes`, { body: noteText.trim() }, null);
    setSaving(false);
    if (result && !result.error) { setNoteText(""); load(); }
  }

  const replied = (events ?? []).some((e) => e.type === "whatsapp_in");

  return (
    <section className="detailBlock">
      <h2>Historial de gestión {replied && <span className="pill stage1">Respondió por WhatsApp</span>}</h2>
      <div className="tlNoteForm">
        <input value={noteText} placeholder="Agregar nota de gestión..." onChange={(e) => setNoteText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") addNote(); }} />
        <button className="ghostButton" type="button" disabled={saving || !noteText.trim()} onClick={addNote}><Plus size={14} /> Nota</button>
      </div>
      {events === null ? (
        <p className="muted">Cargando historial...</p>
      ) : events.length === 0 ? (
        <p className="muted">Sin eventos de gestión todavía.</p>
      ) : (
        <div className="tlList">
          {events.slice(0, 50).map((e) => {
            const Icon = TL_ICONS[e.type] ?? Activity;
            return (
              <article key={`${e.type}-${e.refId}-${e.at}`} className={`tlItem tl-${e.type}`}>
                <span className="tlIcon"><Icon size={14} /></span>
                <div>
                  <strong>{e.title}</strong>
                  {e.detail && <p>{e.detail}</p>}
                  <small className="muted">{dateTimeLabel(e.at)}{e.actor ? ` · ${e.actor}` : ""}</small>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

// Fase 5: ficha central del cliente — Identidad / Financiamiento / Cobranza /
// Comunicaciones + timeline, como página propia (/clientes/:id).
function FichaField({ label, value }: { label: string; value: React.ReactNode }) {
  if (value === undefined || value === null || value === "") return null;
  return <div className="fichaField"><small className="muted">{label}</small><strong>{value}</strong></div>;
}

function CustomerFichaView({ customerId, onBack, compact = false }: { customerId: string; onBack: () => void; compact?: boolean }) {
  const [customer, setCustomer] = React.useState<Row | null>(null);
  const [notFound, setNotFound] = React.useState(false);
  const [calling, setCalling] = React.useState(false);
  const [callMsg, setCallMsg] = React.useState<{ ok: boolean; text: string } | null>(null);

  React.useEffect(() => {
    setCustomer(null);
    setNotFound(false);
    getJson<Row | null>(`/customers/${customerId}`, null).then((data) => {
      if (data && (data as any).id) setCustomer(data);
      else setNotFound(true);
    });
  }, [customerId]);

  async function callWithDiana() {
    if (!customer) return;
    setCalling(true);
    setCallMsg(null);
    const result = await postJson<any>("/voice/calls/originate", { customerId }, null);
    setCalling(false);
    if (result?.error || !result?.session?.id) {
      setCallMsg({ ok: false, text: result?.message ?? "No se pudo iniciar la llamada." });
      return;
    }
    setCallMsg({ ok: true, text: "DIANA está llamando al cliente." });
  }

  // En modo compact (screen-pop del operador) la ficha se incrusta dentro de
  // otra vista: sin <main> propio.
  const Wrap = compact ? React.Fragment : (props: { children: React.ReactNode }) => <main className="content">{props.children}</main>;

  if (notFound) {
    return <Wrap><section className="panel fullPanel"><div className="panelHeader"><h2>Cliente no encontrado</h2>{!compact && <button className="ghostButton" type="button" onClick={onBack}>Volver</button>}</div></section></Wrap>;
  }
  if (!customer) {
    return <Wrap><section className="panel fullPanel"><p className="muted">Cargando ficha...</p></section></Wrap>;
  }

  const blocked = Boolean(customer.doNotCall || customer.askedIfRobot);
  return (
    <Wrap>
      <section className="panel fullPanel">
        <div className="panelHeader">
          <div>
            <h2>{customer.fullName}</h2>
            <p className="muted">
              <span className={`pill stage${customer.delinquencyStage}`}>Tramo {customer.delinquencyStage}</span>{" "}
              <span className="pill stage2">{statusLabel(customer.collectionStatus)}</span>
              {blocked && <> <span className="pill stage4">No llamar</span></>}
            </p>
          </div>
          {!compact && (
            <div style={{ display: "flex", gap: 8 }}>
              <button className="primaryButton" type="button" onClick={callWithDiana} disabled={calling || blocked}>
                <Phone size={15} /> {calling ? "Llamando..." : "Llamar con DIANA"}
              </button>
              <button className="ghostButton" type="button" onClick={onBack}>Volver</button>
            </div>
          )}
        </div>
        {callMsg && <p className={callMsg.ok ? "formMessage ok" : "formMessage bad"}>{callMsg.text}</p>}

        <div className="fichaGrid">
          <section className="fichaBlock">
            <h3>Identidad</h3>
            <FichaField label="DNI" value={customer.dni} />
            <FichaField label="Teléfono" value={customer.phonePrimary} />
            <FichaField label="Teléfono 2" value={customer.phoneSecondary} />
            <FichaField label="WhatsApp" value={customer.phoneWhatsapp} />
            <FichaField label="Vehículo" value={customer.vehicleModel} />
            <FichaField label="Código externo" value={customer.externalId} />
          </section>
          <section className="fichaBlock">
            <h3>Financiamiento</h3>
            <FichaField label="ID financiamiento" value={customer.financingId ?? "—"} />
            <FichaField label="Desembolso" value={customer.disbursementDate ? dateLabel(customer.disbursementDate) : "—"} />
            <FichaField label="Monto financiado" value={customer.totalFinancedAmount ? money(customer.totalFinancedAmount) : "—"} />
            <FichaField label="Cuotas pagadas" value={customer.installmentsTotal ? `${customer.installmentsPaid ?? 0} de ${customer.installmentsTotal}` : "—"} />
            <FichaField label="Cuota semanal" value={money(customer.weeklyInstallmentAmount)} />
          </section>
          <section className="fichaBlock">
            <h3>Cobranza</h3>
            <FichaField label="Deuda vencida" value={money(customer.totalOverdueAmount)} />
            <FichaField label="Cuotas en mora" value={customer.currentOverdueInstallments} />
            <FichaField label="Último pago" value={customer.lastPaymentDate ? dateLabel(customer.lastPaymentDate) : "—"} />
            <FichaField label="Último compromiso" value={customer.lastPromiseDate ? dateLabel(customer.lastPromiseDate) : "—"} />
            <FichaField label="Próximo compromiso" value={customer.nextPromiseDate ? dateLabel(customer.nextPromiseDate) : "—"} />
            <FichaField label="Promesas incumplidas" value={customer.brokenPromisesCount} />
            <FichaField label="Última llamada" value={customer.lastCallAt ? dateTimeLabel(customer.lastCallAt) : "—"} />
            <FichaField label="Próxima acción" value={statusLabel(customer.nextAction)} />
          </section>
        </div>

        <CustomerTimeline customerId={customerId} />
      </section>
    </Wrap>
  );
}

function DetailDrawer({ title, data, onClose }: { title: string; data: any; onClose: () => void }) {
  if (!data) return null;
  // Fila de cliente: tiene DNI + tramo (las llamadas/promesas no).
  const isCustomer = Boolean(data.dni && data.delinquencyStage !== undefined && data.turns === undefined);
  const sessionId: string | null = (data.turns !== undefined || data.direction !== undefined || data.channelId !== undefined) && data.id ? data.id : (data.sessionId ?? null);
  const transcript = data.transcript ?? data.call?.transcript;
  const aiSummary = data.summary ?? data.call?.summary;
  const summaryItems = [
    ["Cliente", data.fullName ?? data.customer?.fullName ?? data.call?.customer?.fullName],
    ["DNI", data.dni],
    ["Codigo", data.code ?? data.externalId],
    ["Financiamiento", data.financingId],
    ["Correo", data.email],
    ["Telefono", data.phonePrimary],
    ["Cuotas en mora", data.overdueInstallments ?? data.currentOverdueInstallments],
    ["Ultimo pago", data.lastPaymentDate ? dateLabel(data.lastPaymentDate) : undefined],
    ["Proximo compromiso", data.nextPromiseDate ? dateLabel(data.nextPromiseDate) : undefined],
    ["Resultado", data.callResult ?? data.status ?? data.collectionStatus],
    ["Intencion", data.detectedIntent ?? data.reason],
    ["Perfil", data.detectedProfile ?? data.priority],
    ["Monto", data.totalOverdueAmount ? money(data.totalOverdueAmount) : data.totalDebt ? money(data.totalDebt) : data.amount ? money(data.amount) : undefined],
    ["Fecha acordada", data.promisedDate ? dateLabel(data.promisedDate) : undefined],
    ["Fecha maxima", data.maxPaymentDate ? dateLabel(data.maxPaymentDate) : undefined],
    ["Trace", data.debugTraceId ?? data.traceId]
  ].filter((item) => item[1]);
  return (
    <aside className="drawer">
      <div className="drawerHeader"><h2>{title}</h2><button onClick={onClose} type="button">Cerrar</button></div>
      <div className="detailSummary">{summaryItems.map(([label, value]) => <div key={label}><strong>{label}</strong><span>{String(value)}</span></div>)}</div>
      {aiSummary && <section className="detailBlock"><h2>Resumen IA</h2><p>{aiSummary}</p></section>}
      {transcript && <section className="detailBlock"><h2>Conversacion</h2><p>{transcript}</p></section>}
      {isCustomer && <CustomerTimeline customerId={data.id} />}
      {sessionId && <RecordingActions sessionId={sessionId} />}
    </aside>
  );
}

function LoginView({ onLogin }: { onLogin: (session: Session) => void }) {
  const [email, setEmail] = React.useState("admin@globalgo.local");
  const [password, setPassword] = React.useState("admin123");
  const [error, setError] = React.useState("");
  const [loading, setLoading] = React.useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError("");
    const session = await postJson<Session | null>("/auth/login", { email, password }, null);
    setLoading(false);
    if (!session?.token) {
      setError("Credenciales invalidas o API no disponible.");
      return;
    }
    localStorage.setItem("diana-session", JSON.stringify(session));
    onLogin(session);
  }

  return (
    <main className="loginShell">
      <section className="loginPanel">
        <div className="brand loginBrand"><span className="mk"><img src={logo} alt="Global Go" /></span><div><strong>DIANA</strong><small>Global Go</small></div></div>
        <h1>Dashboard de cobranza</h1>
        <p className="muted">Gestión operativa de clientes, llamadas, campañas y acuerdos.</p>
        <form onSubmit={submit} className="loginForm">
          <label>Email<input value={email} onChange={(event) => setEmail(event.target.value)} /></label>
          <label>Password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
          {error && <p className="loginError">{error}</p>}
          <button className="primaryButton" type="submit" disabled={loading}>{loading ? "Ingresando" : "Ingresar"}</button>
        </form>
        <p className="muted">Demo: admin@globalgo.local / admin123</p>
      </section>
    </main>
  );
}

// Selector de voz: elige proveedor (voz-a-voz OpenAI o texto->ElevenLabs) y la
// voz concreta. Aplica a las llamadas NUEVAS (se resuelve al iniciar la sesion).
type VoiceSettings = {
  tts: "openai" | "elevenlabs";
  openaiVoice: string;
  openaiVoiceId: string | null;
  elevenVoiceId: string;
  elevenModel: string;
  speed: number;
};
type VoiceOptions = { tts: string[]; openaiVoices: string[]; elevenlabsConfigured: boolean };

function VoiceSettingsView({ session }: { session: Session | null }) {
  const canEdit = session?.user.role === "ADMIN" || session?.user.role === "SUPERVISOR";
  const [settings, setSettings] = React.useState<VoiceSettings | null>(null);
  const [options, setOptions] = React.useState<VoiceOptions | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [message, setMessage] = React.useState<{ ok: boolean; text: string } | null>(null);

  React.useEffect(() => {
    getJson<{ settings: VoiceSettings; options: VoiceOptions } | null>("/voice/settings", null).then((data) => {
      if (data && (data as any).settings) {
        setSettings((data as any).settings);
        setOptions((data as any).options);
      }
    });
  }, []);

  function set<K extends keyof VoiceSettings>(key: K, value: VoiceSettings[K]) {
    setSettings((prev) => (prev ? { ...prev, [key]: value } : prev));
    setMessage(null);
  }

  async function save() {
    if (!settings) return;
    setSaving(true);
    setMessage(null);
    const result = await putJson<any>("/voice/settings", settings, null);
    setSaving(false);
    if (result?.error) {
      setMessage({ ok: false, text: result.status === 403 ? "Solo un administrador puede cambiar la voz." : (result.message ?? "No se pudo guardar.") });
      return;
    }
    if (result?.settings) setSettings(result.settings);
    setMessage({ ok: true, text: "Voz guardada. Aplica a las llamadas nuevas." });
  }

  if (!settings || !options) {
    return (
      <main className="content">
        <section className="panel fullPanel"><div className="panelHeader"><h2>Voz del agente</h2></div><p className="muted">Cargando configuracion de voz...</p></section>
      </main>
    );
  }

  const elevenDisabled = !options.elevenlabsConfigured;

  return (
    <main className="content">
      <section className="panel fullPanel">
        <div className="panelHeader">
          <div><h2>Voz del agente</h2><p className="muted">Elige el proveedor y la voz. Se aplica a las llamadas nuevas.</p></div>
          <Mic size={18} />
        </div>
        <div className="formGrid">
          <label>Proveedor de voz
            <select value={settings.tts} disabled={!canEdit} onChange={(e) => set("tts", e.target.value as VoiceSettings["tts"])}>
              <option value="openai">OpenAI (voz-a-voz nativa)</option>
              <option value="elevenlabs" disabled={elevenDisabled}>ElevenLabs {elevenDisabled ? "(sin API key)" : "(texto -> voz custom)"}</option>
            </select>
          </label>
          <label>Velocidad ({settings.speed.toFixed(2)}x)
            <input type="range" min={0.25} max={1.5} step={0.05} value={settings.speed} disabled={!canEdit} onChange={(e) => set("speed", Number(e.target.value))} />
          </label>
        </div>

        {settings.tts === "openai" ? (
          <div className="formGrid">
            <label>Voz OpenAI
              <select value={settings.openaiVoiceId ? "__custom__" : settings.openaiVoice} disabled={!canEdit} onChange={(e) => { if (e.target.value === "__custom__") { set("openaiVoiceId", ""); } else { set("openaiVoiceId", null); set("openaiVoice", e.target.value); } }}>
                {options.openaiVoices.map((v) => <option key={v} value={v}>{v}</option>)}
                <option value="__custom__">Voz custom por ID...</option>
              </select>
            </label>
            {settings.openaiVoiceId !== null && (
              <label>ID de voz custom
                <input value={settings.openaiVoiceId} disabled={!canEdit} placeholder="voice id" onChange={(e) => set("openaiVoiceId", e.target.value)} />
              </label>
            )}
          </div>
        ) : (
          <div className="formGrid">
            <label>Voz ElevenLabs (voice_id)
              <input value={settings.elevenVoiceId} disabled={!canEdit} placeholder="voice_id de ElevenLabs" onChange={(e) => set("elevenVoiceId", e.target.value)} />
            </label>
            <label>Modelo ElevenLabs
              <input value={settings.elevenModel} disabled={!canEdit} placeholder="eleven_flash_v2_5" onChange={(e) => set("elevenModel", e.target.value)} />
            </label>
          </div>
        )}

        <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 16 }}>
          <button className="primaryButton" type="button" onClick={save} disabled={!canEdit || saving}>
            <Save size={16} /> {saving ? "Guardando..." : "Guardar voz"}
          </button>
          {!canEdit && <span className="muted">Solo ADMIN o SUPERVISOR pueden cambiar la voz.</span>}
          {message && <span className={message.ok ? "pill stage1" : "pill stage4"}>{message.text}</span>}
        </div>
      </section>
    </main>
  );
}

// --- Operadores del call center (multioperador) -------------------------------
type Operator = {
  id: string;
  name: string;
  email: string;
  active: boolean;
  phoneNumber: string | null;
  agentActive: boolean;
  presence: "READY" | "PAUSED" | "LOGGED_OUT";
  pauseReason: string | null;
  since: string | null;
};

function presencePill(state: Operator["presence"]) {
  if (state === "READY") return <span className="pill stage1">Conectado</span>;
  if (state === "PAUSED") return <span className="pill stage3">En pausa</span>;
  return <span className="pill stage4">Desconectado</span>;
}

// Vista de administracion (solo ADMIN): alta y gestion de operadores.
function OperatorsView() {
  const [operators, setOperators] = React.useState<Operator[]>([]);
  const [form, setForm] = React.useState({ name: "", email: "", password: "", phoneNumber: "" });
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<{ ok: boolean; text: string } | null>(null);

  async function load() {
    const data = await getJson<Operator[]>("/operators", []);
    setOperators(Array.isArray(data) ? data : []);
  }
  React.useEffect(() => { load(); }, []);

  async function create() {
    if (!form.name || !form.email || !form.password || !form.phoneNumber) {
      setMessage({ ok: false, text: "Completa nombre, email, contraseña y teléfono." });
      return;
    }
    setBusy(true);
    setMessage(null);
    const result = await postJson<any>("/operators", form, null);
    setBusy(false);
    if (result?.error) {
      setMessage({ ok: false, text: result.message ?? "No se pudo crear el operador." });
      return;
    }
    setForm({ name: "", email: "", password: "", phoneNumber: "" });
    setMessage({ ok: true, text: "Operador creado." });
    load();
  }

  async function toggleActive(op: Operator) {
    const result = await patchJson<any>(`/operators/${op.id}`, { active: !op.active }, null);
    if (result && !result.error) load();
  }

  return (
    <main className="content">
      <section className="panel fullPanel">
        <div className="panelHeader"><div><h2>Operadores</h2><p className="muted">Crea usuarios operador con su teléfono. Cada uno recibe llamadas de la cola cuando se conecta.</p></div><UserCheck size={18} /></div>
        <div className="formGrid">
          <label>Nombre<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Nombre del operador" /></label>
          <label>Email<input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="operador@globalgo.local" /></label>
          <label>Contraseña<input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder="mínimo 6 caracteres" /></label>
          <label>Teléfono<input value={form.phoneNumber} onChange={(e) => setForm({ ...form, phoneNumber: e.target.value })} placeholder="51999888777" /></label>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 12 }}>
          <button className="primaryButton" type="button" onClick={create} disabled={busy}><Plus size={16} /> {busy ? "Creando..." : "Crear operador"}</button>
          {message && <span className={message.ok ? "pill stage1" : "pill stage4"}>{message.text}</span>}
        </div>
      </section>

      <section className="panel fullPanel tablePanel">
        <div className="panelHeader"><h2>Operadores registrados</h2><button className="ghostButton" type="button" onClick={load}><RefreshCw size={15} /> Refrescar</button></div>
        <table className="dataTable">
          <thead><tr><th>Nombre</th><th>Email</th><th>Teléfono</th><th>Estado</th><th>Cuenta</th><th></th></tr></thead>
          <tbody>
            {operators.length === 0 && <tr><td colSpan={6} className="muted">Aún no hay operadores. Crea el primero arriba.</td></tr>}
            {operators.map((op) => (
              <tr key={op.id}>
                <td>{op.name}</td>
                <td>{op.email}</td>
                <td>{op.phoneNumber ?? "—"}</td>
                <td>{presencePill(op.presence)}</td>
                <td>{op.active ? <span className="pill stage1">Activa</span> : <span className="pill stage4">Inactiva</span>}</td>
                <td><button className="ghostButton" type="button" onClick={() => toggleActive(op)}>{op.active ? "Desactivar" : "Activar"}</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}

// Vista del propio operador (rol OPERADOR): conectar/pausar/desconectar de la cola.
type AgentActiveCall = { sessionId: string; connectedAt: string; customerId: string | null; customerName: string | null };

function AgentMeView() {
  const [me, setMe] = React.useState<(Operator & { activeCall?: AgentActiveCall | null }) | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [note, setNote] = React.useState<string>("");

  async function load() {
    const data = await getJson<any>("/agents/me", null);
    if (data && !data.error) setMe(data);
  }
  // Fase 6 screen-pop: sondear cada 4s; cuando la cola le asigna una llamada,
  // la ficha del cliente aparece sola en pantalla.
  React.useEffect(() => {
    load();
    const timer = window.setInterval(load, 4000);
    return () => window.clearInterval(timer);
  }, []);

  async function setState(state: "READY" | "PAUSED" | "LOGGED_OUT") {
    setBusy(true);
    const result = await postJson<any>("/agents/me/presence", { state }, null);
    setBusy(false);
    if (result?.error) { setNote(result.message ?? "No se pudo cambiar el estado."); return; }
    setNote(result?.ami ? `Cola: ${result.ami}` : "");
    load();
  }

  return (
    <main className="content">
      <section className="panel fullPanel">
        <div className="panelHeader"><div><h2>Mi central</h2><p className="muted">Conéctate para recibir las llamadas que reparte la cola.</p></div><Headphones size={18} /></div>
        {!me ? (
          <p className="muted">Tu usuario no tiene teléfono de operador configurado. Pídele al administrador que te dé de alta.</p>
        ) : (
          <>
            <div className="formGrid">
              <label>Estado actual<div style={{ paddingTop: 6 }}>{presencePill(me.presence)}</div></label>
              <label>Tu teléfono<input value={me.phoneNumber ?? "—"} readOnly /></label>
            </div>
            <div style={{ display: "flex", gap: 10, marginTop: 16, flexWrap: "wrap" }}>
              <button className="primaryButton" type="button" disabled={busy || me.presence === "READY"} onClick={() => setState("READY")}><PlayCircle size={16} /> Conectarme</button>
              <button className="ghostButton" type="button" disabled={busy || me.presence !== "READY"} onClick={() => setState("PAUSED")}><Clock size={16} /> Pausa</button>
              <button className="ghostButton" type="button" disabled={busy || me.presence === "LOGGED_OUT"} onClick={() => setState("LOGGED_OUT")}><X size={16} /> Desconectarme</button>
            </div>
            {note && <p className="muted" style={{ marginTop: 12 }}>{note}</p>}
          </>
        )}
      </section>

      {/* Fase 6: screen-pop — llamada en curso asignada por la cola */}
      {me?.activeCall && (
        <section className="panel fullPanel screenPop">
          <div className="panelHeader">
            <div>
              <h2><Phone size={16} /> Llamada en curso{me.activeCall.customerName ? ` · ${me.activeCall.customerName}` : ""}</h2>
              <p className="muted">Conectada {dateTimeLabel(me.activeCall.connectedAt)} · la información del cliente está abajo.</p>
            </div>
            <span className="pill stage1">EN LLAMADA</span>
          </div>
          {me.activeCall.customerId
            ? <CustomerFichaView customerId={me.activeCall.customerId} onBack={() => undefined} compact />
            : <p className="muted">Cliente no identificado para esta llamada.</p>}
        </section>
      )}
    </main>
  );
}

// --- Usuarios del sistema (register por admin, cualquier rol) + auditoría ----
type SysUser = { id: string; name: string; email: string; role: string; active: boolean; createdAt?: string };
type AuditEntry = { id: string; action: string; entityType: string; entityId: string; createdAt: string; ipAddress?: string | null; user?: { name: string; email: string } | null };

const ROLE_OPTIONS = ["ADMIN", "SUPERVISOR", "COBRANZA", "QA", "SOLO_LECTURA", "OPERADOR"];
const AUDIT_ACTION_LABELS: Record<string, string> = {
  "auth.login": "Inició sesión",
  "auth.login_failed": "Intento de acceso fallido",
  "user.create": "Creó usuario",
  "user.update": "Modificó usuario",
  "operator.create": "Creó operador",
  "operator.update": "Modificó operador",
  "customer.create": "Creó cliente",
  "customer.update": "Modificó cliente",
  "customer.import": "Importó clientes",
  "promise.fulfilled": "Marcó promesa cumplida",
  "promise.broken": "Marcó promesa incumplida",
  "escalation.status": "Cambió estado de derivación",
  "voice.settings": "Cambió la voz del agente",
  "voice.originate": "Originó llamada",
  "callcenter.dispatch": "Lanzó campaña de call center",
  "agent.presence": "Cambió su presencia"
};

type ApiKeyRow = { id: string; name: string; prefix: string; active: boolean; lastUsedAt?: string | null; createdAt?: string };

function UsersView() {
  const [users, setUsers] = React.useState<SysUser[]>([]);
  const [audit, setAudit] = React.useState<AuditEntry[]>([]);
  const [form, setForm] = React.useState({ name: "", email: "", password: "", role: "COBRANZA", phoneNumber: "" });
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<{ ok: boolean; text: string } | null>(null);
  // Voice API keys (espacio /v1 estilo Retell)
  const [apiKeys, setApiKeys] = React.useState<ApiKeyRow[]>([]);
  const [keyName, setKeyName] = React.useState("");
  const [newToken, setNewToken] = React.useState<string | null>(null);

  async function load() {
    const [u, a, k] = await Promise.all([
      getJson<SysUser[]>("/users", []),
      getJson<{ entries: AuditEntry[] }>("/audit?limit=30", { entries: [] }),
      getJson<ApiKeyRow[]>("/apikeys", [])
    ]);
    setUsers(Array.isArray(u) ? u : []);
    setAudit(a?.entries ?? []);
    setApiKeys(Array.isArray(k) ? k : []);
  }
  React.useEffect(() => { load(); }, []);

  async function createKey() {
    if (!keyName.trim()) return;
    const result = await postJson<any>("/apikeys", { name: keyName.trim() }, null);
    if (result?.token) {
      setNewToken(result.token);
      setKeyName("");
      load();
    }
  }
  async function revokeKey(id: string) {
    try {
      await fetch(`${apiBase}/apikeys/${id}`, { method: "DELETE", headers: authHeaders() });
    } catch { /* mejor esfuerzo */ }
    load();
  }

  async function create() {
    if (!form.name || !form.email || !form.password) { setMessage({ ok: false, text: "Completa nombre, email y contraseña." }); return; }
    if (form.role === "OPERADOR" && !form.phoneNumber) { setMessage({ ok: false, text: "Un operador necesita teléfono." }); return; }
    setBusy(true);
    setMessage(null);
    const payload: Record<string, unknown> = { name: form.name, email: form.email, password: form.password, role: form.role };
    if (form.role === "OPERADOR") payload.phoneNumber = form.phoneNumber;
    const result = await postJson<any>("/users", payload, null);
    setBusy(false);
    if (result?.error || !result?.id) { setMessage({ ok: false, text: result?.message ?? "No se pudo crear." }); return; }
    setForm({ name: "", email: "", password: "", role: "COBRANZA", phoneNumber: "" });
    setMessage({ ok: true, text: "Usuario creado." });
    load();
  }

  async function toggleActive(u: SysUser) {
    const result = await patchJson<any>(`/users/${u.id}`, { active: !u.active }, null);
    if (result && !result.error) load();
    else setMessage({ ok: false, text: result?.message ?? "No se pudo actualizar." });
  }

  return (
    <main className="content">
      <section className="panel fullPanel">
        <div className="panelHeader"><div><h2>Usuarios del sistema</h2><p className="muted">Crea cuentas con su rol. Los operadores del call center también pueden crearse aquí (con teléfono).</p></div><ShieldCheck size={18} /></div>
        <div className="formGrid">
          <label>Nombre<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Nombre completo" /></label>
          <label>Email<input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="usuario@globalgo.local" /></label>
          <label>Contraseña<input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder="mínimo 6 caracteres" /></label>
          <label>Rol
            <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              {ROLE_OPTIONS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </label>
          {form.role === "OPERADOR" && (
            <label>Teléfono del operador<input value={form.phoneNumber} onChange={(e) => setForm({ ...form, phoneNumber: e.target.value })} placeholder="51999888777" /></label>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 12 }}>
          <button className="primaryButton" type="button" onClick={create} disabled={busy}><Plus size={16} /> {busy ? "Creando..." : "Crear usuario"}</button>
          {message && <span className={message.ok ? "pill stage1" : "pill stage4"}>{message.text}</span>}
        </div>
      </section>

      <section className="panel fullPanel tablePanel">
        <div className="panelHeader"><h2>Cuentas</h2><button className="ghostButton" type="button" onClick={load}><RefreshCw size={15} /> Refrescar</button></div>
        <div className="tableScroll">
          <table>
            <thead><tr><th>Nombre</th><th>Email</th><th>Rol</th><th>Estado</th><th></th></tr></thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td><strong>{u.name}</strong></td>
                  <td>{u.email}</td>
                  <td><span className="pill stage2">{u.role}</span></td>
                  <td>{u.active ? <span className="pill stage1">Activa</span> : <span className="pill stage4">Inactiva</span>}</td>
                  <td><button className="ghostButton" type="button" onClick={() => toggleActive(u)}>{u.active ? "Desactivar" : "Activar"}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel fullPanel tablePanel">
        <div className="panelHeader"><div><h2>API keys (Voice API)</h2><p className="muted">Acceso al espacio /v1 (agentes de voz por API, estilo Retell). El token se muestra una sola vez.</p></div><ShieldCheck size={18} /></div>
        <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
          <input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="Nombre de la integración (ej. CRM ventas)" style={{ flex: 1, minWidth: 220 }} />
          <button className="primaryButton" type="button" onClick={createKey} disabled={!keyName.trim()}><Plus size={15} /> Crear key</button>
        </div>
        {newToken && (
          <p className="formMessage ok" style={{ wordBreak: "break-all" }}>
            Copia este token ahora (no se volverá a mostrar): <code>{newToken}</code>
            <button className="ghostButton" type="button" style={{ marginLeft: 8 }} onClick={() => setNewToken(null)}>Listo</button>
          </p>
        )}
        <div className="tableScroll">
          <table>
            <thead><tr><th>Nombre</th><th>Prefijo</th><th>Último uso</th><th>Estado</th><th></th></tr></thead>
            <tbody>
              {apiKeys.length === 0 && <tr><td colSpan={5} className="muted">Sin API keys. Crea la primera para usar el Voice API.</td></tr>}
              {apiKeys.map((k) => (
                <tr key={k.id}>
                  <td><strong>{k.name}</strong></td>
                  <td><code>{k.prefix}…</code></td>
                  <td className="muted">{k.lastUsedAt ? dateTimeLabel(k.lastUsedAt) : "nunca"}</td>
                  <td>{k.active ? <span className="pill stage1">Activa</span> : <span className="pill stage4">Revocada</span>}</td>
                  <td>{k.active && <button className="ghostButton" type="button" onClick={() => revokeKey(k.id)}>Revocar</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel fullPanel tablePanel">
        <div className="panelHeader"><div><h2>Actividad reciente</h2><p className="muted">Quién hizo qué (registro de auditoría)</p></div></div>
        <div className="tableScroll">
          <table>
            <thead><tr><th>Cuándo</th><th>Quién</th><th>Acción</th><th>Sobre</th><th>IP</th></tr></thead>
            <tbody>
              {audit.length === 0 && <tr><td colSpan={5} className="muted">Sin actividad registrada aún.</td></tr>}
              {audit.map((e) => (
                <tr key={e.id}>
                  <td>{dateTimeLabel(e.createdAt)}</td>
                  <td>{e.user ? e.user.name : <span className="muted">sistema</span>}</td>
                  <td>{AUDIT_ACTION_LABELS[e.action] ?? e.action}</td>
                  <td><span className="muted">{e.entityType}</span></td>
                  <td className="muted">{e.ipAddress ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}

function App() {
  const [session, setSession] = React.useState<Session | null>(() => {
    const raw = localStorage.getItem("diana-session");
    return raw ? JSON.parse(raw) as Session : null;
  });
  const fichaPathId = (path: string) => /^\/clientes\/([0-9a-f-]{36})$/.exec(path)?.[1] ?? null;
  const [view, setView] = React.useState<View>(() =>
    fichaPathId(window.location.pathname) ? "customers" : pathToView(window.location.pathname) ?? "dashboard"
  );
  // Fase 5: ficha central del cliente (/clientes/:id) dentro de la vista customers.
  const [fichaId, setFichaId] = React.useState<string | null>(() => fichaPathId(window.location.pathname));
  const [summary, setSummary] = React.useState<Summary>({});
  // Rutas reales: la URL refleja la vista, y Atras/Adelante del navegador funcionan.
  React.useEffect(() => {
    const path = view === "customers" && fichaId ? `/clientes/${fichaId}` : viewPaths[view] ?? "/";
    if (window.location.pathname !== path) window.history.pushState({}, "", path);
  }, [view, fichaId]);
  React.useEffect(() => {
    const onPop = () => {
      const id = fichaPathId(window.location.pathname);
      setFichaId(id);
      setView(id ? "customers" : pathToView(window.location.pathname) ?? "dashboard");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  // Si el rol no puede ver la vista actual (p.ej. un OPERADOR entra en "customers"),
  // lo llevamos a la primera vista permitida (para el operador, "Mi central").
  React.useEffect(() => {
    const nav = visibleNavItems(session?.user.role);
    if (session && nav.length && !nav.some((n) => n.view === view)) setView(nav[0].view);
  }, [session, view]);
  const [customers, setCustomers] = React.useState<Row[]>([]);
  const [campaigns, setCampaigns] = React.useState<Row[]>([]);
  const [calls, setCalls] = React.useState<Row[]>([]);
  const [promises, setPromises] = React.useState<Row[]>([]);
  const [escalations, setEscalations] = React.useState<Row[]>([]);
  const [reviews, setReviews] = React.useState<Row[]>([]);
  const [logs, setLogs] = React.useState<Row[]>([]);
  const [outbox, setOutbox] = React.useState<Row[]>([]);
  const [holidays, setHolidays] = React.useState<Row[]>([]);
  const [whatsapp, setWhatsapp] = React.useState<Row[]>([]);
  const [voiceConfig, setVoiceConfig] = React.useState<Row>({});
  const [integrations, setIntegrations] = React.useState<any>(null);
  const [dialerQueue, setDialerQueue] = React.useState<any>({ rows: [], statusCounts: [] });
  const [dialerActionResult, setDialerActionResult] = React.useState<any>(null);
  const [runningCampaignId, setRunningCampaignId] = React.useState("");
  const [voiceSessions, setVoiceSessions] = React.useState<Row[]>([]);
  const [roles, setRoles] = React.useState<any>({});
  const [openAiStatus, setOpenAiStatus] = React.useState<any>(null);
  const [asteriskStatus, setAsteriskStatus] = React.useState<any>(null);
  const [scenarios, setScenarios] = React.useState<DemoScenario[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = React.useState("");
  const [selectedScenario, setSelectedScenario] = React.useState("payment_promise");
  const [demoResult, setDemoResult] = React.useState<any>(null);
  const [runningDemo, setRunningDemo] = React.useState(false);
  const [voiceText, setVoiceText] = React.useState("Puedo pagar manana por Yape.");
  const [voiceResult, setVoiceResult] = React.useState<any>(null);
  const [runningVoice, setRunningVoice] = React.useState(false);
  const [traceId, setTraceId] = React.useState("seed-trace-001");
  const [trace, setTrace] = React.useState<any>(null);
  const [selected, setSelected] = React.useState<any>(null);
  const [selectedCustomerIds, setSelectedCustomerIds] = React.useState<string[]>([]);

  async function refresh() {
    const [summaryData, customersData, campaignsData, dialerData, callsData, promisesData, escalationsData, reviewsData, logsData, outboxData, holidaysData, whatsappData, scenariosData, voiceConfigData, voiceSessionsData, rolesData, asteriskStatusData, integrationsData] = await Promise.all([
      getJson<Summary>("/dashboard/summary", {}),
      getJson<Row[]>("/customers", []),
      getJson<Row[]>("/campaigns", []),
      getJson<any>("/dialer/queue", { rows: [], statusCounts: [] }),
      getJson<Row[]>("/dashboard/calls", []),
      getJson<Row[]>("/promises", []),
      getJson<Row[]>("/escalations", []),
      getJson<Row[]>("/quality/reviews", []),
      getJson<Row[]>("/logs/system", []),
      getJson<Row[]>("/outbox", []),
      getJson<Row[]>("/settings/holidays", []),
      getJson<Row[]>("/whatsapp-messages", []),
      getJson<{ scenarios: DemoScenario[] }>("/demo/scenarios", { scenarios: [] }),
      getJson<Row>("/voice/config", {}),
      getJson<Row[]>("/voice/sessions", []),
      getJson<any>("/roles/permissions", {}),
      getJson<any>("/voice/asterisk/status", null),
      getJson<any>("/integrations/status", null)
    ]);
    setSummary(summaryData);
    setCustomers(customersData);
    setCampaigns(campaignsData);
    setDialerQueue(dialerData);
    setCalls(callsData);
    setPromises(promisesData);
    setEscalations(escalationsData);
    setReviews(reviewsData);
    setLogs(logsData);
    setOutbox(outboxData);
    setHolidays(holidaysData);
    setWhatsapp(whatsappData);
    setScenarios(scenariosData.scenarios);
    setVoiceConfig(voiceConfigData);
    setVoiceSessions(voiceSessionsData);
    setRoles(rolesData);
    setAsteriskStatus(asteriskStatusData);
    setIntegrations(integrationsData);
    if (!selectedCustomerId && customersData[0]) setSelectedCustomerId(customersData[0].id);
  }

  React.useEffect(() => { refresh(); }, []);
  React.useEffect(() => {
    if (view === "demo") setView("dialer");
  }, [view]);

  if (!session) return <LoginView onLogin={setSession} />;

  async function loadTrace() {
    setTrace(await getJson(`/debug/trace/${encodeURIComponent(traceId.trim())}`, null));
  }

  async function runDemo() {
    setRunningDemo(true);
    const result = await postJson<any>("/demo/run-scenario", { customerId: selectedCustomerId, campaignId: campaigns[0]?.id, scenario: selectedScenario }, null);
    setDemoResult(result);
    if (result?.traceId) setTraceId(result.traceId);
    await refresh();
    setRunningDemo(false);
  }

  async function runVoiceDemo() {
    setRunningVoice(true);
    const result = await postJson<any>("/voice/sessions/demo", { customerId: selectedCustomerId, text: voiceText }, null);
    setVoiceResult(result);
    if (result?.turn?.sessionId) setTraceId(result.turn.sessionId);
    await refresh();
    setRunningVoice(false);
  }

  async function runRealCall() {
    setRunningVoice(true);
    const result = await postJson<any>("/voice/calls/originate", { customerId: selectedCustomerId }, null);
    setVoiceResult(result);
    await refresh();
    setRunningVoice(false);
  }

  async function runCampaignNext(campaignId: string) {
    setRunningCampaignId(campaignId);
    const result = await postJson<any>(`/campaigns/${campaignId}/dial-next`, {}, null);
    setDialerActionResult(result);
    await refresh();
    setRunningCampaignId("");
  }

  async function runCampaignBatch(campaignId: string, limit: number) {
    setRunningCampaignId(campaignId);
    const result = await postJson<any>(`/campaigns/${campaignId}/dial-batch`, { limit }, null);
    setDialerActionResult(result);
    await refresh();
    setRunningCampaignId("");
  }

  async function checkOpenAi() {
    setOpenAiStatus(await getJson<any>("/voice/openai/status", null));
  }

  const title = navItems.find((item) => item.view === view)?.label ?? "Dashboard";
  const subtitle: Partial<Record<View, string>> = {
    dashboard: "Resumen de la operacion de cobranza",
    analytics: "KPIs en tiempo real: recuperado, contacto, promesas y cuelgues",
    customers: "Alta, seleccion y contacto de clientes",
    campaigns: "Grupos de clientes y reglas de llamada",
    dialer: "Ejecucion y seguimiento de llamadas",
    callcenter: "Campañas bulk, puenteo al operador y escucha en vivo",
    calls: "Resultados y conversaciones registradas",
    promises: "Acuerdos obtenidos durante las llamadas",
    escalations: "Casos que requieren gestion humana",
    scripts: "Bloques de guion editables con audio pre-renderizado",
    settings: "Canales e integraciones del sistema"
  };
  function logout() {
    localStorage.removeItem("diana-session");
    setSession(null);
  }

  return (
    <main className="appShell">
      <aside className="sidebar">
        <div className="brand"><span className="mk"><img src={logo} alt="Global Go" /></span><div><strong>DIANA</strong><small>Global Go</small></div></div>
        <nav>{visibleNavItems(session?.user.role).map((item) => { const Icon = item.icon; return <button key={item.view} className={view === item.view ? "active" : ""} onClick={() => { setView(item.view); setSelected(null); setFichaId(null); }} type="button"><Icon size={18} /> {item.label}</button>; })}</nav>
        <div className="sideFooter"><Headphones size={18} /><div><strong>Supervisor</strong><small>cola humana activa</small></div></div>
      </aside>
      <section className="content">
        <header className="topbar"><div><h1>{title}</h1><p>{subtitle[view] ?? "Gestion de cobranza DIANA"}{useStaticDemo ? " | demo estatica" : ""}</p></div><div className="topActions"><button className="iconButton" title="Refrescar" onClick={refresh}><Activity size={18} /></button><button className="iconButton alert" title="Alertas"><Bell size={18} /><span /></button><button className="userChip userButton" onClick={logout} type="button"><span>{session.user.name.slice(0, 2).toUpperCase()}</span><div><strong>{session.user.name}</strong><small>{session.user.role}</small></div><ChevronDown size={15} /></button></div></header>
        {view === "dashboard" && <DashboardView summary={summary} customers={customers} calls={calls} campaigns={campaigns} promises={promises} dialerQueue={dialerQueue} navigate={setView} />}
        {view === "analytics" && <AnalyticsView />}
        {view === "demo" && <DemoView customers={customers} campaigns={campaigns} scenarios={scenarios} selectedCustomerId={selectedCustomerId} setSelectedCustomerId={setSelectedCustomerId} selectedScenario={selectedScenario} setSelectedScenario={setSelectedScenario} runDemo={runDemo} demoResult={demoResult} running={runningDemo} />}
        {view === "voice" && <VoiceView customers={customers} voiceConfig={voiceConfig} voiceSessions={voiceSessions} roles={roles} openAiStatus={openAiStatus} selectedCustomerId={selectedCustomerId} setSelectedCustomerId={setSelectedCustomerId} voiceText={voiceText} setVoiceText={setVoiceText} runVoiceDemo={runVoiceDemo} runRealCall={runRealCall} checkOpenAi={checkOpenAi} voiceResult={voiceResult} running={runningVoice} select={setSelected} />}
        {view === "customers" && (fichaId
          ? <CustomerFichaView customerId={fichaId} onBack={() => setFichaId(null)} />
          : <CustomersView customers={customers} asteriskStatus={asteriskStatus} select={setSelected} refresh={refresh} setActiveCustomerId={setSelectedCustomerId} selectedCustomerIds={selectedCustomerIds} setSelectedCustomerIds={setSelectedCustomerIds} openCampaigns={() => setView("campaigns")} openFicha={setFichaId} />)}
        {view === "campaigns" && <CampaignsView campaigns={campaigns} customers={customers} selectedCustomerIds={selectedCustomerIds} setSelectedCustomerIds={setSelectedCustomerIds} select={setSelected} refresh={refresh} openOperation={() => setView("dialer")} />}
        {view === "dialer" && <DialerView campaigns={campaigns} dialerQueue={dialerQueue} actionResult={dialerActionResult} running={runningCampaignId} runNext={runCampaignNext} runBatch={runCampaignBatch} select={setSelected} />}
        {view === "voicecfg" && <VoiceSettingsView session={session} />}
        {view === "operators" && <OperatorsView />}
        {view === "users" && <UsersView />}
        {view === "agentme" && <AgentMeView />}
        {view === "callcenter" && <CallCenterView />}
        {view === "calls" && <CallsView calls={calls} select={setSelected} />}
        {view === "promises" && <PromisesView promises={promises} select={setSelected} refresh={refresh} />}
        {view === "escalations" && <EscalationsView escalations={escalations} select={setSelected} refresh={refresh} />}
        {view === "scripts" && <ScriptsView />}
        {view === "quality" && <QualityView reviews={reviews} calls={calls} select={setSelected} />}
        {view === "debug" && <DebugView traceId={traceId} setTraceId={setTraceId} trace={trace} loadTrace={loadTrace} logs={logs} outbox={outbox} />}
        {view === "settings" && <SettingsView holidays={holidays} whatsapp={whatsapp} integrations={integrations} />}
      </section>
      <DetailDrawer title="Detalle" data={selected} onClose={() => setSelected(null)} />
    </main>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
