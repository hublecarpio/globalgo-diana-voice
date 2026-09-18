import net from "node:net";
import WebSocket from "ws";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import {
  ASTERISK_AUDIO_RATE,
  AudioNoiseGate,
  FRAME_DURATION_MS,
  SLIN_FRAME_BYTES,
  computeAudioEndMs,
  computeFramesDue,
  computePrebufferBytes,
  resamplePcm16,
  smoothPcm16
} from "./audio-processing.js";
import { pcm16ToUlaw, ulawToPcm16 } from "./ulaw.js";
import {
  buildRealtimeGreetingInstructions,
  buildRealtimeInstructions,
  handleRealtimeTool,
  loadRealtimeSession,
  persistRealtimeTurn,
  realtimeToolDefinitions
} from "./realtime-tools.js";
import { finishVoiceSession, runFailedOutboundFollowUp } from "./voice-orchestrator.service.js";
import { closeSession as closeListenSession, tapInbound, tapOutbound } from "./live-listen.js";
import { SessionRecorder } from "./voice-recording.js";
import { RealtimeFlowRouter, buildFlowSessionConfig, createRealtimeFlowRouter, isFlowMode } from "./realtime-router.js";
import { isElevenLabsConfigured, splitSpeakableChunks, streamElevenLabs } from "./elevenlabs.service.js";
import { getVoiceSettings, type ResolvedVoiceSettings } from "./voice-settings.service.js";

const FRAME_AUDIO = 0x10;
const SILENCE_ULAW_BYTE = 0xff;
const PLAYBACK_BURST_CAP_FRAMES = 5;

export type GateMode = "signal" | "feed" | "off";

/** VOICE_AUDIO_GATE_ENABLED=false equivale a modo off, gane quien gane en VOICE_AUDIO_GATE_MODE. */
export function resolveGateMode(enabled: boolean, mode: GateMode): GateMode {
  return enabled ? mode : "off";
}

export type OpenAIErrorReason =
  | "openai_timeout"
  | "openai_connection_refused"
  | "openai_dns_error"
  | "openai_error";

/**
 * Fase 2A: clasifica el error del WS de OpenAI en un motivo estable para
 * observabilidad, SIN reintroducir el timer manual (el timeout de handshake lo
 * emite `ws` nativamente como error). Puro: mira `code` y el mensaje. Distingue
 * como minimo timeout de error generico; ademas reconoce ECONNREFUSED y
 * ENOTFOUND/EAI_AGAIN (DNS). El failover sigue siendo idempotente e independiente
 * del motivo (solo alimenta el log y el seguimiento multicanal).
 */
export function classifyOpenAIError(error: unknown): OpenAIErrorReason {
  const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "";
  const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (code === "ETIMEDOUT" || message.includes("timed out") || message.includes("timeout")) return "openai_timeout";
  if (code === "ECONNREFUSED" || message.includes("econnrefused")) return "openai_connection_refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || message.includes("enotfound") || message.includes("getaddrinfo")) return "openai_dns_error";
  return "openai_error";
}

/** True si la emision del gate trae al menos un frame con senal (no silencio sintetico). */
export function gateEmissionHasSignal(frames: Buffer[]): boolean {
  return frames.some((frame) => !frame.every((byte) => byte === 0));
}

export const SPEECH_LIKELY_WINDOW_MS = 500;

/** Hubo voz confirmada por el gate dentro de la ventana reciente (~500ms). */
export function speechLikelyWithin(lastSignalAt: number, now: number, windowMs = SPEECH_LIKELY_WINDOW_MS): boolean {
  return lastSignalAt > 0 && now - lastSignalAt <= windowMs;
}

function encodeAudioFrame(slin: Buffer) {
  const header = Buffer.alloc(3);
  header.writeUInt8(FRAME_AUDIO, 0);
  header.writeUInt16BE(slin.length, 1);
  return Buffer.concat([header, slin]);
}

class PacedPlayer {
  private queue = Buffer.alloc(0);
  private timer: NodeJS.Timeout | null = null;
  private playbackStartedAt = 0;
  private clockStart = 0;
  private framesWrittenSinceStart = 0;
  private lastOutputSample = 0;
  private totalEnqueuedBytes = 0;
  private totalWrittenBytes = 0;
  private totalWrittenFrames = 0;
  private underrunCount = 0;
  private flushedBytes = 0;
  private responseActive = false;
  private readonly prebufferBytes = computePrebufferBytes(env.VOICE_PLAYBACK_PREBUFFER_MS);

  constructor(
    private socket: net.Socket,
    private onOutput?: (slin: Buffer) => void
  ) {}

  enqueue(slin: Buffer) {
    const output = smoothPcm16(slin, this.lastOutputSample, env.VOICE_OUTPUT_GAIN);
    // Grabacion outbound de auditoria: exactamente lo que entra a la cola de
    // reproduccion (post-smooth/gain), sin depender del ritmo de escritura.
    this.onOutput?.(output);
    this.queue = Buffer.concat([this.queue, output]);
    this.totalEnqueuedBytes += output.length;
    if (output.length >= 2) this.lastOutputSample = output.readInt16LE(output.length - 2);
    if (!this.timer && this.queue.length >= this.prebufferBytes) this.startTimer();
  }

  /** Arranca el drenado aunque la cola no llegue al prebuffer (colas cortas de fin de respuesta). */
  startDraining() {
    if (!this.timer && this.queue.length > 0) this.startTimer();
  }

  setResponseActive(active: boolean) {
    this.responseActive = active;
  }

