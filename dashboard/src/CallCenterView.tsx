import React from "react";
import {
  Headphones,
  Megaphone,
  Phone,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Square,
  UserCheck,
  Users
} from "lucide-react";

const apiBase = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

type Customer = { id: string; fullName: string; totalOverdueAmount?: string | number; delinquencyStage?: number; phonePrimary?: string; doNotCall?: boolean; askedIfRobot?: boolean };
type Operator = { id: string; name: string; phoneNumber: string | null; presence?: string; agentActive?: boolean };
type DispatchLead = { customerId?: string; sessionId: string | null; name: string; phone: string; error?: string | null; status?: string };
type DispatchResult = { groupId: string; name: string | null; operators: Array<{ id: string; name: string; phoneNumber: string | null; connected: boolean; detail: string }>; leads: DispatchLead[] };
type ListenStatus = "conectando" | "reproduciendo" | "finalizada" | "error";
type ListenState = { sessionId: string; status: ListenStatus; sampleRate: number; detail?: string };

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

function sessionRole(): string | undefined {
  try {
    const raw = localStorage.getItem("diana-session");
    return raw ? JSON.parse(raw)?.user?.role : undefined;
  } catch {
    return undefined;
  }
}

function money(value: string | number | undefined): string {
  const n = Number(value ?? 0);
  return `S/ ${n.toLocaleString("es-PE", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
}

async function ccGet<T>(path: string): Promise<T | null> {
  try {
    const response = await fetch(`${apiBase}${path}`, { headers: authHeaders() });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function ccPost<T>(path: string, payload: unknown): Promise<{ data?: T; error?: string }> {
  try {
    const response = await fetch(`${apiBase}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({} as any));
      return { error: body?.message ?? `Error ${response.status}` };
    }
    return { data: await response.json() };
  } catch {
    return { error: "No se pudo contactar al API." };
  }
}

function liveStatusMeta(status?: string): { label: string; className: string } {
  const s = (status ?? "").toUpperCase();
  if (s === "ACTIVE") return { label: "En llamada", className: "stage3" };
  if (s.includes("TRANSFER")) return { label: "Transferida a operador", className: "stage1" };
  if (s === "COMPLETED" || s === "ENDED" || s === "FINISHED") return { label: "Finalizada", className: "ccNeutral" };
  return { label: status ?? "—", className: "stage2" };
}

function listenWsUrl(sessionId: string): string {
  const base = new URL(apiBase, window.location.href);
  const protocol = base.protocol === "https:" ? "wss:" : "ws:";
  // JWT por query: los WebSocket del navegador no pueden mandar Authorization.
  const token = authHeaders().authorization?.replace(/^Bearer /, "") ?? "";
  return `${protocol}//${base.host}/voice/listen/${encodeURIComponent(sessionId)}?token=${encodeURIComponent(token)}`;
}

/**
 * Reproduce PCM16LE mono crudo con el patron "scheduled buffers":
 * cada chunk se convierte a Float32, se envuelve en un AudioBuffer con el
 * sampleRate declarado por el backend (8000 Hz) y se agenda de forma
 * secuencial con un cursor de tiempo sobre AudioContext.currentTime.
 * El navegador resamplea el AudioBuffer al rate del hardware al reproducir.
 */
class PcmStreamPlayer {
  private context: AudioContext;
  private cursor = 0;
  sampleRate: number;

  constructor(sampleRate = 8000) {
    this.sampleRate = sampleRate;
    this.context = new AudioContext();
    void this.context.resume().catch(() => {});
  }

  setSampleRate(rate: number) {
    if (Number.isFinite(rate) && rate >= 8000 && rate <= 96000) this.sampleRate = rate;
  }

