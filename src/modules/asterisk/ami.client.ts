import net from "node:net";
import { randomUUID } from "node:crypto";
import { env } from "../../config/env.js";
import { mockAmiState } from "./ami.mock-server.js";

type AmiResponse = {
  raw: string;
  response?: string;
  message?: string;
  actionId?: string;
};

type OriginateInput = {
  phoneNumber: string;
  sessionId: string;
  customerId?: string;
  callId?: string;
  timeoutMs?: number;
  /** Caller ID a mostrar (del pool de DIDs). Si falta, usa ASTERISK_CALLER_ID. */
  callerId?: string;
};

export function normalizeOutboundPhoneNumber(phoneNumber: string) {
  const digits = phoneNumber.replace(/\D/g, "");
  if (/^51\d{9}$/.test(digits)) return digits;
  if (/^9\d{8}$/.test(digits)) return `51${digits}`;
  if (/^0?1\d{7}$/.test(digits)) return `51${digits.replace(/^0/, "")}`;
  return digits;
}

export function buildOriginateChannel(dialNumber: string) {
  if (env.ASTERISK_ORIGINATE_MODE === "local") return `Local/${dialNumber}@diana-local/n`;
  return `PJSIP/${dialNumber}@${env.ASTERISK_TRUNK_ENDPOINT}`;
}

function parseAmiMessage(raw: string): AmiResponse {
  const response: AmiResponse = { raw };
  for (const line of raw.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === "response") response.response = value;
    if (key === "message") response.message = value;
    if (key === "actionid") response.actionId = value;
  }
  return response;
}