  private startTimer() {
    this.clockStart = Date.now();
    // Se conserva entre re-arranques dentro de la misma respuesta (underruns):
    // el umbral de barge-in no debe re-armarse a mitad de una frase.
    if (!this.playbackStartedAt) this.playbackStartedAt = this.clockStart;
    this.framesWrittenSinceStart = 0;
    this.timer = setInterval(() => this.tick(), FRAME_DURATION_MS);
  }

  private stopTimer() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.responseActive) this.playbackStartedAt = 0;
    this.clockStart = 0;
    this.framesWrittenSinceStart = 0;
  }

  private tick() {
    const framesDue = computeFramesDue(this.clockStart, Date.now());
    if (this.queue.length === 0) {
      if (this.responseActive && framesDue > this.framesWrittenSinceStart) this.underrunCount += 1;
      this.stopTimer();
      return;
    }
    const availableFrames = Math.ceil(this.queue.length / SLIN_FRAME_BYTES);
    let toWrite = Math.min(framesDue - this.framesWrittenSinceStart, availableFrames, PLAYBACK_BURST_CAP_FRAMES);
    while (toWrite > 0 && this.queue.length > 0) {
      let frame = this.queue.subarray(0, SLIN_FRAME_BYTES);
      const consumedBytes = frame.length;
      this.queue = this.queue.subarray(Math.min(SLIN_FRAME_BYTES, this.queue.length));
      if (frame.length < SLIN_FRAME_BYTES) frame = Buffer.concat([frame, Buffer.alloc(SLIN_FRAME_BYTES - frame.length)]);
      if (!this.socket.destroyed) {
        this.socket.write(encodeAudioFrame(frame));
        // Contar solo los bytes reales de la cola (sin el padding del frame final)
        // para que writtenBytes - itemStartEnqueuedBytes mida audio real.
        this.totalWrittenBytes += consumedBytes;
        this.totalWrittenFrames += 1;
      }
      this.framesWrittenSinceStart += 1;
      toWrite -= 1;
    }
  }

  get pendingMs() {
    return (this.queue.length / SLIN_FRAME_BYTES) * FRAME_DURATION_MS;
  }

  /** Tiempo desde que el audio EMPIEZA A SONAR (arranque del timer), no desde el primer enqueue. */
  get playingMs() {
    return this.playbackStartedAt ? Date.now() - this.playbackStartedAt : 0;
  }

  get enqueuedBytes() {
    return this.totalEnqueuedBytes;
  }

  get writtenBytes() {
    return this.totalWrittenBytes;
  }

  flush() {
    this.flushedBytes += this.queue.length;
    this.queue = Buffer.alloc(0);
    this.lastOutputSample = 0;
    this.responseActive = false;
    this.stopTimer();
    this.playbackStartedAt = 0;
    // Resincronizar la invariante written = enqueued - cola: sin esto, cada
    // barge-in deja un deficit permanente que corrompe audio_end_ms futuros.
    this.totalEnqueuedBytes = this.totalWrittenBytes;
  }

  stop() {
    this.flush();
  }

  stats() {
    return {
      enqueuedBytes: this.totalEnqueuedBytes,
      writtenBytes: this.totalWrittenBytes,
      writtenFrames: this.totalWrittenFrames,
      pendingBytes: this.queue.length,
      flushedBytes: this.flushedBytes,
      underruns: this.underrunCount,
      prebufferBytes: this.prebufferBytes
    };
  }
}

function decodeRealtimeAudio(deltaBase64: string) {
  const audio = Buffer.from(deltaBase64, "base64");
  if (env.VOICE_REALTIME_OUTPUT_FORMAT === "pcm16") {
    return resamplePcm16(audio, env.VOICE_REALTIME_PCM_SAMPLE_RATE, ASTERISK_AUDIO_RATE);
  }
  return ulawToPcm16(audio);
}

export function buildRealtimeVoiceConfig(settings?: ResolvedVoiceSettings | null): string | { id: string } {
  // Override por-sesion (selector de voz); fallback a env = comportamiento previo.
  const customVoiceId = (settings?.openaiVoiceId ?? env.OPENAI_REALTIME_VOICE_ID)?.trim();
  const builtin = settings?.openaiVoice ?? env.OPENAI_REALTIME_VOICE;
  return customVoiceId ? { id: customVoiceId } : builtin;
}

export function buildRealtimeOutputAudioConfig(settings?: ResolvedVoiceSettings | null) {
  return {
    format: env.VOICE_REALTIME_OUTPUT_FORMAT === "pcm16"
      ? { type: "audio/pcm", rate: env.VOICE_REALTIME_PCM_SAMPLE_RATE }
      : { type: "audio/pcmu" },
    voice: buildRealtimeVoiceConfig(settings),
    speed: settings?.speed ?? env.OPENAI_REALTIME_SPEED
  };
}

function isIgnorableRealtimeError(code: unknown) {
  const normalized = String(code ?? "").toLowerCase();
  return (
    normalized === "response_cancel_not_active" ||
    normalized.includes("truncat") ||
    normalized.includes("item_not_found")
  );
}

