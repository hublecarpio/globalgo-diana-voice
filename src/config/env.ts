import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const envBoolean = z.preprocess((value) => {
  if (typeof value === "string") return ["1", "true", "yes", "on"].includes(value.toLowerCase());
  return value;
}, z.boolean());

function loadDotEnvFile() {
  const envPath = resolve(process.cwd(), ".env");
  if (!existsSync(envPath)) return;

  const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator === -1) continue;

    const key = trimmed.slice(0, separator).trim();
    const rawValue = trimmed.slice(separator + 1).trim();
    const value = rawValue.replace(/^["']|["']$/g, "");
    if (!process.env[key]) process.env[key] = value;
  }
}

loadDotEnvFile();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default("127.0.0.1"),
  DATABASE_URL: z.string().default("postgresql://diana:diana@localhost:5432/diana"),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  JWT_SECRET: z.string().default("dev-secret"),
  // Fase 0 seguridad: TTL del JWT (antes: sin expiracion). Formato @fastify/jwt ("12h", "7d").
  JWT_TTL: z.string().default("12h"),
  // Gate global default-deny de la API. true = toda ruta no publica exige JWT.
  // Solo apagar en emergencias o tests legacy (los tests nuevos lo cubren activado).
  API_AUTH_ENFORCED: envBoolean.default(true),
  // --- MODULO PROMOS (aislado). false = el modulo NI SIQUIERA se registra. ---
  PROMOS_ENABLED: envBoolean.default(false),
  /// Base publica del enlace del cupon (lo que se le manda al cliente).
  PROMOS_PUBLIC_BASE_URL: z.string().default("https://dianaapi.globalgo.site"),
  RETELL_API_KEY: z.string().optional(),
  // Fase 7 WhatsApp entrante: token de verificacion del webhook de Meta. El GET de
  // verificacion lo compara con hub.verify_token; el POST exige ?token=<este valor>
  // en la URL del callback. Sin configurar: fail-closed en produccion.
  WHATSAPP_VERIFY_TOKEN: z.string().optional(),
  // WhatsApp entrante VIA CHATWOOT (la via real del cliente): Chatwoot reenvia
  // message_created a /webhooks/chatwoot?token=<este valor>. Fail-closed en prod.
  CHATWOOT_WEBHOOK_TOKEN: z.string().optional(),
  // Secreto compartido para webhooks /webhooks/retell y /retell/functions/*
  // (header x-webhook-secret). Sin configurar: en produccion se RECHAZAN (fail-closed);
  // en dev/test se permiten para no romper flujos locales.
  RETELL_WEBHOOK_SECRET: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_LLM_MODEL: z.string().default("gpt-4.1-mini"),
  OPENAI_LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  OPENAI_ADAPTIVE_ROUTING_ENABLED: envBoolean.default(true),
  OPENAI_REASONING_MODEL: z.string().default("gpt-5.6-sol"),
  OPENAI_REASONING_EFFORT: z.enum(["none", "low", "medium", "high", "xhigh", "max"]).default("low"),
  OPENAI_REASONING_TIMEOUT_MS: z.coerce.number().int().positive().default(5500),
  OPENAI_STT_MODEL: z.string().default("gpt-4o-mini-transcribe"),
  OPENAI_TTS_MODEL: z.string().default("gpt-4o-mini-tts"),
  OPENAI_TTS_VOICE: z.string().default("alloy"),
  VOICE_MODE: z.enum(["mock", "openai"]).default("mock"),
  VOICE_PIPELINE_MODE: z.enum(["realtime", "modular"]).default("realtime"),
  VOICE_REALTIME_ENABLED: envBoolean.default(false),
  OPENAI_REALTIME_MODEL: z.string().default("gpt-realtime-2"),
  OPENAI_REALTIME_VOICE: z.string().default("cedar"),
  OPENAI_REALTIME_VOICE_ID: z.string().optional(),
  // Voz del modo generativo: "openai" = voice-to-voice nativo (default, no cambia
  // nada existente); "elevenlabs" = el modelo genera TEXTO y ElevenLabs lo habla
  // (voz custom). Aditivo: solo actua en modo generativo cuando se elige elevenlabs.
  VOICE_REALTIME_TTS: z.enum(["openai", "elevenlabs"]).default("openai"),
  ELEVENLABS_API_KEY: z.string().optional(),
  ELEVENLABS_VOICE_ID: z.string().default("tr5ebeJkokcYWKLIWXxN"),
  ELEVENLABS_MODEL: z.string().default("eleven_flash_v2_5"),
  OPENAI_REALTIME_SPEED: z.coerce.number().min(0.25).max(1.5).default(1),
  OPENAI_REALTIME_REASONING_EFFORT: z.enum(["minimal", "low", "medium", "high", "xhigh"]).default("minimal"),
  OPENAI_REALTIME_TIMEOUT_MS: z.coerce.number().default(15000),
  REALTIME_TRANSCRIBE_MODEL: z.string().default("gpt-4o-mini-transcribe"),
  REALTIME_TRANSCRIBE_LANGUAGE: z.string().default("es"),
  VOICE_VAD_TYPE: z.enum(["semantic_vad", "server_vad"]).default("server_vad"),
  VOICE_VAD_EAGERNESS: z.enum(["low", "medium", "high", "auto"]).default("medium"),
  VOICE_VAD_SILENCE_MS: z.coerce.number().default(320),
  VOICE_VAD_THRESHOLD: z.coerce.number().default(0.42),
  VOICE_NOISE_REDUCTION: z.enum(["near_field", "far_field", "off"]).default("near_field"),
  VOICE_AUDIO_GATE_ENABLED: envBoolean.default(true),
  VOICE_AUDIO_GATE_MODE: z.enum(["signal", "feed", "off"]).default("signal"),
  VOICE_ORCHESTRATION_MODE: z.enum(["generative", "flow"]).default("generative"),
  SCRIPT_AUDIO_DIR: z.string().default("storage/scripts"),
  VOICE_RECORDING_ENABLED: envBoolean.default(true),
  VOICE_RECORDING_DIR: z.string().default("storage/recordings"),
  // Base publica para componer recording_url en las respuestas de /v1 y en los
  // webhooks. Sin configurar, recording_url va como ruta relativa.
  VOICE_API_PUBLIC_BASE_URL: z.string().url().optional(),
  VOICE_AUDIO_MIN_RMS: z.coerce.number().default(260),
  VOICE_AUDIO_NOISE_MULTIPLIER: z.coerce.number().default(1.8),
  VOICE_AUDIO_SPEECH_START_FRAMES: z.coerce.number().default(2),
  VOICE_AUDIO_HANGOVER_FRAMES: z.coerce.number().default(18),
  VOICE_REALTIME_OUTPUT_FORMAT: z.enum(["pcm16", "pcmu"]).default("pcm16"),
  VOICE_REALTIME_PCM_SAMPLE_RATE: z.coerce.number().default(24000),
  VOICE_BARGE_IN_MIN_PLAYBACK_MS: z.coerce.number().default(120),
  VOICE_BARGE_IN_MIN_PENDING_MS: z.coerce.number().default(40),
  VOICE_OUTPUT_GAIN: z.coerce.number().default(0.86),
  VOICE_PLAYBACK_PREBUFFER_MS: z.coerce.number().default(120),
  VOICE_AUDIO_LOOKAHEAD_FRAMES: z.coerce.number().int().min(0).default(3),
  VOICE_PRECONNECT_ENABLED: envBoolean.default(true),
  VOICE_PRECONNECT_TTL_MS: z.coerce.number().default(90_000),
  OUTBOUND_RETRY_ENABLED: envBoolean.default(true),
  OUTBOUND_MIN_ATTEMPTS: z.coerce.number().default(5),
  OUTBOUND_RETRY_DELAYS_SECONDS: z.string().default("90,300,900,3600"),
  // Fase B0 (analitica): worker de rollup incremental + cache de KPIs.
  ANALYTICS_ROLLUP_ENABLED: envBoolean.default(true),
  ANALYTICS_ROLLUP_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  ANALYTICS_LIVE_CACHE_TTL_SECONDS: z.coerce.number().int().min(1).default(15),
  TRANSFER_NUMBER: z.string().optional(),
  CALLCENTER_MAX_CONCURRENT: z.coerce.number().int().min(1).max(64).default(3),
  // Tope de sesiones de voz simultaneas de la app. 0 = SIN limite (conducta
  // actual). Debe quedar por DEBAJO de los pares RTP publicados: cada pata de
  // audio contra el troncal consume 2 puertos (RTP + RTCP), asi que
  // pares = (ASTERISK_RTP_END - ASTERISK_RTP_START + 1) / 2.
  VOICE_MAX_CONCURRENT_SESSIONS: z.coerce.number().int().min(0).max(64).default(0),
  // Ventana para no contar sesiones zombis (ACTIVE sin endedAt) en el conteo.
  VOICE_CONCURRENCY_STALE_MS: z.coerce.number().int().positive().default(900_000),
  CALLCENTER_RING_TIMEOUT_MS: z.coerce.number().default(35_000),
  // Fase A2: modo de marcado bulk por defecto. "queue" pone a cada contestado en
  // ESPERA CON MUSICA (app_queue) hasta que el operador quede libre; nadie se
  // cuelga. "transfer_first_answer" es el legacy (primer contestado gana el puente).
  CALLCENTER_BULK_MODE: z.enum(["queue", "transfer_first_answer"]).default("queue"),
  // Nombre de la cola de Asterisk (app_queue) a la que se redirige al contestar.
  CALLCENTER_QUEUE_NAME: z.string().default("diana-cobranza"),
  // Voice API white-label (/v1): kill-switch del marcado saliente. true = conducta
  // actual (se origina). false = toda peticion a POST /v1/calls se rechaza con 403
  // sin crear sesion ni llamada (corte de emergencia por API key comprometida).
  VOICEAPI_DIALING_ENABLED: envBoolean.default(true),
  // Lista blanca de destinos de /v1 separada por comas. VACIA = sin restriccion
  // (compatibilidad con lo actual). Se comparan numeros NORMALIZADOS, asi que da
  // igual escribirlos con +, espacios o guiones: "+51 956 763 583,51999888777".
  VOICEAPI_ALLOWED_DESTINATIONS: z.string().default(""),
  STT_PROVIDER: z.enum(["auto", "openai", "deepgram"]).default("openai"),
  DEEPGRAM_API_KEY: z.string().optional(),
  DEEPGRAM_STT_MODEL: z.string().default("nova-3"),
  DEEPGRAM_STT_LANGUAGE: z.string().default("es"),
  DEEPGRAM_ENDPOINTING_MS: z.coerce.number().default(550),
  TTS_PROVIDER: z.enum(["auto", "openai", "cartesia", "edge"]).default("edge"),
  CARTESIA_API_KEY: z.string().optional(),
  CARTESIA_VERSION: z.string().default("2025-04-16"),
  CARTESIA_TTS_MODEL: z.string().default("sonic-2"),
  CARTESIA_TTS_VOICE_ID: z.string().optional(),
  CARTESIA_TTS_SPEED: z.enum(["slow", "normal", "fast"]).default("normal"),
  EDGE_TTS_VOICE: z.string().default("es-PE-CamilaNeural"),
  EDGE_TTS_RATE: z.string().default("+0%"),
  EDGE_TTS_PITCH: z.string().default("+0Hz"),
  ASTERISK_AUDIOSOCKET_ENABLED: envBoolean.default(true),
  ASTERISK_AUDIOSOCKET_HOST: z.string().default("0.0.0.0"),
  ASTERISK_AUDIOSOCKET_PORT: z.coerce.number().default(9092),
  ASTERISK_AUDIOSOCKET_TARGET: z.string().default("127.0.0.1:9092"),
  ASTERISK_ALIAS: z.string().default("GINA2"),
  ASTERISK_ACCOUNT: z.string().default("51904341408"),
  ASTERISK_URI: z.string().default("conecta-bit.3nx.co"),
  ASTERISK_CALLER_ID: z.string().default("51904341408"),
  // Pool de DIDs de salida separados por coma para rotar el caller ID por
  // llamada (evita bloqueos por sobreuso de un solo numero). Vacio = un solo numero.
  ASTERISK_CALLER_ID_POOL: z.string().optional(),
  ASTERISK_CALLER_ID_STRATEGY: z.enum(["round_robin", "random", "sticky_customer"]).default("round_robin"),
  ASTERISK_TRUNK_ENDPOINT: z.string().default("globalgo-trunk"),
  ASTERISK_PASSWORD_SECRET: z.string().default("ASTERISK_SIP_PASSWORD"),
  ASTERISK_SIP_PASSWORD: z.string().optional(),
  ASTERISK_ORIGINATE_MODE: z.enum(["local", "direct"]).default("local"),
  ASTERISK_AMI_MODE: z.enum(["real", "mock"]).default("real"),
  ASTERISK_AMI_HOST: z.string().default("127.0.0.1"),
  ASTERISK_AMI_PORT: z.coerce.number().default(5038),
  ASTERISK_AMI_USERNAME: z.string().default("diana"),
  ASTERISK_AMI_PASSWORD: z.string().default("diana-ami-secret"),
  CHATWOOT_BASE_URL: z.string().optional(),
  CHATWOOT_ACCESS_TOKEN: z.string().optional(),
  CHATWOOT_ACCOUNT_ID: z.string().optional(),
  CHATWOOT_INBOX_ID: z.string().optional(),
  N8N_PORTFOLIO_URL: z.string().url().optional(),
  N8N_PORTFOLIO_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  N8N_PORTFOLIO_CACHE_TTL_MS: z.coerce.number().int().positive().default(300000),
  SMS_MODE: z.enum(["mock", "twilio", "sim7600"]).default("mock"),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_MESSAGING_SERVICE_SID: z.string().optional(),
  TWILIO_FROM_NUMBER: z.string().optional(),
  // Fase 2B-3: gateway SMS propio SIM7600 (proveedor principal operativo). URL y
  // key SOLO desde .env; nunca en codigo. El gateway NO tiene idempotencia: se
  // guarda su `id` como externalMessageId y se reconcilia por GET /sms/:id.
  SIM7600_BASE_URL: z.string().optional(),
  SIM7600_API_KEY: z.string().optional(),
  SIM7600_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  WHATSAPP_MODE: z.enum(["mock", "cloud"]).default("mock"),
  WHATSAPP_CLOUD_TOKEN: z.string().optional(),
  WHATSAPP_CLOUD_PHONE_NUMBER_ID: z.string().optional(),
  WHATSAPP_CLOUD_API_VERSION: z.string().default("v20.0"),
  // Fase 2B-2: enforcement de locks distribuidos + politica fail-closed sobre
  // efectos externos. OFF por defecto -> runExternalEffect es passthrough (misma
  // conducta single-replica de hoy). ON en produccion multi-replica con Redis.
  DISTRIBUTED_EXTERNAL_LOCKS_ENABLED: envBoolean.default(false),
  // TTL (ms) de los locks por tipo de operacion. Configurables (no hardcode);
  // ajustables con metricas. La renovacion solo aplica donde la op puede superarlos.
  LOCK_TTL_DB_MS: z.coerce.number().int().positive().default(5_000),
  LOCK_TTL_WHATSAPP_MS: z.coerce.number().int().positive().default(20_000),
  LOCK_TTL_SMS_MS: z.coerce.number().int().positive().default(20_000),
  LOCK_TTL_FOLLOWUP_MS: z.coerce.number().int().positive().default(30_000),
  // Fase 2B-3: drainer del outbox (consumidor de intenciones diferidas). OFF por
  // defecto; se activa en produccion. batch/backoff/max-intentos configurables.
  OUTBOX_DRAINER_ENABLED: envBoolean.default(false),
  OUTBOX_DRAINER_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  OUTBOX_DRAINER_BATCH: z.coerce.number().int().positive().default(10),
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().positive().default(6),
  OUTBOX_BACKOFF_BASE_MS: z.coerce.number().int().positive().default(15_000),
  OUTBOX_BACKOFF_MAX_MS: z.coerce.number().int().positive().default(3_600_000),
  // Un PROCESSING de outbox mas viejo que esto se considera huerfano (crash del
  // dueno) y es reclamable. Solo seguro porque la reconciliacion va primero.
  OUTBOX_PROCESSING_STALE_MS: z.coerce.number().int().positive().default(120_000),
  STORAGE_DRIVER: z.enum(["local", "s3", "azure"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default("storage"),
  CORS_ORIGIN: z.string().default("http://localhost:5173")
});

export const env = envSchema.parse(process.env);
