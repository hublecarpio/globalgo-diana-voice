import net from "node:net";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import {
  attachAudioSocketToSession,
  buildInitialVoiceGreeting,
  finishVoiceSession,
  processVoiceTurn,
  startVoiceSession
} from "../voice/voice-orchestrator.service.js";
import { synthesizeSpeech, transcribePcm16leBase64 } from "../voice/openai-audio.service.js";
import { smoothPcm16 } from "../voice/audio-processing.js";
import { RealtimeCallSession, takePreparedRealtimeSession } from "../voice/realtime-session.js";
import { notifyBulkSessionAttached } from "../voice/bulk-dialer.js";
import { closeSession as closeListenSession, tapInbound } from "../voice/live-listen.js";
import { redirectSessionToOperator, redirectSessionToTarget } from "./ami.client.js";
import * as callcenterAudit from "../callcenter/callcenter.audit.js";

type AudioSocketState = {
  server?: net.Server;
  started: boolean;
  connections: number;
  frames: number;
  port: number;
  host: string;
};

type ConnectionState = {
  buffer: Buffer;
  sessionId: string;
  channelId: string;
  audioSocketUuid?: string;
  greeted: boolean;
  greetingInFlight: boolean;
  audioChunks: Buffer[];
  audioBytes: number;
  silenceFrames: number;
  speechFrames: number;
  transcribing: boolean;
  mode: "legacy" | "realtime";
  realtime?: RealtimeCallSession;
  keepAlive?: NodeJS.Timeout;
  finished: boolean;
  // Observabilidad preventiva del formato AudioSocket: frames de audio (0x10)
  // cuyo payload no mide EXPECTED_AUDIO_FRAME_BYTES. Solo se OBSERVA (no se
  // valida ni se descarta): un contador acumulado + un flag para loguear solo el
  // primero por sesion (rate-limit), con resumen al cerrar.
  unexpectedFrameSizes: number;
  unexpectedFrameLogged: boolean;
};

export const audioSocketState: AudioSocketState = {
  started: false,
  connections: 0,
  frames: 0,
  port: env.ASTERISK_AUDIOSOCKET_PORT,
  host: env.ASTERISK_AUDIOSOCKET_HOST
};

const MIN_SPEECH_BYTES = 3_200;
const MIN_SPEECH_FRAMES = 4;
const END_OF_TURN_SILENCE_FRAMES = 8;
// slin16 8kHz mono a 20ms/frame = 320 bytes. Es el tamaño esperado de un frame
// de audio AudioSocket (0x10) con la config actual. Solo se usa para OBSERVAR
// desviaciones (ver ConnectionState.unexpectedFrameSizes); no se valida ni se
// altera el pipeline de audio en esta fase.
const EXPECTED_AUDIO_FRAME_BYTES = 320;

function encodeFrame(type: number, payload: Buffer) {
  const header = Buffer.alloc(3);
  header.writeUInt8(type, 0);
  header.writeUInt16BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeSocket(socket: net.Socket, frame: Buffer) {
  return new Promise<void>((resolve, reject) => {
    if (socket.destroyed) return resolve();
    socket.write(frame, (error) => error ? reject(error) : resolve());
  });
}

function decodeTextPayload(payload: Buffer) {
  const text = payload.toString("utf8").trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as { text?: string };
      return parsed.text ?? null;
    } catch {
      return null;
    }
  }
  if (text.startsWith("TEXT:")) return text.slice(5).trim();
  if (/^[\x09\x0a\x0d\x20-\x7e]+$/.test(text)) return text;
  return null;
}