export class RealtimeCallSession {
  private ws: WebSocket | null = null;
  private socket: net.Socket | null = null;
  private player: PacedPlayer | null = null;
  private onClose: () => void = () => undefined;
  private session: any = null;
  private closed = false;
  private attached = false;
  private greeted = false;
  private sessionConfigured = false;
  private pendingEnd: "none" | "hangup" | "transfer" = "none";
  // Hallazgo H1: guard de idempotencia del failover. Un solo failover puede
  // dispararse por varias vias casi simultaneas (handshake timeout + error del
  // WS). failoverPromise memoiza la ejecucion: la segunda invocacion reusa la
  // misma promesa en vez de correr un segundo seguimiento multicanal.
  private failoverPromise: Promise<void> | null = null;
  // Hallazgo H4/H5: handles de los timers de drenaje de despedida. Se guardan
  // para poder limpiarlos en end()/failover()/disposePrepared() y evitar que un
  // interval/timeout huerfano dispare end() sobre una sesion ya cerrada.
  private farewellPollTimer: NodeJS.Timeout | null = null;
  private farewellFinalTimer: NodeJS.Timeout | null = null;
  // Garantiza como maximo UN ciclo de drenaje: la segunda llamada a afterFarewell
  // (p.ej. response.done + requestEnd del flow) se descarta.
  private endScheduled = false;
  // Modo flow (VOICE_ORCHESTRATION_MODE=flow): la IA solo clasifica; el audio
  // sale de bloques pre-renderizados via RealtimeFlowRouter. En generative es
  // null y ningun camino nuevo se ejecuta.
  private readonly flowMode = isFlowMode();
  // Feature aditiva: en generativo, si VOICE_REALTIME_TTS=elevenlabs y hay API key,
  // el modelo produce TEXTO y ElevenLabs lo habla (voz custom). No afecta flow ni
  // el voice-to-voice nativo (default). epoch/abort para descartar TTS obsoleto en
  // barge-in.
  // Se inicializa con el default de env y se refina en start() con la voz elegida
  // en el dashboard (DB). No es readonly: el valor efectivo se resuelve por-sesion
  // ANTES de configure()/del primer turno.
  private externalTts = !this.flowMode && env.VOICE_REALTIME_TTS === "elevenlabs" && isElevenLabsConfigured();
  // Voz resuelta (DB sobre env) para esta sesion. Null hasta start().
  private voiceSettings: ResolvedVoiceSettings | null = null;
  private ttsEpoch = 0;
  private ttsAbort: AbortController | null = null;
  // Streaming de voz custom: texto acumulado sin cerrar frase, cola de frases
  // pendientes de sintetizar y flag de drenado en curso (preserva el orden).
  private ttsTextBuffer = "";
  private ttsChunkQueue: string[] = [];
  private ttsStreaming = false;
  private flowRouter: RealtimeFlowRouter | null = null;
  private log: ReturnType<typeof logger.child>;
  private recorder: SessionRecorder | null = null;
  private readonly gateMode: GateMode = resolveGateMode(env.VOICE_AUDIO_GATE_ENABLED, env.VOICE_AUDIO_GATE_MODE);
  // Ultimo instante en que el gate confirmo voz (solo modo signal): senal de
  // confianza para distinguir ruido de habla en speech_started del VAD.
  private lastSpeechSignalAt = 0;
  private noiseGate = new AudioNoiseGate({
    enabled: env.VOICE_AUDIO_GATE_ENABLED,
    minRms: env.VOICE_AUDIO_MIN_RMS,
    noiseMultiplier: env.VOICE_AUDIO_NOISE_MULTIPLIER,
    speechStartFrames: env.VOICE_AUDIO_SPEECH_START_FRAMES,
    hangoverFrames: env.VOICE_AUDIO_HANGOVER_FRAMES,
    lookaheadFrames: env.VOICE_AUDIO_LOOKAHEAD_FRAMES
  });
  // Tracking del item de audio en curso (para conversation.item.truncate).
  private currentItemId: string | null = null;
  private itemStartEnqueuedBytes = 0;
  // Tras un barge-in aceptado, descartar deltas en vuelo de la respuesta
  // cancelada hasta que el servidor cree la respuesta siguiente.
  private suppressAudioUntilNextResponse = false;
  // Telemetria de fluidez.
  private turnStartedAt = 0;
  private awaitingFirstAudioDelta = false;
  private ttfbSamplesMs: number[] = [];
  private bargeInsAccepted = 0;
  private bargeInsIgnored = 0;

  constructor(
    socket: net.Socket | null,
    private sessionId: string,
    onClose: () => void = () => undefined
  ) {
    this.log = logger.child({ sessionId });
    if (socket) this.attachSocket(socket, onClose);
  }

  /** Adjunta el AudioSocket a una sesion (preparada o no): crea el player y habilita el saludo. */
  attachSocket(socket: net.Socket, onClose: () => void): void {
    if (this.closed || this.attached) return;
    this.socket = socket;
    this.onClose = onClose;
    // Solo las sesiones adjuntadas a una llamada real graban: las preparadas
    // sin attach se descartan sin dejar archivos.
    this.recorder = new SessionRecorder(this.sessionId);
    this.player = new PacedPlayer(socket, (slin) => {
      this.recorder?.writeOutbound(slin);
      // Escucha de supervision (QA): pista saliente (lo que oye el cliente).
      tapOutbound(this.sessionId, slin);
    });
    this.attached = true;
    this.log.info({
      gateMode: this.gateMode,
      recordingEnabled: env.VOICE_RECORDING_ENABLED,
      recordingDir: env.VOICE_RECORDING_ENABLED ? this.recorder.directory : null
    }, "Sesion realtime adjuntada: audio del cliente al modelo segun gateMode");
    this.maybeGreet();
  }

  /** True si la sesion preparada sigue siendo utilizable (WS OPEN/CONNECTING, sin attach ni cierre). */
  isPreparedUsable(): boolean {
    if (this.closed || this.attached) return false;
    const state = this.ws?.readyState;
    return state === WebSocket.OPEN || state === WebSocket.CONNECTING;
  }