function writeAmiAction(socket: net.Socket, action: Record<string, string | number | boolean | undefined>) {
  const lines = Object.entries(action)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${value}`);
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
}

/**
 * Cierre idempotente y a prueba de fallos de un socket AMI (hallazgo R-1).
 * Intenta un Logoff limpio y SIEMPRE destruye el socket, sin propagar errores:
 * un fallo al escribir el Logoff (socket ya roto) no debe dejar el descriptor
 * abierto ni enmascarar el error original del llamador. Seguro de invocar varias
 * veces: si el socket ya esta destruido, no hace nada.
 *
 * Fase 2A (decision explicita): se mantiene `destroy()` directo tras el write del
 * Logoff, NO un cierre elegante `end()` + timeout + destroy de respaldo.
 * - `destroy()` GARANTIZA la liberacion inmediata del descriptor (objetivo de R-1),
 *   tambien sobre sockets colgados/half-open donde `end()` podria no cerrar.
 * - El Logoff PUEDE no drenarse antes del destroy; es best-effort. Asterisk trata
 *   la desconexion TCP abrupta como un logoff normal, asi que el efecto es benigno.
 * - Un cierre elegante exigiria timers/async en este helper sincrono y anadiria
 *   latencia por cada socket temporal, sin beneficio real -> se descarta.
 * Solo se usa en sockets AMI TEMPORALES (originate/redirect/getvar/healthcheck);
 * el listener de eventos PERSISTENTE gestiona su propio cierre y no pasa por aqui.
 */
export function closeAmiSocket(socket: net.Socket): void {
  if (socket.destroyed) return;
  try {
    if (socket.writable) {
      writeAmiAction(socket, { Action: "Logoff", ActionID: `logoff-${randomUUID()}` });
    }
  } catch {
    // socket ya inservible: se ignora y se destruye igual abajo.
  }
  try {
    socket.destroy();
  } catch {
    // destroy nunca deberia lanzar; blindaje defensivo.
  }
}

function readAmiResponse(socket: net.Socket, timeoutMs = 8_000) {
  return new Promise<AmiResponse>((resolve, reject) => {
    let buffer = "";
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timeout esperando respuesta AMI"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("data", onData);
      socket.off("error", onError);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const messages = buffer.split(/\r\n\r\n|\n\n/).filter(Boolean);
      const actionable = messages.find((message) => /Response:/i.test(message));
      if (!actionable) return;
      cleanup();
      resolve(parseAmiMessage(actionable));
    };
    socket.on("data", onData);
    socket.on("error", onError);
  });
}

async function connectAmi(timeoutMs = 5_000, events: "on" | "off" = "off") {
  const socket = net.createConnection({ host: env.ASTERISK_AMI_HOST, port: env.ASTERISK_AMI_PORT });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new Error("Timeout conectando a Asterisk AMI"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("connect", onConnect);
      socket.off("error", onError);
    };
    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
  writeAmiAction(socket, {
    Action: "Login",
    Username: env.ASTERISK_AMI_USERNAME,
    Secret: env.ASTERISK_AMI_PASSWORD,
    Events: events,
    ActionID: `login-${randomUUID()}`
  });
  // Hallazgo R-1: si readAmiResponse rechaza (timeout / error de socket), el
  // socket ya conectado quedaba abierto. El try/catch garantiza que cualquier
  // fallo del login destruya el socket antes de propagar.
  let login: AmiResponse;
  try {
    login = await readAmiResponse(socket);
  } catch (error) {
    socket.destroy();
    throw error;
  }
  if (login.response?.toLowerCase() !== "success") {
    socket.destroy();
    throw new Error(login.message || "Login AMI rechazado");
  }
  return socket;
}

/**
 * Conexion AMI dedicada de SOLO LECTURA de eventos (Login con Events: on) para el
 * listener de ciclo de vida (ami-events.ts). Separada de las conexiones de accion
 * (originate/redirect/getvar) que usan Events: off para no mezclar el stream de
 * eventos con las respuestas de accion.
 */
export function connectAmiEventStream(timeoutMs = 5_000) {
  return connectAmi(timeoutMs, "on");
}

export async function checkAsteriskAmiStatus() {
  if (env.ASTERISK_AMI_MODE === "mock") {
    return {
      ok: true,
      mode: "mock",
      host: env.ASTERISK_AMI_HOST,
      port: env.ASTERISK_AMI_PORT,
      originates: mockAmiState.originates,
      message: mockAmiState.started
        ? "AMI mock activo para pruebas locales de originate"
        : "AMI mock configurado; reinicia la API para activarlo"
    };
  }
  try {
    const socket = await connectAmi(2_000);
    closeAmiSocket(socket);
    return {
      ok: true,
      mode: "real",
      host: env.ASTERISK_AMI_HOST,
      port: env.ASTERISK_AMI_PORT,
      message: "Asterisk AMI operativo"
    };
  } catch (error: any) {
    return {
      ok: false,
      mode: "real",
      host: env.ASTERISK_AMI_HOST,
      port: env.ASTERISK_AMI_PORT,
      message: error.message ?? "Asterisk AMI no disponible"
    };
  }
}

export async function originateAsteriskCall(input: OriginateInput) {
  const socket = await connectAmi();
  // Hallazgo R-1: todo el uso del socket va en try/finally. Antes, si
  // readAmiResponse (Originate) rechazaba por timeout, el Logoff+end no se
  // ejecutaban y el socket quedaba abierto. closeAmiSocket cierra siempre.
  try {
    const actionId = `originate-${randomUUID()}`;
    const dialNumber = normalizeOutboundPhoneNumber(input.phoneNumber);
    const originateChannel = buildOriginateChannel(dialNumber);
    const callerIdNumber = (input.callerId ?? env.ASTERISK_CALLER_ID).replace(/[^\d+]/g, "") || env.ASTERISK_CALLER_ID;
    const callerId = `"${callerIdNumber}" <${callerIdNumber}>`;
    // Doble guion bajo = variable HEREDABLE: el canal real del cliente (el PJSIP
    // que marca [diana-local]) tambien porta DIANA_SESSION_ID, para poder
    // redirigir ESE canal (no la pata Local) al transferir al operador.
    const variables = [
      input.customerId ? `DIANA_CUSTOMER_ID=${input.customerId}` : undefined,
      input.callId ? `DIANA_CALL_ID=${input.callId}` : undefined,
      `__DIANA_SESSION_ID=${input.sessionId}`,
      `DIANA_DIAL_NUMBER=${dialNumber}`,
      `DIANA_ORIGINAL_NUMBER=${input.phoneNumber}`
    ].filter(Boolean).join(",");

    writeAmiAction(socket, {
      Action: "Originate",
      ActionID: actionId,
      Channel: originateChannel,
      Application: "AudioSocket",
      Data: `${input.sessionId},${env.ASTERISK_AUDIOSOCKET_TARGET}`,
      CallerID: callerId,
      Timeout: input.timeoutMs ?? 45_000,
      Async: "false",
      Variable: variables
    });
    const originate = await readAmiResponse(socket, (input.timeoutMs ?? 45_000) + 10_000);
    if (!["success", "follows"].includes(originate.response?.toLowerCase() ?? "")) {
      throw new Error(`${originate.message || "Asterisk no acepto Originate"} para ${dialNumber} via ${env.ASTERISK_TRUNK_ENDPOINT}`);
    }
    return {
      actionId,
      response: originate.response,
      message: originate.message ?? "Originate enviado a Asterisk",
      originalPhoneNumber: input.phoneNumber,
      dialNumber,
      channel: originateChannel,
      trunkChannel: `PJSIP/${dialNumber}@${env.ASTERISK_TRUNK_ENDPOINT}`,
      originateMode: env.ASTERISK_ORIGINATE_MODE,
      audioSocketTarget: env.ASTERISK_AUDIOSOCKET_TARGET
    };
  } finally {
    closeAmiSocket(socket);
  }
}

function readAmiEventList(socket: net.Socket, completeEvent: string, timeoutMs = 8_000) {
  return new Promise<string[]>((resolve, reject) => {
    let buffer = "";
    const events: string[] = [];
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout esperando ${completeEvent} de AMI`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("data", onData);
      socket.off("error", onError);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const parts = buffer.split(/\r\n\r\n|\n\n/);
      buffer = parts.pop() ?? "";
      for (const message of parts) {
        if (!message.trim()) continue;
        events.push(message);
        if (new RegExp(`Event:\\s*${completeEvent}`, "i").test(message)) {
          cleanup();
          resolve(events);
          return;
        }
      }
    };
    socket.on("data", onData);
    socket.on("error", onError);
  });
}