  push(chunk: ArrayBuffer) {
    let usable = chunk;
    if (usable.byteLength % 2 !== 0) usable = usable.slice(0, usable.byteLength - 1);
    if (usable.byteLength === 0) return;
    const samples = new Int16Array(usable);
    const floats = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) floats[i] = samples[i] / 32768;
    const buffer = this.context.createBuffer(1, floats.length, this.sampleRate);
    buffer.getChannelData(0).set(floats);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.context.destination);
    const now = this.context.currentTime;
    // Pequeno colchon de 80ms para absorber jitter de red sin cortar el audio.
    const startAt = this.cursor > now ? this.cursor : now + 0.08;
    source.start(startAt);
    this.cursor = startAt + buffer.duration;
  }

  async close() {
    try {
      if (this.context.state !== "closed") await this.context.close();
    } catch {
      // ya cerrado
    }
  }
}

function useLiveListener() {
  const [listen, setListen] = React.useState<ListenState | null>(null);
  const activeRef = React.useRef<{ ws: WebSocket; player: PcmStreamPlayer } | null>(null);

  const teardown = React.useCallback((keepState = false) => {
    const active = activeRef.current;
    activeRef.current = null;
    if (active) {
      active.ws.onmessage = null;
      active.ws.onclose = null;
      active.ws.onerror = null;
      try { active.ws.close(); } catch { /* ya cerrado */ }
      void active.player.close();
    }
    if (!keepState) setListen(null);
  }, []);

  const stop = React.useCallback(() => teardown(false), [teardown]);

  const start = React.useCallback((sessionId: string) => {
    teardown(false);
    // El AudioContext se crea aqui, dentro del click del usuario, para
    // cumplir la politica de autoplay de los navegadores.
    const player = new PcmStreamPlayer(8000);
    let ws: WebSocket;
    try {
      ws = new WebSocket(listenWsUrl(sessionId));
    } catch {
      void player.close();
      setListen({ sessionId, status: "error", sampleRate: 8000, detail: "URL de WebSocket invalida." });
      return;
    }
    ws.binaryType = "arraybuffer";
    activeRef.current = { ws, player };
    setListen({ sessionId, status: "conectando", sampleRate: player.sampleRate });

    ws.onmessage = (event) => {
      if (activeRef.current?.ws !== ws) return;
      if (typeof event.data === "string") {
        // Primer mensaje del contrato: {sampleRate: 8000, channels: 1, format: "pcm16"}
        try {
          const header = JSON.parse(event.data) as { sampleRate?: number };
          if (header?.sampleRate) player.setSampleRate(header.sampleRate);
          setListen({ sessionId, status: "conectando", sampleRate: player.sampleRate });
        } catch {
          // mensaje de texto no reconocido, se ignora
        }
        return;
      }
      player.push(event.data as ArrayBuffer);
      setListen((current) => current?.status === "reproduciendo"
        ? current
        : { sessionId, status: "reproduciendo", sampleRate: player.sampleRate });
    };
    ws.onclose = () => {
      if (activeRef.current?.ws !== ws) return;
      teardown(true);
      setListen({ sessionId, status: "finalizada", sampleRate: player.sampleRate, detail: "La sesion termino." });
    };
    ws.onerror = () => {
      if (activeRef.current?.ws !== ws) return;
      teardown(true);
      setListen({ sessionId, status: "error", sampleRate: player.sampleRate, detail: "No se pudo conectar a la sesion." });
    };
  }, [teardown]);

  React.useEffect(() => () => teardown(true), [teardown]);

  return { listen, start, stop };
}

function ListenButton({ sessionId, listen, start, stop }: { sessionId: string; listen: ListenState | null; start: (id: string) => void; stop: () => void }) {
  const isActive = listen?.sessionId === sessionId && (listen.status === "conectando" || listen.status === "reproduciendo");
  if (isActive) {
    return (
      <button className="ghostButton listenStop" type="button" onClick={stop}>
        <Square size={14} /> Detener
      </button>
    );
  }
  return (
    <button className="ghostButton" type="button" onClick={() => start(sessionId)}>
      <Headphones size={14} /> Escuchar en vivo
    </button>
  );
}

