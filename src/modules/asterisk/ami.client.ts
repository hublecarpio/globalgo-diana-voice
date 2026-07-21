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

async function connectAmi(timeoutMs = 5_000) {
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
    Events: "off",
    ActionID: `login-${randomUUID()}`
  });
  const login = await readAmiResponse(socket);
  if (login.response?.toLowerCase() !== "success") {
    socket.destroy();
    throw new Error(login.message || "Login AMI rechazado");
  }
  return socket;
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
    writeAmiAction(socket, { Action: "Logoff", ActionID: `logoff-${randomUUID()}` });
    socket.end();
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
  const actionId = `originate-${randomUUID()}`;
  const dialNumber = normalizeOutboundPhoneNumber(input.phoneNumber);
  const originateChannel = buildOriginateChannel(dialNumber);
  const callerId = `"${env.ASTERISK_CALLER_ID}" <${env.ASTERISK_CALLER_ID}>`;
  const variables = [
    input.customerId ? `DIANA_CUSTOMER_ID=${input.customerId}` : undefined,
    input.callId ? `DIANA_CALL_ID=${input.callId}` : undefined,
    `DIANA_SESSION_ID=${input.sessionId}`,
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
  writeAmiAction(socket, { Action: "Logoff", ActionID: `logoff-${randomUUID()}` });
  socket.end();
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
}