function amiField(message: string, field: string): string | undefined {
  const match = message.match(new RegExp(`^${field}:\\s*(.+)$`, "im"));
  return match?.[1]?.trim();
}

/**
 * Busca el canal Asterisk que pertenece a una sesion de voz (variable de canal
 * DIANA_SESSION_ID puesta en el Originate). Devuelve el nombre del canal que
 * corre AudioSocket (leg Local ;1 en modo local) o null si no se encuentra.
 */
export async function findChannelForSession(sessionId: string): Promise<string | null> {
  const socket = await connectAmi();
  try {
    writeAmiAction(socket, { Action: "CoreShowChannels", ActionID: `csc-${randomUUID()}` });
    const events = await readAmiEventList(socket, "CoreShowChannelsComplete");
    const channels = events
      .filter((message) => /Event:\s*CoreShowChannel\b/i.test(message))
      .map((message) => amiField(message, "Channel"))
      .filter((name): name is string => Boolean(name));

    const matches: string[] = [];
    for (const channel of channels) {
      writeAmiAction(socket, {
        Action: "Getvar",
        Channel: channel,
        Variable: "DIANA_SESSION_ID",
        ActionID: `getvar-${randomUUID()}`
      });
      const response = await readAmiResponse(socket, 4_000).catch(() => null);
      if (response && amiField(response.raw, "Value") === sessionId) matches.push(channel);
    }
    if (matches.length === 0) return null;
    // Preferir el canal REAL del cliente (endpoint PJSIP/SIP), no la pata Local
    // que corre AudioSocket: redirigir el Local dejaria al cliente sin par y lo
    // colgaria. Fallback al primero (modo direct, sin Local).
    return matches.find((name) => !/^Local\//i.test(name)) ?? matches[0];
  } finally {
    // Hallazgo R-1: si writeAmiAction(Logoff) fallara con el socket roto, el
    // socket.end() previo no corria. closeAmiSocket destruye siempre.
    closeAmiSocket(socket);
  }
}

export type TransferResult = { ok: boolean; channel?: string; message: string };

/**
 * Destino del puente. "external" ([diana-transfer], marca TRANSFER_NUMBER por el
 * trunk) y "queue" ([diana-queue], cola con espera y musica, Fase A2) estan
 * cableados en el dialplan. "agent" queda PREPARADO: el codigo arma el
 * Setvar+Redirect correctos, pero el contexto [diana-agent-connect] aun no existe
 * (llega en A1), por lo que hoy devuelve "no implementado" sin tocar el canal.
 */
export type RedirectTarget =
  | { kind: "external"; number?: string }
  | { kind: "agent"; endpoint: string }
  | { kind: "queue"; queue: string };

/** Ejecuta el Redirect AMI del canal de una sesion a un contexto/exten dado. */
async function redirectChannel(
  sessionId: string,
  route: { context: string; exten: string; priority: number; setVars?: Record<string, string> }
): Promise<TransferResult> {
  const channel = await findChannelForSession(sessionId);
  if (!channel) return { ok: false, message: `No se encontro canal activo para la sesion ${sessionId}` };

  const socket = await connectAmi();
  try {
    for (const [variable, value] of Object.entries(route.setVars ?? {})) {
      writeAmiAction(socket, { Action: "Setvar", Channel: channel, Variable: variable, Value: value, ActionID: `setvar-${randomUUID()}` });
      await readAmiResponse(socket, 4_000).catch(() => null);
    }
    writeAmiAction(socket, {
      Action: "Redirect",
      Channel: channel,
      Context: route.context,
      Exten: route.exten,
      Priority: route.priority,
      ActionID: `redirect-${randomUUID()}`
    });
    const response = await readAmiResponse(socket, 6_000);
    const ok = response.response?.toLowerCase() === "success";
    return { ok, channel, message: response.message ?? (ok ? `Canal redirigido a [${route.context}]` : "Redirect rechazado") };
  } finally {
    // Hallazgo R-1: cierre garantizado aunque el Logoff falle con el socket roto.
    closeAmiSocket(socket);
  }
}

/**
 * Puentea la llamada de una sesion a un destino parametrizado (agente | cola |
 * numero externo). Reemplaza al antiguo redirectSessionToOperator, que ahora es
 * un wrapper sobre este con kind:"external".
 */
export async function redirectSessionToTarget(sessionId: string, target: RedirectTarget): Promise<TransferResult> {
  switch (target.kind) {
    case "external": {
      // Comportamiento historico intacto: guard por TRANSFER_NUMBER, branch mock,
      // y Redirect a [diana-transfer] exten s prio 1 (el dialplan marca al operador).
      if (!env.TRANSFER_NUMBER?.trim()) return { ok: false, message: "TRANSFER_NUMBER no configurado" };
      if (env.ASTERISK_AMI_MODE === "mock") {
        mockAmiState.originates += 0;
        return { ok: true, channel: "Mock/transfer", message: "Transferencia simulada (AMI mock)" };
      }
      return redirectChannel(sessionId, { context: "diana-transfer", exten: "s", priority: 1 });
    }
    case "agent": {
      // Preparado para A1: [diana-agent-connect] leera AGENT_ENDPOINT y hara Dial
      // al softphone del agente. El contexto aun no existe en el dialplan.
      return { ok: false, message: `Puente a agente (${target.endpoint}) no implementado aun: falta dialplan [diana-agent-connect]` };
    }
    case "queue": {
      // Fase A2: redirige el canal REAL del cliente al contexto [diana-queue], que
      // hace Answer + Queue(diana-cobranza) -> el cliente queda EN ESPERA CON
      // MUSICA hasta que el operador (miembro de la cola) quede libre. El nombre
      // de la cola (target.queue) vive en el dialplan; aqui solo enrutamos al
      // contexto. Nadie se cuelga: el canal se va a la cola.
      if (env.ASTERISK_AMI_MODE === "mock") {
        return { ok: true, channel: "Mock/queue", message: `Encolado simulado (AMI mock) en ${target.queue}` };
      }
      return redirectChannel(sessionId, { context: "diana-queue", exten: "s", priority: 1 });
    }
    default: {
      const _exhaustive: never = target;
      return { ok: false, message: "Destino de puente desconocido" };
    }
  }
}

/**
 * Wrapper de compatibilidad: puentea al operador humano externo (TRANSFER_NUMBER)
 * via el destino parametrizado. Se mantiene para no romper llamadas existentes
 * (audiosocket bulk / warm-transfer).
 */
export async function redirectSessionToOperator(sessionId: string): Promise<TransferResult> {
  return redirectSessionToTarget(sessionId, { kind: "external", number: env.TRANSFER_NUMBER });
}

// --- Membresia dinamica de la cola (call center multioperador) ----------------
// El operador es un miembro por telefono: la cola marca Local/<phone>@diana-agent-dial
// que sale por el trunk. Login -> QueueAdd, logout -> QueueRemove, pausa -> QueuePause.
// Las acciones QueueAdd/QueueRemove/QueuePause ya estan permitidas por AMI (clase agent).

export type QueueActionResult = { ok: boolean; message: string };

/** Interfaz de miembro de cola para un operador identificado por telefono. */
export function buildAgentQueueInterface(phoneNumber: string): string {
  return `Local/${phoneNumber}@diana-agent-dial/n`;
}

async function runQueueAction(
  action: Record<string, string | number | boolean | undefined>,
  mockMessage: string
): Promise<QueueActionResult> {
  if (env.ASTERISK_AMI_MODE === "mock") return { ok: true, message: mockMessage };
  const socket = await connectAmi();
  try {
    writeAmiAction(socket, { ...action, ActionID: `${action.Action}-${randomUUID()}` });
    const response = await readAmiResponse(socket, 6_000);
    const ok = response.response?.toLowerCase() === "success";
    return { ok, message: response.message ?? (ok ? `${action.Action} ok` : `${action.Action} rechazado`) };
  } finally {
    closeAmiSocket(socket);
  }
}

/** Agrega (o reactiva) al operador como miembro de la cola. */
export async function queueAddMember(
  queue: string,
  phoneNumber: string,
  opts?: { memberName?: string; paused?: boolean }
): Promise<QueueActionResult> {
  return runQueueAction(
    {
      Action: "QueueAdd",
      Queue: queue,
      Interface: buildAgentQueueInterface(phoneNumber),
      MemberName: opts?.memberName ?? phoneNumber,
      Paused: opts?.paused ? "true" : "false",
      StateInterface: buildAgentQueueInterface(phoneNumber)
    },
    `QueueAdd simulado (${phoneNumber} -> ${queue})`
  );
}

/** Quita al operador de la cola (logout). */
export async function queueRemoveMember(queue: string, phoneNumber: string): Promise<QueueActionResult> {
  return runQueueAction(
    { Action: "QueueRemove", Queue: queue, Interface: buildAgentQueueInterface(phoneNumber) },
    `QueueRemove simulado (${phoneNumber} <- ${queue})`
  );
}

/** Pausa/reactiva al operador sin sacarlo de la cola (descanso, wrap-up). */
export async function queuePause(
  queue: string,
  phoneNumber: string,
  paused: boolean,
  reason?: string
): Promise<QueueActionResult> {
  return runQueueAction(
    { Action: "QueuePause", Queue: queue, Interface: buildAgentQueueInterface(phoneNumber), Paused: paused ? "true" : "false", Reason: reason },
    `QueuePause simulado (${phoneNumber}=${paused})`
  );
}
