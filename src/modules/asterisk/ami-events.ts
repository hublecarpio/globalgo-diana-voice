import type net from "node:net";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { connectAmiEventStream } from "./ami.client.js";
import type { DialResult } from "../callcenter/callcenter.audit.js";
import { applyAmiOutcomeBySession, markAgentConnectedBySession } from "../callcenter/callcenter.audit.js";
import {
  clearAgentActiveCall,
  clearAgentActiveCallBySession,
  extractPhoneFromQueueInterface,
  setAgentActiveCall
} from "../operators/agent-screen.service.js";

/**
 * Listener AMI persistente de SOLO LECTURA (Task 2b): una conexion dedicada con
 * Events: on que sigue el ciclo de vida de los canales para grabar los desenlaces
 * reales que el lado Node no conoce (NO_ANSWER / BUSY / FAILED, causa de colgado,
 * operador que contesta el puente). Correlaciona canal -> sessionId observando los
 * eventos VarSet de la variable heredable DIANA_SESSION_ID puesta en el Originate.
 *
 * Robustez: reconecta con backoff si la conexion cae; NO arranca en modo mock
 * (env.ASTERISK_AMI_MODE === "mock") ni en tests (main.ts no lo invoca ahi).
 */

/** Parsea un bloque de evento AMI ("Key: Value" por linea) a un mapa de claves en minuscula. */
export function parseAmiEventBlock(raw: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key) fields[key] = value;
  }
  return fields;
}

/**
 * Mapea el DialStatus de un evento DialEnd a un desenlace de CallAttempt.
 * ANSWER devuelve null: el contestado ya lo marca el attach de AudioSocket; aqui
 * solo nos interesan los desenlaces negativos que Node no observa.
 */
export function mapDialStatusToResult(dialStatus?: string): DialResult | null {
  switch ((dialStatus ?? "").toUpperCase()) {
    case "ANSWER":
      return null;
    case "BUSY":
      return "BUSY";
    case "NOANSWER":
    case "CANCEL":
      return "NO_ANSWER";
    case "CONGESTION":
    case "CHANUNAVAIL":
      return "FAILED";
    default:
      return null;
  }
}

/** Texto legible de la causa de colgado de un evento Hangup (Cause + Cause-txt). */
export function hangupCauseText(event: Record<string, string>): string | undefined {
  const code = event["cause"];
  const text = event["cause-txt"] ?? event["causetxt"];
  if (code && text) return `${code} ${text}`;
  return text ?? code ?? undefined;
}

type ListenerState = {
  socket?: net.Socket;
  buffer: string;
  channelToSession: Map<string, string>;
  running: boolean;
  reconnectTimer?: NodeJS.Timeout;
  reconnectDelayMs: number;
};

const state: ListenerState = {
  buffer: "",
  channelToSession: new Map(),
  running: false,
  reconnectDelayMs: 2_000
};

const MAX_RECONNECT_DELAY_MS = 30_000;

/** Procesa un bloque de evento ya parseado y actualiza la auditoria por sesion. */
export async function handleAmiEvent(event: Record<string, string>): Promise<void> {
  const type = (event["event"] ?? "").toLowerCase();
  const channel = event["channel"];

  if (type === "varset" && (event["variable"] ?? "").toUpperCase() === "DIANA_SESSION_ID") {
    if (channel && event["value"]) state.channelToSession.set(channel, event["value"]);
    return;
  }

  if (type === "dialend") {
    const result = mapDialStatusToResult(event["dialstatus"]);
    if (!result) return;
    const sessionId = state.channelToSession.get(event["destchannel"] ?? "") ?? state.channelToSession.get(channel ?? "");
    if (sessionId) await applyAmiOutcomeBySession(sessionId, { dialResult: result });
    return;
  }

  if (type === "bridgeenter") {
    // El canal entra a un puente: si es una sesion de campana, el operador tomo la llamada.
    const sessionId = state.channelToSession.get(channel ?? "");
    if (sessionId) await applyAmiOutcomeBySession(sessionId, { operatorAnswered: true });
    return;
  }

  if (type === "agentconnect") {
    // Fase 6 screen-pop: app_queue conecto al caller con un miembro de la cola.
    // Interface = Local/<telefono>@diana-agent-dial/n -> operador; channel = caller.
    const phone = extractPhoneFromQueueInterface(event["interface"] ?? event["membername"]);
    const sessionId = state.channelToSession.get(channel ?? "");
    if (phone && sessionId) {
      await setAgentActiveCall(phone, sessionId);
      await markAgentConnectedBySession(sessionId, phone);
    }
    return;
  }

  if (type === "agentcomplete") {
    // Fin del puente caller<->operador: la pantalla del operador vuelve a reposo.
    const phone = extractPhoneFromQueueInterface(event["interface"] ?? event["membername"]);
    if (phone) await clearAgentActiveCall(phone);
    return;
  }

  if (type === "hangup") {
    if (!channel) return;
    const sessionId = state.channelToSession.get(channel);
    if (sessionId) {
      await applyAmiOutcomeBySession(sessionId, { hangupCause: hangupCauseText(event) });
      // Si esta llamada estaba en pantalla de algun operador, limpiarla.
      await clearAgentActiveCallBySession(sessionId).catch(() => undefined);
    }
    state.channelToSession.delete(channel);
    return;
  }
}

function consumeBuffer(chunk: Buffer) {
  state.buffer += chunk.toString("utf8");
  const parts = state.buffer.split(/\r\n\r\n|\n\n/);
  state.buffer = parts.pop() ?? "";
  for (const part of parts) {
    if (!part.trim()) continue;
    const event = parseAmiEventBlock(part);
    if (!event["event"]) continue;
    handleAmiEvent(event).catch((error) => logger.warn({ error }, "ami-events: handleAmiEvent fallo"));
  }
}

function scheduleReconnect() {
  if (!state.running || state.reconnectTimer) return;
  const delay = state.reconnectDelayMs;
  state.reconnectDelayMs = Math.min(state.reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = undefined;
    connect().catch((error) => {
      logger.warn({ error }, "ami-events: reconexion fallo");
      scheduleReconnect();
    });
  }, delay);
  state.reconnectTimer.unref?.();
}

async function connect() {
  if (!state.running) return;
  const socket = await connectAmiEventStream();
  state.socket = socket;
  state.reconnectDelayMs = 2_000;
  state.buffer = "";
  logger.info({ host: env.ASTERISK_AMI_HOST, port: env.ASTERISK_AMI_PORT }, "ami-events: listener AMI conectado");
  socket.on("data", consumeBuffer);
  socket.on("close", () => {
    if (state.socket === socket) state.socket = undefined;
    if (state.running) scheduleReconnect();
  });
  socket.on("error", (error) => logger.warn({ error }, "ami-events: error de socket AMI"));
}

/** Arranca el listener. No-op en modo mock o si ya esta corriendo. */
export function startAmiEventListener() {
  if (env.ASTERISK_AMI_MODE === "mock" || state.running) return;
  state.running = true;
  connect().catch((error) => {
    logger.warn({ error }, "ami-events: conexion inicial fallo; reintentando");
    scheduleReconnect();
  });
}

/** Detiene el listener y limpia recursos (para apagados limpios / tests). */
export function stopAmiEventListener() {
  state.running = false;
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = undefined;
  }
  state.socket?.destroy();
  state.socket = undefined;
  state.channelToSession.clear();
}
