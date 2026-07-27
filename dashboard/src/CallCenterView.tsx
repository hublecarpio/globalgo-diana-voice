import React from "react";
import {
  AlertTriangle,
  Headphones,
  Megaphone,
  Phone,
  PhoneForwarded,
  Radio,
  RefreshCw,
  Square
} from "lucide-react";

const apiBase = import.meta.env.VITE_API_URL ?? "http://localhost:3000";
const DEFAULT_OPERATOR = "51992544801";

type CampaignItemStatus = "QUEUED" | "RINGING" | "ANSWERED_TRANSFERRED" | "CANCELLED" | "NO_ANSWER" | "FAILED";
type CampaignItem = { phone: string; status: CampaignItemStatus; sessionId?: string };
type Campaign = { id: string; name?: string; operatorNumber?: string; items: CampaignItem[] };
type ListenStatus = "conectando" | "reproduciendo" | "finalizada" | "error";
type ListenState = { sessionId: string; status: ListenStatus; sampleRate: number; detail?: string };

const statusMeta: Record<CampaignItemStatus, { label: string; className: string }> = {
  QUEUED: { label: "En cola", className: "stage2" },
  RINGING: { label: "Timbrando", className: "stage3" },
  ANSWERED_TRANSFERRED: { label: "Contesto | Transferida", className: "stage1" },
  CANCELLED: { label: "Cancelada", className: "ccNeutral" },
  NO_ANSWER: { label: "No contesta", className: "ccNeutral" },
  FAILED: { label: "Fallida", className: "stage4" }
};

const TERMINAL_STATUSES: CampaignItemStatus[] = ["ANSWERED_TRANSFERRED", "CANCELLED", "NO_ANSWER", "FAILED"];