  async start(): Promise<boolean> {
    this.session = await loadRealtimeSession(this.sessionId);
    // Voz elegida en el dashboard (DB sobre env). Resuelta una vez por sesion,
    // antes de abrir el WS -> configure() ya usa la voz correcta. Nunca lanza.
    this.voiceSettings = await getVoiceSettings();
    // Voice API: el agente custom puede traer SU voz; pisa la global solo para
    // esta sesion. { provider, voice_id, model, speed } en ApiAgent.voice.
    const agentVoice = (this.session as any)?.apiAgent?.voice as
      | { provider?: string; voice_id?: string; model?: string; speed?: number }
      | null
      | undefined;
    if (agentVoice && typeof agentVoice === "object") {
      if (agentVoice.provider === "elevenlabs" || agentVoice.provider === "openai") this.voiceSettings.tts = agentVoice.provider;
      if (agentVoice.voice_id) {
        if (this.voiceSettings.tts === "elevenlabs") this.voiceSettings.elevenVoiceId = agentVoice.voice_id;
        else { this.voiceSettings.openaiVoice = agentVoice.voice_id; this.voiceSettings.openaiVoiceId = null; }
      }
      if (agentVoice.model && this.voiceSettings.tts === "elevenlabs") this.voiceSettings.elevenModel = agentVoice.model;
      if (typeof agentVoice.speed === "number") this.voiceSettings.speed = Math.min(1.5, Math.max(0.25, agentVoice.speed));
    }
    this.externalTts = !this.flowMode && this.voiceSettings.tts === "elevenlabs" && isElevenLabsConfigured();
    // La sesion pudo descartarse (TTL/originate fallido) mientras cargaba la DB:
    // sin este guard se abriria un WS a OpenAI que nadie cerraria jamas.
    if (this.closed) return false;
    if (!this.session) {
      this.log.warn("RealtimeCallSession: sesion no encontrada");
      return false;
    }
    if (!env.OPENAI_API_KEY) {
      this.log.error("OPENAI_API_KEY no configurada; realtime desactivado");
      return false;
    }
    this.connectOpenAI();
    return true;
  }

  pushCallerAudio(slin: Buffer) {
    // Escucha de supervision (QA): pista entrante integra, ANTES del gate y del
    // guard del WS de OpenAI, para que el supervisor oiga todo el audio del cliente.
    tapInbound(this.sessionId, slin);
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.recorder?.writeInboundRaw(slin);
    if (this.gateMode === "feed") {
      // Comportamiento historico: el gate (con lookahead) decide que audio ve el modelo.
      for (const frame of this.noiseGate.process(slin)) this.sendCallerFrame(frame);
      return;
    }
    if (this.gateMode === "signal") {
      // El gate corre en paralelo SOLO para stats y para la senal speechLikely;
      // jamas decide que escucha el modelo (la limpieza la hace OpenAI far_field).
      if (gateEmissionHasSignal(this.noiseGate.process(slin))) this.lastSpeechSignalAt = Date.now();
    }
    // signal y off: el frame ORIGINAL va integro a OpenAI, sin lookahead ni silencios sinteticos.
    this.sendCallerFrame(slin);
  }

  /** Envia un frame slin a OpenAI como u-law y lo registra como audio efectivamente alimentado. */
  private sendCallerFrame(frame: Buffer) {
    this.recorder?.writeInboundFed(frame);
    const ulaw = frame.every((byte) => byte === 0)
      ? Buffer.alloc(frame.length >> 1, SILENCE_ULAW_BYTE)
      : pcm16ToUlaw(frame);
    this.send({ type: "input_audio_buffer.append", audio: ulaw.toString("base64") });
  }