export default function CallCenterView() {
  const role = sessionRole();
  const canCreateOperator = role === "ADMIN";

  const [customers, setCustomers] = React.useState<Customer[]>([]);
  const [operators, setOperators] = React.useState<Operator[]>([]);
  const [search, setSearch] = React.useState("");
  const [selectedLeads, setSelectedLeads] = React.useState<Set<string>>(new Set());
  const [selectedOps, setSelectedOps] = React.useState<Set<string>>(new Set());
  const [campaignName, setCampaignName] = React.useState(`Cobranza ${new Date().toLocaleDateString("es-PE")}`);

  const [launching, setLaunching] = React.useState(false);
  const [message, setMessage] = React.useState<{ ok: boolean; text: string } | null>(null);
  const [dispatch, setDispatch] = React.useState<DispatchResult | null>(null);
  const [live, setLive] = React.useState<DispatchLead[]>([]);
  const [done, setDone] = React.useState(false);

  // Alta rapida de operador (solo ADMIN).
  const [showCreate, setShowCreate] = React.useState(false);
  const [newOp, setNewOp] = React.useState({ name: "", email: "", password: "", phoneNumber: "" });
  const [creating, setCreating] = React.useState(false);

  const { listen, start, stop } = useLiveListener();

  async function loadCustomers() {
    const data = await ccGet<Customer[]>("/customers");
    setCustomers(Array.isArray(data) ? data : []);
  }
  async function loadOperators() {
    const data = await ccGet<Operator[]>("/callcenter/operators");
    setOperators(Array.isArray(data) ? data : []);
  }
  React.useEffect(() => { loadCustomers(); loadOperators(); }, []);

  const filtered = customers.filter((c) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return c.fullName?.toLowerCase().includes(q) || String(c.phonePrimary ?? "").includes(q);
  });

  function toggleLead(id: string, blocked: boolean) {
    if (blocked) return;
    setSelectedLeads((prev) => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
    setMessage(null);
  }
  function toggleOp(id: string) {
    setSelectedOps((prev) => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  }

  async function createOperator() {
    if (!newOp.name || !newOp.email || !newOp.password || !newOp.phoneNumber) {
      setMessage({ ok: false, text: "Completa nombre, email, contraseña y teléfono del operador." });
      return;
    }
    setCreating(true);
    const result = await ccPost<any>("/operators", newOp);
    setCreating(false);
    if (result.error) { setMessage({ ok: false, text: result.error }); return; }
    setNewOp({ name: "", email: "", password: "", phoneNumber: "" });
    setShowCreate(false);
    await loadOperators();
    if (result.data?.id) setSelectedOps((prev) => new Set(prev).add(result.data.id));
  }

  async function launch() {
    if (selectedLeads.size === 0) { setMessage({ ok: false, text: "Elige al menos un cliente para llamar." }); return; }
    setLaunching(true);
    setMessage(null);
    const result = await ccPost<DispatchResult>("/callcenter/dispatch", {
      customerIds: [...selectedLeads],
      operatorIds: [...selectedOps],
      name: campaignName.trim() || undefined
    });
    setLaunching(false);
    if (result.error || !result.data?.groupId) { setMessage({ ok: false, text: result.error ?? "No se pudo lanzar." }); return; }
    setDispatch(result.data);
    setLive(result.data.leads);
    setDone(false);
    const connected = result.data.operators.filter((o) => o.connected).length;
    setMessage({ ok: true, text: `Campaña lanzada: ${result.data.leads.length} llamada(s), ${connected} operador(es) en cola.` });
  }

  // Poll de estado en vivo.
  React.useEffect(() => {
    if (!dispatch?.groupId || done) return;
    let cancelled = false;
    async function poll() {
      const data = await ccGet<{ done: boolean; leads: DispatchLead[] }>(`/callcenter/dispatch/${encodeURIComponent(dispatch!.groupId)}`);
      if (cancelled || !data) return;
      setDone(Boolean(data.done));
      if (data.leads?.length) {
        // fusiona estado en vivo por sessionId sobre los leads del lanzamiento
        setLive((prev) => prev.map((l) => {
          const upd = data.leads.find((x) => x.sessionId && x.sessionId === l.sessionId);
          return upd ? { ...l, status: upd.status } : l;
        }));
      }
    }
    void poll();
    const t = window.setInterval(() => void poll(), 2500);
    return () => { cancelled = true; window.clearInterval(t); };
  }, [dispatch?.groupId, done]);

  const selectedOpList = operators.filter((o) => selectedOps.has(o.id));

  return (
    <section className="pageGrid callCenterPage">
      <section className="panel fullPanel t-cian">
        <div className="panelHeader">
          <div><h2>Call Center</h2><p className="muted">Elige a quién llamar y quién atiende. DIANA llama; el que contesta pasa a la cola y se reparte entre los operadores.</p></div>
          <Radio size={18} />
        </div>

        {/* Paso 1: leads */}
        <div className="ccStep">
          <div className="ccStepHead"><span className="ccStepNum">1</span><strong>¿A quién llamar?</strong><span className="muted">{selectedLeads.size} seleccionado{selectedLeads.size === 1 ? "" : "s"}</span></div>
          <div className="ccSearch"><Search size={15} /><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar cliente por nombre o teléfono..." /></div>
          <div className="ccPickList">
            {filtered.length === 0 && <p className="muted" style={{ padding: 12 }}>No hay clientes. Impórtalos en la sección Clientes.</p>}
            {filtered.map((c) => {
              const blocked = Boolean(c.doNotCall || c.askedIfRobot);
              const checked = selectedLeads.has(c.id);
              return (
                <label key={c.id} className={`ccPickRow ${checked ? "on" : ""} ${blocked ? "off" : ""}`}>
                  <input type="checkbox" checked={checked} disabled={blocked} onChange={() => toggleLead(c.id, blocked)} />
                  <span className="ccPickName">{c.fullName}</span>
                  <span className="muted">{money(c.totalOverdueAmount)}</span>
                  <span className="pill stage2">Tramo {c.delinquencyStage ?? "-"}</span>
                  <span className="muted">{c.phonePrimary}</span>
                  {blocked && <span className="pill stage4">No llamar</span>}
                </label>
              );
            })}
          </div>
        </div>

        {/* Paso 2: operadores */}
        <div className="ccStep">
          <div className="ccStepHead"><span className="ccStepNum">2</span><strong>¿Quién atiende?</strong><span className="muted">{selectedOps.size} operador{selectedOps.size === 1 ? "" : "es"}</span></div>
          <div className="ccOpsWrap">
            {operators.length === 0 && <p className="muted">No hay operadores. {canCreateOperator ? "Crea uno abajo." : "Pídele al administrador que dé de alta operadores."}</p>}
            {operators.map((o) => {
              const checked = selectedOps.has(o.id);
              return (
                <label key={o.id} className={`ccOpChip ${checked ? "on" : ""}`}>
                  <input type="checkbox" checked={checked} onChange={() => toggleOp(o.id)} />
                  <UserCheck size={14} /> <span>{o.name}</span> <span className="muted">{o.phoneNumber ?? "sin teléfono"}</span>
                </label>
              );
            })}
          </div>
          {canCreateOperator && (
            showCreate ? (
              <div className="ccCreateOp">
                <div className="formGrid">
                  <label>Nombre<input value={newOp.name} onChange={(e) => setNewOp({ ...newOp, name: e.target.value })} placeholder="Nombre" /></label>
                  <label>Email<input value={newOp.email} onChange={(e) => setNewOp({ ...newOp, email: e.target.value })} placeholder="operador@globalgo.local" /></label>
                  <label>Contraseña<input type="password" value={newOp.password} onChange={(e) => setNewOp({ ...newOp, password: e.target.value })} placeholder="mín. 6" /></label>
                  <label>Teléfono<input value={newOp.phoneNumber} onChange={(e) => setNewOp({ ...newOp, phoneNumber: e.target.value })} placeholder="51999888777" /></label>
                </div>
                <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                  <button className="primaryButton" type="button" onClick={createOperator} disabled={creating}>{creating ? "Creando..." : "Guardar operador"}</button>
                  <button className="ghostButton" type="button" onClick={() => setShowCreate(false)}>Cancelar</button>
                </div>
              </div>
            ) : (
              <button className="ghostButton" type="button" onClick={() => setShowCreate(true)}><Plus size={15} /> Crear operador</button>
            )
          )}
        </div>

        {/* Paso 3: lanzar */}
        <div className="ccStep">
          <div className="ccStepHead"><span className="ccStepNum">3</span><strong>Lanzar</strong></div>
          <div className="formGrid">
            <label className="span2">Nombre de campaña<input value={campaignName} onChange={(e) => setCampaignName(e.target.value)} placeholder="Cobranza del día" /></label>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 12, flexWrap: "wrap" }}>
            <button className="primaryButton" type="button" onClick={launch} disabled={launching || selectedLeads.size === 0}>
              <Megaphone size={16} /> {launching ? "Lanzando..." : `Lanzar campaña (${selectedLeads.size})`}
            </button>
            {selectedOpList.length > 0 && <span className="muted">Atienden: {selectedOpList.map((o) => o.name).join(", ")}</span>}
            {message && <span className={message.ok ? "pill stage1" : "pill stage4"}>{message.text}</span>}
          </div>
        </div>
      </section>

      {dispatch && (
        <section className="panel fullPanel t-cian">
          <div className="panelHeader">
            <div><h2>Estado en vivo {dispatch.name ? `· ${dispatch.name}` : ""}</h2><p className="muted">{live.length} llamada(s) · operadores: {dispatch.operators.map((o) => `${o.name}${o.connected ? "" : " (no conectó)"}`).join(", ") || "ninguno (cae a operador de respaldo)"}</p></div>
            <span className={`ccPollBadge ${done ? "done" : "live"}`}><RefreshCw size={14} /> {done ? "Finalizada" : "Actualizando cada 2.5s"}</span>
          </div>
          <div className="tableScroll">
            <table>
              <thead><tr><th>Cliente</th><th>Teléfono</th><th>Estado</th><th>Escucha</th></tr></thead>
              <tbody>
                {live.map((l, i) => {
                  const meta = l.error ? { label: `Falló: ${l.error}`, className: "stage4" } : liveStatusMeta(l.status);
                  return (
                    <tr key={l.sessionId ?? `${l.customerId}-${i}`}>
                      <td><strong>{l.name}</strong></td>
                      <td>{l.phone}</td>
                      <td><span className={`pill ${meta.className}`}>{meta.label}</span></td>
                      <td>{l.sessionId ? <ListenButton sessionId={l.sessionId} listen={listen} start={start} stop={stop} /> : <span className="muted">—</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {listen && (
        <section className={`listenBar fullPanel ${listen.status}`}>
          <span className={`listenDot ${listen.status === "reproduciendo" ? "playing" : ""}`}><Radio size={16} /></span>
          <div>
            <strong>
              {listen.status === "conectando" && "Conectando a la llamada..."}
              {listen.status === "reproduciendo" && "Escuchando en vivo"}
              {listen.status === "finalizada" && "Escucha finalizada"}
              {listen.status === "error" && "Error de escucha"}
            </strong>
            <small>{listen.detail ?? ""}</small>
          </div>
          {(listen.status === "conectando" || listen.status === "reproduciendo") && (
            <button className="ghostButton listenStop" type="button" onClick={stop}><Square size={15} /> Detener</button>
          )}
        </section>
      )}
    </section>
  );
}