async function ccGet<T>(path: string): Promise<T | null> {
  try {
    const response = await fetch(`${apiBase}${path}`);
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
      headers: { "content-type": "application/json" },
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

function listenWsUrl(sessionId: string): string {
  const base = new URL(apiBase, window.location.href);
  const protocol = base.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${base.host}/voice/listen/${encodeURIComponent(sessionId)}`;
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
  const [phonesText, setPhonesText] = React.useState("");
  const [operatorNumber, setOperatorNumber] = React.useState(DEFAULT_OPERATOR);
  const [campaignName, setCampaignName] = React.useState(`Call Center ${new Date().toLocaleDateString("es-PE")}`);
  const [launching, setLaunching] = React.useState(false);
  const [campaignMessage, setCampaignMessage] = React.useState("");
  const [campaignId, setCampaignId] = React.useState("");
  const [campaign, setCampaign] = React.useState<Campaign | null>(null);
  const [pollError, setPollError] = React.useState(false);

  const [testPhone, setTestPhone] = React.useState("");
  const [testOperator, setTestOperator] = React.useState(DEFAULT_OPERATOR);
  const [testing, setTesting] = React.useState(false);
  const [testMessage, setTestMessage] = React.useState("");
  const [testSessionId, setTestSessionId] = React.useState("");

  const [manualSessionId, setManualSessionId] = React.useState("");

  const { listen, start, stop } = useLiveListener();

  const phones = phonesText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const campaignDone = !!campaign?.items?.length && campaign.items.every((item) => TERMINAL_STATUSES.includes(item.status));

  React.useEffect(() => {
    if (!campaignId || campaignDone) return;
    let cancelled = false;
    async function poll() {
      const data = await ccGet<Campaign>(`/callcenter/campaigns/${encodeURIComponent(campaignId)}`);
      if (cancelled) return;
      if (data) {
        setCampaign(data);
        setPollError(false);
      } else {
        setPollError(true);
      }
    }
    void poll();
    const interval = window.setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [campaignId, campaignDone]);

  async function launchCampaign(event: React.FormEvent) {
    event.preventDefault();
    if (!phones.length) {
      setCampaignMessage("Ingresa al menos un numero (uno por linea).");
      return;
    }
    setLaunching(true);
    setCampaignMessage("");
    const result = await ccPost<{ id: string }>("/callcenter/campaigns", {
      phones,
      operatorNumber: operatorNumber.trim() || undefined,
      name: campaignName.trim() || undefined
    });
    setLaunching(false);
    if (!result.data?.id) {
      setCampaignMessage(`No se pudo lanzar la campaña. ${result.error ?? ""}`.trim());
      return;
    }
    setCampaign(null);
    setPollError(false);
    setCampaignId(result.data.id);
    setCampaignMessage(`Campaña lanzada (${phones.length} numeros). Siguiendo estado en vivo.`);
  }

  async function runTestBridge(event: React.FormEvent) {
    event.preventDefault();
    if (!testPhone.trim()) {
      setTestMessage("Ingresa el numero a llamar.");
      return;
    }
    setTesting(true);
    setTestMessage("");
    setTestSessionId("");
    const result = await ccPost<{ sessionId: string }>("/callcenter/test-bridge", {
      phone: testPhone.trim(),
      operatorNumber: testOperator.trim() || undefined
    });
    setTesting(false);
    if (!result.data?.sessionId) {
      setTestMessage(`No se pudo iniciar el puenteo. ${result.error ?? ""}`.trim());
      return;
    }
    setTestSessionId(result.data.sessionId);
    setTestMessage(`Sesion de puenteo creada: ${result.data.sessionId}`);
  }

  const items = campaign?.items ?? [];
  const answered = items.filter((item) => item.status === "ANSWERED_TRANSFERRED").length;

  return (
    <section className="pageGrid callCenterPage">
      <section className="panel fullPanel t-cian">
        <div className="panelHeader">
          <div><h2>Campaña bulk de marcado</h2><p className="muted">Marca a toda la lista en paralelo y puentea al primero que conteste.</p></div>
          <span className="ccOperatorBadge"><PhoneForwarded size={15} /> Operador: {operatorNumber || DEFAULT_OPERATOR}</span>
        </div>
        <p className="scriptNotice"><AlertTriangle size={15} /> El primero que conteste será transferido al operador; el resto se cancela.</p>
        <form className="formGrid ccCampaignForm" onSubmit={launchCampaign}>
          <label className="span2 ccPhonesField">Numeros a marcar (uno por linea)
            <textarea
              value={phonesText}
              rows={7}
              placeholder={"51999888777\n51988777666\n51977666555"}
              onChange={(event) => setPhonesText(event.target.value)}
            />
            <small className="muted">{phones.length} numero{phones.length === 1 ? "" : "s"} detectado{phones.length === 1 ? "" : "s"}</small>
          </label>
          <label>Nombre de campaña
            <input value={campaignName} onChange={(event) => setCampaignName(event.target.value)} placeholder="Campaña call center" />
          </label>
          <label>Numero del operador
            <input value={operatorNumber} onChange={(event) => setOperatorNumber(event.target.value)} placeholder={DEFAULT_OPERATOR} />
          </label>
          <div className="formActions">
            <button className="primaryButton" type="submit" disabled={launching || !phones.length}>
              <Megaphone size={16} /> {launching ? "Lanzando" : "Lanzar campaña"}
            </button>
          </div>
        </form>
        {campaignMessage && <p className={campaignMessage.startsWith("No se") || campaignMessage.startsWith("Ingresa") ? "formMessage bad" : "formMessage ok"}>{campaignMessage}</p>}
      </section>

      {campaignId && (
        <section className="panel fullPanel t-cian">
          <div className="panelHeader">
            <div>
              <h2>Estado en vivo {campaign?.name ? `| ${campaign.name}` : ""}</h2>
              <p className="muted">Campaña {campaignId} | operador {campaign?.operatorNumber ?? operatorNumber} | {answered > 0 ? `${answered} transferida${answered === 1 ? "" : "s"}` : "esperando respuesta"}</p>
            </div>
            <span className={`ccPollBadge ${campaignDone ? "done" : pollError ? "bad" : "live"}`}>
              <RefreshCw size={14} /> {campaignDone ? "Campaña finalizada" : pollError ? "Sin respuesta del API" : "Actualizando cada 2s"}
            </span>
          </div>
          {items.length === 0
            ? <p className="emptyState">{pollError ? "No se pudo consultar la campaña. Verifica que el backend este activo." : "Cargando estado de la campaña..."}</p>
            : (
              <div className="tableScroll">
                <table>
                  <thead><tr><th>Numero</th><th>Estado</th><th>Sesion</th><th>Escucha</th></tr></thead>
                  <tbody>
                    {items.map((item) => {
                      const meta = statusMeta[item.status] ?? { label: item.status, className: "ccNeutral" };
                      return (
                        <tr key={`${item.phone}-${item.sessionId ?? "s"}`}>
                          <td><strong>{item.phone}</strong></td>
                          <td><span className={`pill ${meta.className}`}>{meta.label}</span></td>
                          <td>{item.sessionId ? <code className="ccSession">{item.sessionId}</code> : <span className="muted">-</span>}</td>
                          <td>{item.sessionId
                            ? <ListenButton sessionId={item.sessionId} listen={listen} start={start} stop={stop} />
                            : <span className="muted">Sin sesion</span>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
        </section>
      )}

      <section className="ccGrid fullPanel">
        <section className="panel t-cian">
          <div className="panelHeader"><div><h2>Prueba de puenteo</h2><p className="muted">Llama a un numero y puentealo directo al operador.</p></div></div>
          <form className="formGrid ccTestForm" onSubmit={runTestBridge}>
            <label>Numero a llamar
              <input value={testPhone} onChange={(event) => setTestPhone(event.target.value)} placeholder="51999888777" />
            </label>
            <label>Numero del operador
              <input value={testOperator} onChange={(event) => setTestOperator(event.target.value)} placeholder={DEFAULT_OPERATOR} />
            </label>
            <div className="formActions">
              <button className="primaryButton" type="submit" disabled={testing || !testPhone.trim()}>
                <Phone size={16} /> {testing ? "Marcando" : "Probar bridge"}
              </button>
            </div>
          </form>
          {testMessage && <p className={testMessage.startsWith("No se") || testMessage.startsWith("Ingresa") ? "formMessage bad" : "formMessage ok"}>{testMessage}</p>}
          {testSessionId && (
            <div className="ccSessionRow">
              <div><strong>Sesion creada</strong><code className="ccSession">{testSessionId}</code></div>
              <ListenButton sessionId={testSessionId} listen={listen} start={start} stop={stop} />
            </div>
          )}
        </section>

        <section className="panel t-cian">
          <div className="panelHeader"><div><h2>Escucha manual</h2><p className="muted">Conecta a cualquier sesion activa por su identificador.</p></div></div>
          <form
            className="formGrid ccTestForm"
            onSubmit={(event) => {
              event.preventDefault();
              if (manualSessionId.trim()) start(manualSessionId.trim());
            }}
          >
            <label className="span2">Session ID
              <input value={manualSessionId} onChange={(event) => setManualSessionId(event.target.value)} placeholder="sess_abc123" />
            </label>
            <div className="formActions">
              <button className="primaryButton" type="submit" disabled={!manualSessionId.trim()}>
                <Headphones size={16} /> Escuchar en vivo
              </button>
            </div>
          </form>
          <p className="muted ccHint">Audio PCM16 mono a {listen?.sampleRate ?? 8000} Hz via WebSocket, reproducido con Web Audio API.</p>
        </section>
      </section>

      {listen && (
        <section className={`listenBar fullPanel ${listen.status}`}>
          <span className={`listenDot ${listen.status === "reproduciendo" ? "playing" : ""}`}>
            <Radio size={16} />
          </span>
          <div>
            <strong>
              {listen.status === "conectando" && "Conectando a la sesion..."}
              {listen.status === "reproduciendo" && "Reproduciendo audio en vivo"}
              {listen.status === "finalizada" && "Escucha finalizada"}
              {listen.status === "error" && "Error de escucha"}
            </strong>
            <small>Sesion {listen.sessionId} | {listen.sampleRate} Hz mono{listen.detail ? ` | ${listen.detail}` : ""}</small>
          </div>
          {(listen.status === "conectando" || listen.status === "reproduciendo") && (
            <button className="ghostButton listenStop" type="button" onClick={stop}><Square size={15} /> Detener</button>
          )}
        </section>
      )}
    </section>
  );
}