function uuidFromAudioSocketPayload(payload: Buffer) {
  if (payload.length !== 16) return null;
  const hex = payload.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function looksLikeAudioSocketFrame(chunk: Buffer) {
  if (chunk.length < 1) return false;
  const type = chunk.readUInt8(0);
  if (![0x00, 0x01, 0x03, 0x10, 0x12, 0x20, 0xff].includes(type)) return false;
  if (chunk.length < 3) return true;
  const length = chunk.readUInt16BE(1);
  return length <= 65_535;
}

async function processPayload(socket: net.Socket, sessionId: string, payload: Buffer) {
  const text = decodeTextPayload(payload);
  if (!text) return;

  const result = await processVoiceTurn({ sessionId, text });
  await sendSpeech(socket, result.response.text);
}

async function sendSpeech(socket: net.Socket, text: string) {
  const audio = await synthesizeSpeech({ text, responseFormat: "pcm" });
  const pcm = smoothPcm16(Buffer.from(audio.audioBase64, "base64"), 0, env.VOICE_OUTPUT_GAIN);
  const chunkSize = 320;
  const startedAt = Date.now();
  let frameIndex = 0;
  logger.info({ provider: audio.provider, voice: audio.voice, bytes: pcm.length }, "AudioSocket sending speech");
  for (let offset = 0; offset < pcm.length; offset += chunkSize) {
    let frame = pcm.subarray(offset, offset + chunkSize);
    if (frame.length < chunkSize) frame = Buffer.concat([frame, Buffer.alloc(chunkSize - frame.length)]);
    await writeSocket(socket, encodeFrame(0x10, frame));
    frameIndex += 1;
    const delay = startedAt + (frameIndex * 20) - Date.now();
    if (delay > 0) await sleep(delay);
  }
  logger.info({ provider: audio.provider, voice: audio.voice, bytes: pcm.length }, "AudioSocket speech sent");
}

async function sendSilence(socket: net.Socket, durationMs = 600) {
  const bytesPerSecond = 8_000 * 2;
  const totalBytes = Math.floor((bytesPerSecond * durationMs) / 1000);
  const chunkSize = 320;
  const silence = Buffer.alloc(totalBytes);
  for (let offset = 0; offset < silence.length; offset += chunkSize) {
    await writeSocket(socket, encodeFrame(0x10, silence.subarray(offset, offset + chunkSize)));
    await sleep(20);
  }
}

function startSilenceKeepAlive(socket: net.Socket, state: ConnectionState) {
  if (state.keepAlive) return;
  state.keepAlive = setInterval(() => {
    if (socket.destroyed || state.mode === "realtime" || state.greetingInFlight || state.transcribing) return;
    sendSilence(socket, 120).catch((error) => logger.warn({ error }, "AudioSocket silence keepalive failed"));
  }, 500);
}

function stopSilenceKeepAlive(state: ConnectionState) {
  if (!state.keepAlive) return;
  clearInterval(state.keepAlive);
  state.keepAlive = undefined;
}

async function sendGreeting(socket: net.Socket, state: ConnectionState) {
  if (state.greeted || state.greetingInFlight) return;
  state.greetingInFlight = true;
  state.greeted = true;
  try {
    const greeting = await buildInitialVoiceGreeting(state.sessionId);
    await sendSpeech(socket, greeting);
  } finally {
    state.greetingInFlight = false;
  }
}

async function startLegacyConversation(socket: net.Socket, state: ConnectionState, initialSilenceMs = 240) {
  state.mode = "legacy";
  startSilenceKeepAlive(socket, state);
  await sendSilence(socket, initialSilenceMs);
  await sendGreeting(socket, state);
}

function frameEnergy(payload: Buffer) {
  if (payload.length < 2) return 0;
  let total = 0;
  const samples = Math.floor(payload.length / 2);
  for (let offset = 0; offset + 1 < payload.length; offset += 2) {
    total += Math.abs(payload.readInt16LE(offset));
  }
  return total / samples;
}

async function processBufferedSpeech(socket: net.Socket, state: ConnectionState) {
  if (state.transcribing || state.audioBytes < MIN_SPEECH_BYTES) return;
  state.transcribing = true;
  const pcm = Buffer.concat(state.audioChunks);
  state.audioChunks = [];
  state.audioBytes = 0;
  state.silenceFrames = 0;
  state.speechFrames = 0;

  try {
    const transcript = await transcribePcm16leBase64({
      audioBase64: pcm.toString("base64"),
      sampleRate: 8000,
      prompt: "Conversacion telefonica peruana de cobranza. Palabras esperadas: si, no, pagar, manana, Yape, comprobante, asesor, robot."
    });
    const text = transcript.text.trim();
    logger.info({ sessionId: state.sessionId, text, bytes: pcm.length }, "AudioSocket speech transcribed");
    if (text.length >= 2) {
      await processPayload(socket, state.sessionId, Buffer.from(`TEXT:${text}`, "utf8"));
    }
  } catch (error: any) {
    logger.warn({ error: error.message ?? error, sessionId: state.sessionId }, "AudioSocket transcription failed");
    await sendSpeech(socket, "Disculpa, se corto un poco. Repiteme en una frase y seguimos.");
  } finally {
    state.transcribing = false;
  }
}

function processAudioFrame(socket: net.Socket, state: ConnectionState, payload: Buffer) {
  if (state.mode === "realtime" && state.realtime) {
    state.realtime.pushCallerAudio(Buffer.from(payload));
    return;
  }
  // Escucha de supervision (QA) en el camino legacy: tap de la pista entrante.
  // La pista saliente legacy (voz de DIANA) no pasa por aqui; ver limitaciones.
  tapInbound(state.sessionId, payload);
  if (state.greetingInFlight) return;
  const energy = frameEnergy(payload);
  const isSpeech = energy > 450;
  if (isSpeech) {
    state.audioChunks.push(payload);
    state.audioBytes += payload.length;
    state.speechFrames += 1;
    state.silenceFrames = 0;
    return;
  }
  if (state.speechFrames > 0) {
    state.audioChunks.push(payload);
    state.audioBytes += payload.length;
    state.silenceFrames += 1;
  }
  if (state.speechFrames >= MIN_SPEECH_FRAMES && state.silenceFrames >= END_OF_TURN_SILENCE_FRAMES) {
    processBufferedSpeech(socket, state).catch((error) => logger.error({ error }, "AudioSocket buffered speech failed"));
  }
}

function processFramedBuffer(socket: net.Socket, chunk: Buffer, state: ConnectionState) {
  state.buffer = Buffer.concat([state.buffer, chunk]);
  while (state.buffer.length >= 3) {
    const type = state.buffer.readUInt8(0);
    const length = state.buffer.readUInt16BE(1);
    if (state.buffer.length < 3 + length) return;
    const payload = state.buffer.subarray(3, 3 + length);
    state.buffer = state.buffer.subarray(3 + length);
    audioSocketState.frames += 1;
    if (type === 0x00 || type === 0xff) {
      if (state.realtime) state.realtime.end("audiosocket_terminate").catch((error) => logger.error({ error }, "Realtime finish failed"));
      else if (!state.finished) {
        state.finished = true;
        finishVoiceSession(state.sessionId, "COMPLETED").catch((error) => logger.error({ error }, "AudioSocket finish failed"));
      }
      socket.end();
      return;
    }
    if (type === 0x01) {
      const uuid = uuidFromAudioSocketPayload(payload);
      if (uuid) {
        state.audioSocketUuid = uuid;
        attachAudioSocketToSession({
          sessionId: uuid,
          channelId: state.channelId,
          remoteAddress: socket.remoteAddress
        }).then(async (session) => {
          if (session) state.sessionId = session.id;
          logger.info({ sessionId: state.sessionId, audioSocketUuid: uuid, linked: Boolean(session?.customerId) }, "AudioSocket UUID received");

          // Voice API: si la sesion nacio de POST /v1/calls, marcar contestada y
          // disparar el webhook call_started (no-op para sesiones de cobranza).
          import("../voiceapi/voice-api.service.js")
            .then(({ notifyApiCallAttached }) => notifyApiCallAttached(state.sessionId))
            .catch(() => undefined);

          // Call center bulk: si la sesion pertenece a un grupo, la primera en
          // contestar se puentea al operador humano; las demas se cortan.
          const bulkDecision = await notifyBulkSessionAttached(state.sessionId);
          if (bulkDecision) {
            // Auditoria: el cliente contesto (attach = ANSWERED).
            callcenterAudit.markAnsweredBySession(state.sessionId).catch(() => undefined);
          }
          if (bulkDecision === "queue") {
            // Fase A2: el cliente contesto y va a la COLA con espera y musica.
            // Nadie se cuelga aunque contesten varios; el operador los toma de a
            // uno. El Redirect saca el canal de AudioSocket -> igual que el
            // transfer: no enviar frame de terminacion ni colgar; solo cerrar
            // nuestro lado y descartar la sesion realtime preconectada.
            const result = await redirectSessionToTarget(state.sessionId, { kind: "queue", queue: env.CALLCENTER_QUEUE_NAME }).catch((error: any) => ({
              ok: false as const, message: error?.message ?? "redirect fallo"
            }));
            logger.info({ sessionId: state.sessionId, result }, "Bulk dialer: cliente enviado a la cola con espera");
            if (result.ok) {
              takePreparedRealtimeSession(state.sessionId)?.disposePrepared("bulk_queued");
              state.finished = true;
              finishVoiceSession(state.sessionId, "COMPLETED").catch((error) => logger.error({ error }, "Bulk queue finish failed"));
              return;
            }
            // Sin cola posible: continuar con el flujo normal de DIANA como fallback.
          } else if (bulkDecision === "transfer") {
            const result = await redirectSessionToOperator(state.sessionId).catch((error: any) => ({
              ok: false as const, message: error?.message ?? "redirect fallo"
            }));
            logger.info({ sessionId: state.sessionId, result }, "Bulk dialer: puente al operador");
            callcenterAudit.markTransferredBySession(state.sessionId, result).catch(() => undefined);
            if (result.ok) {
              // El Redirect saca el canal de AudioSocket: no enviar frame de
              // terminacion (mataria la llamada); cerrar solo nuestro lado.
              // Descartar la sesion realtime preconectada para no fugar el WS de OpenAI.
              takePreparedRealtimeSession(state.sessionId)?.disposePrepared("bulk_transferred");
              state.finished = true;
              finishVoiceSession(state.sessionId, "COMPLETED").catch((error) => logger.error({ error }, "Bulk transfer finish failed"));
              return;
            }
            // Sin puente posible: continuar con el flujo normal de DIANA.
          } else if (bulkDecision === "hangup") {
            logger.info({ sessionId: state.sessionId }, "Bulk dialer: grupo ya atendido; cortando llamada");
            // Auditoria: perdedor de la carrera (contesto pero se cancela).
            callcenterAudit.markResultBySession(state.sessionId, "CANCELLED", { answered: true }).catch(() => undefined);
            takePreparedRealtimeSession(state.sessionId)?.disposePrepared("bulk_hangup");
            state.finished = true;
            finishVoiceSession(state.sessionId, "COMPLETED").catch((error) => logger.error({ error }, "Bulk hangup finish failed"));
            try {
              socket.write(Buffer.from([0x00, 0x00, 0x00]));
            } catch { /* noop */ }
            socket.end();
            return;
          }

          if (env.VOICE_REALTIME_ENABLED && env.VOICE_PIPELINE_MODE === "realtime" && env.OPENAI_API_KEY) {
            sendSilence(socket, 200).catch((error) => logger.warn({ error }, "AudioSocket initial silence failed"));
            const prepared = takePreparedRealtimeSession(state.sessionId);
            if (prepared) {
              prepared.attachSocket(socket, () => {
                if (!socket.destroyed) socket.end();
              });
              state.mode = "realtime";
              state.realtime = prepared;
              stopSilenceKeepAlive(state);
              logger.info({ sessionId: state.sessionId }, "AudioSocket attached to preconnected realtime session");
              return;
            }
            const realtime = new RealtimeCallSession(socket, state.sessionId, () => {
              if (!socket.destroyed) socket.end();
            });
            realtime.start().then((started) => {
              if (started) {
                state.mode = "realtime";
                state.realtime = realtime;
                stopSilenceKeepAlive(state);
                return;
              }
              startLegacyConversation(socket, state, 120).catch((error) => logger.error({ error }, "AudioSocket greeting failed"));
            }).catch((error) => {
              logger.error({ error }, "Realtime start failed; using legacy AudioSocket");
              startLegacyConversation(socket, state, 120).catch((greetingError) => logger.error({ error: greetingError }, "AudioSocket greeting failed"));
            });
            return;
          }
          logger.info({
            sessionId: state.sessionId,
            pipelineMode: env.VOICE_PIPELINE_MODE,
            sttProvider: env.STT_PROVIDER,
            llmProvider: env.VOICE_MODE,
            ttsProvider: env.TTS_PROVIDER
          }, "AudioSocket modular pipeline active");
          startLegacyConversation(socket, state).catch((error) => logger.error({ error }, "AudioSocket greeting failed"));
        }).catch((error) => logger.error({ error, audioSocketUuid: uuid }, "AudioSocket session attach failed"));
      }
      continue;
    }
    // Tras un puente/cierre no procesar mas audio: el canal ya no es nuestro.
    if (state.finished) continue;
    if (type === 0x10) {
      // Observabilidad preventiva (sin validar ni descartar): si el frame de
      // audio no mide lo esperado, contarlo y loguear SOLO el primero por sesion
      // para no inundar el log por-frame. El resumen acumulado va al cerrar.
      if (payload.length !== EXPECTED_AUDIO_FRAME_BYTES) {
        state.unexpectedFrameSizes += 1;
        if (!state.unexpectedFrameLogged) {
          state.unexpectedFrameLogged = true;
          logger.warn({
            event: "unexpected_audiosocket_frame_size",
            sessionId: state.sessionId,
            channelId: state.channelId,
            frameBytes: payload.length,
            expectedBytes: EXPECTED_AUDIO_FRAME_BYTES,
            mode: state.mode
          }, "AudioSocket: frame de audio con tamaño inesperado (primera ocurrencia; solo observacion)");
        }
      }
      processAudioFrame(socket, state, payload);
      continue;
    }
    processPayload(socket, state.sessionId, payload).catch((error) => logger.error({ error }, "AudioSocket payload failed"));
  }
}

export async function startAudioSocketServer() {
  if (!env.ASTERISK_AUDIOSOCKET_ENABLED || audioSocketState.started) return audioSocketState;

  const server = net.createServer(async (socket) => {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10_000);
    audioSocketState.connections += 1;
    const channelId = `${socket.remoteAddress ?? "unknown"}:${socket.remotePort ?? 0}:${Date.now()}`;
    const session = await startVoiceSession({ channelId, direction: "INBOUND", metadata: { source: "asterisk-audiosocket", remoteAddress: socket.remoteAddress } });
    const state: ConnectionState = {
      buffer: Buffer.alloc(0),
      sessionId: session.id,
      channelId,
      greeted: false,
      greetingInFlight: false,
      audioChunks: [],
      audioBytes: 0,
      silenceFrames: 0,
      speechFrames: 0,
      transcribing: false,
      mode: "legacy",
      finished: false,
      unexpectedFrameSizes: 0,
      unexpectedFrameLogged: false
    };
    logger.info({ sessionId: session.id, channelId }, "AudioSocket client connected");

    socket.on("data", (chunk) => {
      if (state.buffer.length > 0 || looksLikeAudioSocketFrame(chunk)) {
        processFramedBuffer(socket, chunk, state);
        return;
      }
      processPayload(socket, state.sessionId, chunk).catch((error) => logger.error({ error }, "AudioSocket raw payload failed"));
    });

    socket.on("close", () => {
      // Observabilidad preventiva: resumen acumulado de frames con tamaño
      // inesperado (0 en el caso sano; no se loguea para no meter ruido).
      if (state.unexpectedFrameSizes > 0) {
        logger.warn({
          event: "unexpected_audiosocket_frame_size_summary",
          sessionId: state.sessionId,
          channelId: state.channelId,
          count: state.unexpectedFrameSizes,
          expectedBytes: EXPECTED_AUDIO_FRAME_BYTES
        }, "AudioSocket: resumen de frames de audio con tamaño inesperado en la sesion");
      }
      // Cierra la escucha de supervision (idempotente; el camino realtime tambien la cierra en end()).
      closeListenSession(state.sessionId);
      if (state.keepAlive) clearInterval(state.keepAlive);
      if (state.realtime) state.realtime.end("socket_close").catch((error) => logger.error({ error }, "Realtime close finish failed"));
      else if (!state.finished) {
        state.finished = true;
        finishVoiceSession(state.sessionId, "COMPLETED").catch((error) => logger.error({ error }, "AudioSocket close finish failed"));
      }
    });

    socket.on("error", (error) => {
      logger.warn({ error }, "AudioSocket client error");
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(env.ASTERISK_AUDIOSOCKET_PORT, env.ASTERISK_AUDIOSOCKET_HOST, resolve);
  });

  audioSocketState.server = server;
  audioSocketState.started = true;
  logger.info({
    host: env.ASTERISK_AUDIOSOCKET_HOST,
    port: env.ASTERISK_AUDIOSOCKET_PORT,
    realtime: env.VOICE_REALTIME_ENABLED,
    pipelineMode: env.VOICE_PIPELINE_MODE,
    sttProvider: env.STT_PROVIDER,
    llmProvider: env.VOICE_MODE,
    ttsProvider: env.TTS_PROVIDER
  }, "AudioSocket server listening");
  return audioSocketState;
}

export async function stopAudioSocketServer() {
  if (!audioSocketState.server) return;
  await new Promise<void>((resolve, reject) => {
    audioSocketState.server?.close((error) => error ? reject(error) : resolve());
  });
  audioSocketState.server = undefined;
  audioSocketState.started = false;
}