  private connectOpenAI() {
    if (this.closed) return;
    const url = `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(env.OPENAI_REALTIME_MODEL)}`;
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      handshakeTimeout: env.OPENAI_REALTIME_TIMEOUT_MS
    });
    this.ws = ws;

    // Hallazgo H1: el timeout del handshake lo cubre `handshakeTimeout` nativo del
    // ws: al expirar emite un evento `error` ("Opening handshake has timed out")
    // que ya cae en el handler de abajo y dispara failover. El setTimeout manual
    // previo duplicaba ese disparo (doble failover). Se elimina; failoverPromise
    // ademas hace idempotente cualquier disparo redundante.
    ws.on("open", () => {
      this.log.info({ model: env.OPENAI_REALTIME_MODEL, preconnected: !this.attached }, "OpenAI Realtime conectado");
      this.configure();
    });
    ws.on("message", (data) => this.onMessage(data.toString()).catch((error) => this.log.error({ error }, "Realtime message failed")));
    ws.on("error", (error) => {
      // Fase 2A: motivo especifico (timeout / connection_refused / dns_error /
      // error) recuperando la observabilidad sin el timer manual eliminado en F1.
      const reason = classifyOpenAIError(error);
      this.log.error({ error: (error as Error).message, reason }, "Error WS OpenAI");
      this.failover(reason).catch(() => undefined);
    });
    ws.on("close", () => {
      if (!this.closed) {
        this.log.warn("OpenAI cerro conexion");
        this.end("openai_closed").catch(() => undefined);
      }
    });
  }

  private configure() {
    const turnDetection = env.VOICE_VAD_TYPE === "semantic_vad"
      ? { type: "semantic_vad", eagerness: env.VOICE_VAD_EAGERNESS }
      : { type: "server_vad", silence_duration_ms: env.VOICE_VAD_SILENCE_MS, prefix_padding_ms: 160, threshold: env.VOICE_VAD_THRESHOLD };

    const audioInput = {
      format: { type: "audio/pcmu" },
      ...(env.VOICE_NOISE_REDUCTION !== "off" ? { noise_reduction: { type: env.VOICE_NOISE_REDUCTION } } : {}),
      transcription: { model: env.REALTIME_TRANSCRIBE_MODEL, language: env.REALTIME_TRANSCRIBE_LANGUAGE },
      turn_detection: turnDetection
    };

    if (this.flowMode) {
      // Modo router: mismo audio.input, salida solo texto y tool unica `clasificar`.
      this.send({ type: "session.update", session: buildFlowSessionConfig(this.session, audioInput) });
      return;
    }

    if (this.externalTts) {
      // Modo voz custom: el modelo SOLO emite texto; ElevenLabs sintetiza la voz.
      this.send({
        type: "session.update",
        session: {
          type: "realtime",
          output_modalities: ["text"],
          reasoning: { effort: env.OPENAI_REALTIME_REASONING_EFFORT },
          instructions: buildRealtimeInstructions(this.session),
          audio: { input: audioInput },
          tools: realtimeToolDefinitions(this.session),
          tool_choice: "auto"
        }
      });
      return;
    }

    this.send({
      type: "session.update",
      session: {
        type: "realtime",
        output_modalities: ["audio"],
        reasoning: { effort: env.OPENAI_REALTIME_REASONING_EFFORT },
        instructions: buildRealtimeInstructions(this.session),
        audio: {
          input: audioInput,
          output: buildRealtimeOutputAudioConfig(this.voiceSettings)
        },
        tools: realtimeToolDefinitions(this.session),
        tool_choice: "auto"
      }
    });
  }

  private async onMessage(raw: string) {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case "session.updated":
        this.sessionConfigured = true;
        this.maybeGreet();
        break;
      case "response.created":
        this.suppressAudioUntilNextResponse = false;
        break;
      case "input_audio_buffer.speech_started":
        if (this.flowMode) this.flowRouter?.onSpeechStarted();
        else this.onSpeechStarted();
        break;
      case "input_audio_buffer.speech_stopped":
        this.turnStartedAt = Date.now();
        this.awaitingFirstAudioDelta = true;
        if (this.flowMode) this.flowRouter?.onSpeechStopped();
        break;
      case "conversation.item.input_audio_transcription.completed":
        if (msg.transcript) await persistRealtimeTurn(this.session, { userText: msg.transcript });
        break;
      case "response.output_audio.delta":
      case "response.audio.delta":
        // En flow el modelo es solo texto; cualquier delta de audio inesperado se descarta.
        if (!this.flowMode) this.onAudioDelta(msg);
        break;
      case "response.output_audio.done":
      case "response.audio.done":
        this.player?.setResponseActive(false);
        this.player?.startDraining();
        break;
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done":
        if (msg.transcript) await persistRealtimeTurn(this.session, { assistantText: msg.transcript });
        break;
      case "response.output_text.delta":
      case "response.text.delta":
        // Voz custom en STREAMING: no esperamos al texto completo. Acumulamos los
        // deltas y en cuanto hay una frase cerrada la mandamos a sintetizar, de
        // modo que el audio empieza a sonar mientras el modelo sigue escribiendo.
        if (this.externalTts && typeof msg.delta === "string" && msg.delta) {
          this.ttsTextBuffer += msg.delta;
          // Umbral adaptativo: la PRIMERA frase del turno sale cuanto antes
          // (es la que fija el TTFB); a partir de ahi ya hay audio sonando que
          // da margen, asi que se usan trozos mas largos y mejor prosodia.
          const minChars = this.awaitingFirstAudioDelta ? 25 : 60;
          const [ready, rest] = splitSpeakableChunks(this.ttsTextBuffer, minChars);
          this.ttsTextBuffer = rest;
          for (const chunk of ready) this.enqueueExternalTts(chunk);
        }
        break;
      case "response.output_text.done":
      case "response.text.done":
        // Cierre del turno: persistimos el texto integro y hablamos el remanente
        // que no llego a formar frase (o todo, si no hubo deltas).
        if (this.externalTts && typeof msg.text === "string" && msg.text.trim()) {
          await persistRealtimeTurn(this.session, { assistantText: msg.text });
          const pending = this.ttsTextBuffer.trim();
          this.ttsTextBuffer = "";
          if (pending) this.enqueueExternalTts(pending);
          else if (!this.ttsChunkQueue.length && !this.ttsStreaming) this.enqueueExternalTts(msg.text);
        }
        break;
      case "response.function_call_arguments.done":
        if (this.flowMode) await this.flowRouter?.onFunctionCall(msg);
        else await this.onToolCall(msg);
        break;
      case "response.done":
        if (this.flowMode) await this.flowRouter?.onResponseDone(msg);
        this.player?.setResponseActive(false);
        this.player?.startDraining();
        this.currentItemId = null;
        this.itemStartEnqueuedBytes = this.player?.enqueuedBytes ?? 0;
        if (this.pendingEnd !== "none") {
          const action = this.pendingEnd;
          this.pendingEnd = "none";
          this.afterFarewell(action);
        }
        break;
      case "error":
        if (!isIgnorableRealtimeError(msg.error?.code)) this.log.error({ error: msg.error }, "Error OpenAI Realtime");
        break;
      default:
        break;
    }
  }

  private onAudioDelta(msg: any) {
    // Sin socket adjuntado no hay player: descartar (el saludo espera al attach, no deberia ocurrir).
    if (!this.player) return;
    if (this.suppressAudioUntilNextResponse) return;
    if (this.awaitingFirstAudioDelta && this.turnStartedAt) {
      this.ttfbSamplesMs.push(Date.now() - this.turnStartedAt);
      this.awaitingFirstAudioDelta = false;
    }
    const itemId = typeof msg.item_id === "string" && msg.item_id ? msg.item_id : null;
    if (itemId && itemId !== this.currentItemId) {
      this.currentItemId = itemId;
      this.itemStartEnqueuedBytes = this.player.enqueuedBytes;
    }
    this.player.setResponseActive(true);
    this.player.enqueue(decodeRealtimeAudio(msg.delta));
  }

  /**
   * Encola una frase para sintetizar y arranca el drenado si no hay otra en
   * curso. La cola preserva el ORDEN: las frases se sintetizan de una en una,
   * porque reproducirlas fuera de orden destrozaria la locucion.
   */
  private enqueueExternalTts(text: string) {
    const trimmed = text.trim();
    if (!trimmed || !this.player) return;
    this.ttsChunkQueue.push(trimmed);
    if (!this.ttsStreaming) void this.drainExternalTtsQueue();
  }

  /**
   * Voz custom en streaming: toma frases de la cola y las sintetiza con
   * ElevenLabs entregando el audio POR TROZOS al player conforme llega, en vez
   * de esperar al audio completo (de ahi la caida de TTFB). El epoch invalida el
   * audio en vuelo tras un barge-in: lo que llegue tarde se descarta.
   */
  private async drainExternalTtsQueue() {
    if (this.ttsStreaming || !this.player) return;
    this.ttsStreaming = true;
    try {
      while (this.ttsChunkQueue.length && !this.closed) {
        const text = this.ttsChunkQueue.shift() as string;
        const epoch = this.ttsEpoch;
        const controller = new AbortController();
        this.ttsAbort = controller;
        const startedAt = this.turnStartedAt;
        this.player.setResponseActive(true);
        await streamElevenLabs(
          text,
          (pcm) => {
            // Descarta el audio de una generacion ya invalidada (barge-in).
            if (epoch !== this.ttsEpoch || this.closed || !this.player) return;
            if (this.awaitingFirstAudioDelta && startedAt) {
              this.ttfbSamplesMs.push(Date.now() - startedAt);
              this.awaitingFirstAudioDelta = false;
            }
            this.player.enqueue(pcm);
            this.player.startDraining();
          },
          controller.signal,
          { voiceId: this.voiceSettings?.elevenVoiceId, model: this.voiceSettings?.elevenModel }
        );
        if (epoch !== this.ttsEpoch) this.ttsChunkQueue.length = 0; // barge-in: descartar lo pendiente
      }
    } finally {
      this.ttsStreaming = false;
      this.player?.startDraining();
    }
  }

  private onSpeechStarted() {
    if (!this.player) return;
    // Voz custom: barge-in aborta la sintesis en vuelo, invalida su generacion y
    // tira las frases pendientes (no tiene sentido hablar lo ya interrumpido).
    if (this.externalTts) {
      this.ttsEpoch += 1;
      this.ttsChunkQueue.length = 0;
      this.ttsTextBuffer = "";
      try { this.ttsAbort?.abort(); } catch { /* noop */ }
    }
    // Modo signal: con el player totalmente ocioso (nada sonando ni encolado) y
    // sin voz confirmada por el gate en los ultimos ~500ms, el speech_started
    // del VAD se trata como ruido. Si hay audio nuestro sonando o por sonar,
    // se respeta el flujo normal de barge-in: el gate no bloquea barge-ins reales.
    const playerActive = this.player.pendingMs > 0 || this.player.playingMs > 0;
    if (this.gateMode === "signal" && !playerActive && !speechLikelyWithin(this.lastSpeechSignalAt, Date.now())) {
      this.bargeInsIgnored += 1;
      this.log.info({ lastSpeechSignalAt: this.lastSpeechSignalAt }, "speech_started sin voz confirmada por el gate; ignorado como ruido");
      return;
    }
    // Si hay audio encolado pero aun no ha sonado nada (ventana de prebuffer),
    // cancelar es seguro: el cliente no oyo nada que se pueda cortar a medias.
    const nothingPlayedYet = this.player.pendingMs > 0 && this.player.playingMs === 0;
    if (
      nothingPlayedYet ||
      (this.player.pendingMs >= env.VOICE_BARGE_IN_MIN_PENDING_MS &&
        this.player.playingMs >= env.VOICE_BARGE_IN_MIN_PLAYBACK_MS)
    ) {
      this.bargeInsAccepted += 1;
      this.suppressAudioUntilNextResponse = true;
      if (this.currentItemId) {
        const audioEndMs = computeAudioEndMs(this.player.writtenBytes, this.itemStartEnqueuedBytes);
        this.send({
          type: "conversation.item.truncate",
          item_id: this.currentItemId,
          content_index: 0,
          audio_end_ms: audioEndMs
        });
      }
      this.currentItemId = null;
      this.itemStartEnqueuedBytes = 0;
      this.player.flush();
      this.send({ type: "response.cancel" });
    } else if (this.player.pendingMs > 0) {
      this.bargeInsIgnored += 1;
      this.log.info({
        pendingMs: Math.round(this.player.pendingMs),
        playingMs: Math.round(this.player.playingMs)
      }, "Ignorando barge-in temprano para evitar audio cortado");
    }
  }

  private maybeGreet() {
    if (this.greeted || !this.sessionConfigured || !this.attached) return;
    this.greeted = true;
    this.greet();
  }

  private greet() {
    if (this.flowMode) {
      // onCallStart del FlowEngine: el opener pre-renderizado suena de inmediato
      // (ya materializado durante el ring por prematerializeForCustomer).
      this.startFlowRouter();
      return;
    }
    this.send({
      type: "response.create",
      response: {
        instructions: buildRealtimeGreetingInstructions(this.session)
      }
    });
  }

  private startFlowRouter() {
    if (!this.flowRouter) {
      this.flowRouter = createRealtimeFlowRouter(this.session, {
        enqueuePcm: (pcm) => {
          this.player?.enqueue(pcm);
          // Bloques cortos pueden no llegar al prebuffer: drenar siempre.
          this.player?.startDraining();
        },
        flushPlayback: () => this.player?.flush(),
        playbackBusy: () => !!this.player && (this.player.pendingMs > 0 || this.player.playingMs > 0),
        lastSpeechSignalAt: () => this.lastSpeechSignalAt,
        playingMs: () => this.player?.playingMs ?? 0,
        sendEvent: (event) => this.send(event),
        runTool: (name, args) => handleRealtimeTool(this.session, name, args),
        persistDianaText: (text) => persistRealtimeTurn(this.session, { assistantText: text }),
        persistToolTurn: (name) => persistRealtimeTurn(this.session, { toolName: name, assistantText: `[tool:${name}]` }),
        requestEnd: (action) => this.afterFarewell(action),
        log: this.log
      });
    }
    this.flowRouter.onCallStart().catch((error) => this.log.error({ error }, "flow: onCallStart fallo"));
  }

  private async onToolCall(msg: any) {
    let args: Record<string, any> = {};
    try {
      args = JSON.parse(msg.arguments || "{}");
    } catch {
      args = {};
    }
    const result = await handleRealtimeTool(this.session, msg.name, args);
    await persistRealtimeTurn(this.session, { toolName: msg.name, assistantText: `[tool:${msg.name}]` });
    this.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: msg.call_id, output: result.output } });
    this.send({ type: "response.create" });
    if (result.endCall) this.pendingEnd = result.endCall;
  }

  /**
   * Hallazgo H4/H5: drenaje de la despedida con timers RASTREADOS e idempotente.
   * Antes creaba un setInterval + setTimeout locales sin guardar handles ni guard:
   * dos llamadas (p.ej. response.done + requestEnd del flow) dejaban dos intervals
   * vivos y, si la sesion cerraba por otra via, un timeout huerfano podia llamar
   * end() sobre una sesion ya cerrada. Ahora: como maximo UN poll + UN timeout
   * final, ambos guardados en this.farewellPollTimer/FinalTimer, con unref() para
   * no bloquear el cierre del proceso, y limpiados en end()/failover()/dispose().
   */
  /**
   * ¿Queda algo por sonar? Audio ya encolado en el player, o —con voz custom—
   * texto pendiente de sintetizar / una sintesis en curso. Se usa para no cortar
   * la llamada mientras la despedida todavia esta en camino.
   */
  hasPendingSpeech(): boolean {
    if ((this.player?.pendingMs ?? 0) > 0) return true;
    if (!this.externalTts) return false;
    return this.ttsStreaming || this.ttsChunkQueue.length > 0 || this.ttsTextBuffer.trim().length > 0;
  }

  private afterFarewell(action: "hangup" | "transfer") {
    if (this.endScheduled || this.closed) {
      this.log.debug({ action }, "afterFarewell ya programado o sesion cerrada; se ignora");
      return;
    }
    this.endScheduled = true;
    const started = Date.now();
    const poll = setInterval(() => {
      if (this.closed) {
        this.clearFarewellTimers();
        return;
      }
      // Espera tambien la sintesis EN VUELO: con voz custom, tras end_call la
      // despedida aun se esta generando y el player esta vacio (pendingMs=0)
      // durante ~1s. Sin este guard se colgaba antes de decirla.
      if (this.hasPendingSpeech() && Date.now() - started < 30_000) return;
      // Deja de sondear y programa el corte final una sola vez.
      if (this.farewellPollTimer) {
        clearInterval(this.farewellPollTimer);
        this.farewellPollTimer = null;
      }
      if (this.farewellFinalTimer) return;
      this.farewellFinalTimer = setTimeout(() => {
        this.farewellFinalTimer = null;
        if (!this.closed) this.end(action === "transfer" ? "transfer_requested" : "agent_hangup").catch(() => undefined);
      }, 500);
      this.farewellFinalTimer.unref?.();
    }, 100);
    this.farewellPollTimer = poll;
    this.farewellPollTimer.unref?.();
  }

  /** Hallazgo H4/H5: limpieza idempotente de los timers de despedida. */
  private clearFarewellTimers(): void {
    if (this.farewellPollTimer) {
      clearInterval(this.farewellPollTimer);
      this.farewellPollTimer = null;
    }
    if (this.farewellFinalTimer) {
      clearTimeout(this.farewellFinalTimer);
      this.farewellFinalTimer = null;
    }
  }

  /**
   * Hallazgo H1: failover estrictamente idempotente. Varias vias pueden pedir
   * failover casi a la vez (timeout del handshake + evento error del WS). La
   * primera invocacion crea failoverPromise; las siguientes reusan esa misma
   * promesa, de modo que runFailedOutboundFollowUp corre COMO MAXIMO una vez por
   * sesion y no se dispara un segundo seguimiento multicanal.
   */
  private failover(reason: string): Promise<void> {
    if (this.failoverPromise) {
      this.log.debug({ reason }, "Failover ya en curso; se ignora disparo redundante");
      return this.failoverPromise;
    }
    this.failoverPromise = this.executeFailover(reason);
    return this.failoverPromise;
  }

  private async executeFailover(reason: string) {
    if (!this.attached) {
      // Sesion preparada sin attach: descartar en silencio; el AudioSocket aun
      // puede llegar y seguira el camino frio (o legacy) sin follow-up prematuro.
      this.log.warn({ reason }, "Preconexion realtime fallida; descartando sesion preparada");
      this.disposePrepared(reason);
      return;
    }
    this.log.warn({ reason }, "Realtime no disponible; disparando seguimiento multicanal");
    try {
      await runFailedOutboundFollowUp({ sessionId: this.sessionId, reason });
    } catch (error) {
      this.log.error({ error }, "Fallo seguimiento multicanal");
    }
    await this.end(reason);
  }

  private send(obj: unknown) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  private fluencySummary() {
    const sorted = [...this.ttfbSamplesMs].sort((a, b) => a - b);
    const count = sorted.length;
    return {
      ttfb: {
        count,
        p50: count ? sorted[Math.floor((count - 1) / 2)] : 0,
        max: count ? sorted[count - 1] : 0
      },
      bargeInsAccepted: this.bargeInsAccepted,
      bargeInsIgnored: this.bargeInsIgnored,
      underruns: this.player?.stats().underruns ?? 0,
      recoveredFrames: this.noiseGate.stats().recoveredFrames
    };
  }

  /**
   * Descarta una sesion preparada NO adjuntada: cierra el WS en silencio, sin
   * finishVoiceSession ni frame de terminacion de AudioSocket (no hay socket).
   */
  disposePrepared(reason: string): void {
    if (this.closed || this.attached) return;
    this.closed = true;
    this.clearFarewellTimers();
    removePreparedEntry(this.sessionId);
    this.log.info({ reason }, "Descartando sesion realtime preparada sin attach");
    try {
      // terminate() tambien aborta handshakes en CONNECTING.
      this.ws?.terminate();
    } catch {
      // noop
    }
  }

  async end(reason: string) {
    if (this.closed) return;
    if (!this.attached) {
      this.disposePrepared(reason);
      return;
    }
    this.closed = true;
    // Voz custom: abortar cualquier sintesis ElevenLabs en vuelo.
    this.ttsEpoch += 1;
    try { this.ttsAbort?.abort(); } catch { /* noop */ }
    // Hallazgo H4/H5: cancelar cualquier timer de despedida en vuelo antes de
    // cerrar, para que ni el poll ni el timeout final actuen sobre la sesion ya
    // cerrada (aunque end() ya es idempotente, esto libera los handles).
    this.clearFarewellTimers();
    // Capturar stats antes de stop(): el flush del player altera pending/enqueued.
    const playback = this.player?.stats();
    const fluency = this.fluencySummary();
    const flow = this.flowRouter?.summary() ?? null;
    this.flowRouter?.dispose();
    this.player?.stop();
    const recording = this.recorder ? await this.recorder.close() : null;
    this.log.info({
      reason,
      gateMode: this.gateMode,
      audioGate: this.noiseGate.stats(),
      playback,
      fluency,
      ...(flow ? { flow } : {}),
      recording
    }, "Cerrando RealtimeCallSession");
    try {
      this.ws?.close();
    } catch {
      // noop
    }
    // Transferencia a operador humano: puentear ANTES de tocar el socket. El
    // Redirect saca el canal de AudioSocket; enviar el frame de terminacion
    // aqui colgaria la llamada en vez de transferirla.
    let transferred = false;
    if (reason === "transfer_requested" && env.TRANSFER_NUMBER?.trim()) {
      try {
        const { redirectSessionToOperator } = await import("../asterisk/ami.client.js");
        const result = await redirectSessionToOperator(this.sessionId);
        transferred = result.ok;
        this.log.info({ result }, "Transferencia de llamada a operador humano");
      } catch (error) {
        this.log.warn({ error }, "Puente a operador fallo; se cuelga con despedida ya dicha");
      }
    }
    if (this.socket && !this.socket.destroyed) {
      try {
        if (!transferred) this.socket.write(Buffer.from([0x00, 0x00, 0x00]));
        this.socket.end();
      } catch {
        // noop
      }
    }
    // Cierra la escucha de supervision: el WS del supervisor se cierra al terminar la sesion.
    closeListenSession(this.sessionId);
    await finishVoiceSession(this.sessionId, "COMPLETED").catch(() => undefined);
    this.onClose();
  }
}

type PreparedEntry = { session: RealtimeCallSession; timer: NodeJS.Timeout };

const preparedSessions = new Map<string, PreparedEntry>();

function removePreparedEntry(sessionId: string) {
  const entry = preparedSessions.get(sessionId);
  if (!entry) return;
  clearTimeout(entry.timer);
  preparedSessions.delete(sessionId);
}

/**
 * Pre-conecta una sesion realtime mientras timbra el telefono: crea la sesion
 * sin socket, carga datos y conecta/configura OpenAI. Fire-and-forget: nunca
 * lanza. Al expirar el TTL sin attach se descarta en silencio.
 */
export function prepareRealtimeSession(sessionId: string): void {
  try {
    if (!env.VOICE_PRECONNECT_ENABLED || !env.OPENAI_API_KEY) return;
    if (preparedSessions.has(sessionId)) return;

    const session = new RealtimeCallSession(null, sessionId);
    const timer = setTimeout(() => {
      preparedSessions.delete(sessionId);
      session.disposePrepared("preconnect_ttl_expired");
    }, env.VOICE_PRECONNECT_TTL_MS);
    timer.unref?.();
    preparedSessions.set(sessionId, { session, timer });

    session.start()
      .then((started) => {
        if (!started) {
          removePreparedEntry(sessionId);
          session.disposePrepared("preconnect_start_failed");
        }
      })
      .catch((error) => {
        logger.error({ error, sessionId }, "prepareRealtimeSession failed");
        removePreparedEntry(sessionId);
        session.disposePrepared("preconnect_start_error");
      });
  } catch (error) {
    logger.error({ error, sessionId }, "prepareRealtimeSession failed");
  }
}

/**
 * Devuelve y retira del registro la sesion preparada si su WS sigue
 * OPEN/CONNECTING y no expiro; limpia el TTL. Si no hay utilizable, null.
 */
export function takePreparedRealtimeSession(sessionId: string): RealtimeCallSession | null {
  const entry = preparedSessions.get(sessionId);
  if (!entry) return null;
  removePreparedEntry(sessionId);
  if (!entry.session.isPreparedUsable()) {
    entry.session.disposePrepared("preconnect_stale");
    return null;
  }
  return entry.session;
}
