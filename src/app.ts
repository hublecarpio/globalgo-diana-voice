import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import Fastify from "fastify";
import { WebSocketServer } from "ws";
import { z } from "zod";
import type { Call } from "@prisma/client";
import { prisma } from "./config/database.js";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { audioSocketState } from "./modules/asterisk/audiosocket.server.js";
import { checkAsteriskAmiStatus, normalizeOutboundPhoneNumber } from "./modules/asterisk/ami.client.js";
import { chatwootAdapter } from "./modules/chatwoot/chatwoot.adapter.js";
import { canDial } from "./modules/campaigns/dialing.rules.js";
import { dashboardSummary } from "./modules/dashboard/dashboard.service.js";
import { buildRetellPrompt } from "./modules/conversation/prompt.factory.js";
import { validateIdentity } from "./modules/customers/customer.rules.js";
import { queryExternalPortfolio } from "./modules/portfolio/external-portfolio.service.js";
import { retellAdapter } from "./modules/retell/retell.adapter.js";
import { GLOBAL_BLOCK_KEYS, STAGE_BLOCK_KEYS } from "./modules/scripts/script-keys.js";
import { getScriptBlock, listScriptBlocks, renderAllPendingBlocks, renderScriptBlock, upsertScriptBlock } from "./modules/scripts/script.service.js";
import { can, type Permission, listRolePermissions } from "./modules/roles/role-policy.js";
import { OperatorError, createOperator, getOwnPresence, listOperators, setPresence, updateOperator } from "./modules/operators/operators.service.js";
import { listAudit, recordAudit } from "./modules/audit/audit.service.js";
import { recordStatusChanges, syncCustomerPromiseDates } from "./modules/customers/customer-history.service.js";
import { OPENAI_REALTIME_VOICES, getVoiceSettings, saveVoiceSettings } from "./modules/voice/voice-settings.service.js";
import { isElevenLabsConfigured } from "./modules/voice/elevenlabs.service.js";
import { smsAdapter } from "./modules/sms/sms.adapter.js";
import { checkOpenAiStatus, getVoiceProviderStatus, synthesizeSpeech, transcribeAudioBase64 } from "./modules/voice/openai-audio.service.js";
import { finishVoiceSession, getVoiceRuntimeConfig, originateCustomerAsteriskCall, processVoiceTurn, runFailedOutboundFollowUp, startVoiceSession } from "./modules/voice/voice-orchestrator.service.js";
import { LISTEN_HEADER, subscribe as subscribeListen } from "./modules/voice/live-listen.js";
import { listSessionRecordings, openRecordingStream, pickSessionRecording, readRecording, toMp3 } from "./modules/voice/recordings.service.js";
import type { RecordingEntry } from "./modules/voice/recordings.service.js";
import { whatsappAdapter } from "./modules/whatsapp/whatsapp.adapter.js";
import { CallStatus, UserRole, WhatsappTemplate } from "./shared/domain/enums.js";
import { HttpError } from "./shared/errors/http-error.js";
import { registerTraceMiddleware } from "./shared/middleware/trace.js";
import { maskDni, maskPhone } from "./shared/utils/masking.js";

/**
 * Envio del audio de una grabacion (unico lugar que sirve audio): lo usan la
 * ruta interna del CRM y las de la Voice API. Conserva exactamente la conducta
 * previa: Content-Disposition attachment + wav en stream o mp3 transcodificado.
 */
async function sendRecordingReply(reply: any, entry: RecordingEntry, filename: string, format: "wav" | "mp3") {
  reply.header("Content-Disposition", `attachment; filename="${filename}"`);
  if (format === "mp3") {
    const mp3 = await toMp3(entry.path);
    reply.type("audio/mpeg");
    return reply.send(mp3);
  }
  reply.type("audio/wav");
  return reply.send(openRecordingStream(entry));
}

// Fase 0 seguridad: rutas publicas del gate default-deny. Todo lo demas exige JWT.
const PUBLIC_ROUTES = new Set(["/health", "/ready", "/auth/login"]);
const PUBLIC_PREFIXES = ["/docs", "/p/"]; // /p/ = enlaces publicos del modulo promos
// Webhooks: no llevan JWT; se validan por secreto compartido (x-webhook-secret).
const WEBHOOK_PREFIXES = ["/webhooks/", "/retell/functions/"];

export async function buildApp() {
  const app = Fastify({ logger });

  // Produccion jamas debe arrancar con el secreto de desarrollo.
  if (env.NODE_ENV === "production" && env.JWT_SECRET === "dev-secret") {
    throw new Error("JWT_SECRET no configurado: no se puede arrancar en produccion con el default de desarrollo");
  }

  await app.register(helmet);
  await app.register(cors, { origin: env.CORS_ORIGIN === "*" ? true : env.CORS_ORIGIN });
  await app.register(rateLimit, { max: 120, timeWindow: "1 minute" });
  await app.register(jwt, { secret: env.JWT_SECRET, sign: { expiresIn: env.JWT_TTL } });
  await app.register(swagger, {
    openapi: {
      info: { title: "DIANA API", version: "0.1.0" },
      tags: [
        { name: "auth" },
        { name: "customers" },
        { name: "campaigns" },
        { name: "calls" },
        { name: "retell" },
        { name: "voice" },
        { name: "telephony" },
        { name: "roles" },
        { name: "dashboard" },
        { name: "portfolio" },
        { name: "scripts" },
        { name: "debug" }
      ]
    }
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });
  await registerTraceMiddleware(app);

  // MODULO PROMOS (opcional y desmontable): con PROMOS_ENABLED=false no se
  // registra ninguna de sus rutas. Quitarlo del todo = borrar estas 4 lineas
  // y la carpeta src/modules/promos/.
  if (env.PROMOS_ENABLED) {
    const { promoRoutes } = await import("./modules/promos/promos.routes.js");
    await app.register(promoRoutes);
  }

  // Fase B0: plugin de analitica (rollups + cache). Rutas /analytics/*.
  const { analyticsRoutes } = await import("./modules/analytics/analytics.routes.js");
  await app.register(analyticsRoutes);

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.status(error.statusCode).send({ message: error.message });
    // Errores de @fastify/jwt (token ausente/invalido/expirado) traen statusCode 401:
    // respetarlo en vez de degradarlos a 500.
    const statusCode = (error as any)?.statusCode;
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({ message: error.message });
    }
    app.log.error(error);
    return reply.status(500).send({
      message: "Internal server error",
      detail: env.NODE_ENV === "production" ? undefined : error.message
    });
  });

  // ---- Gate global default-deny (Fase 0 seguridad) --------------------------
  // Toda ruta no publica exige JWT valido. El token puede venir por header
  // Authorization o por query ?token= (EventSource/WebSocket/links de descarga
  // no pueden mandar headers). Los webhooks se validan aparte por secreto
  // compartido. API_AUTH_ENFORCED=false lo apaga (emergencia / tests legacy).
  app.addHook("onRequest", async (request: any, reply) => {
    if (!env.API_AUTH_ENFORCED) return;
    if (request.method === "OPTIONS") return; // preflight CORS
    const path = String(request.raw.url ?? "").split("?")[0];
    if (PUBLIC_ROUTES.has(path) || PUBLIC_PREFIXES.some((p) => path.startsWith(p))) return;

    if (WEBHOOK_PREFIXES.some((p) => path.startsWith(p))) {
      // WhatsApp (Meta) y Chatwoot no mandan headers custom: esas rutas se
      // autovalidan (verify_token / ?token=) — el gate las deja pasar.
      if (path.startsWith("/webhooks/whatsapp") || path.startsWith("/webhooks/chatwoot")) return;
      // Webhooks: secreto compartido. Sin secreto configurado: fail-closed en
      // produccion, permitido en dev/test (flujos locales y suite legacy).
      const secret = env.RETELL_WEBHOOK_SECRET?.trim();
      if (!secret) {
        if (env.NODE_ENV === "production") {
          return reply.status(503).send({ message: "Webhook no habilitado (secreto no configurado)" });
        }
        return;
      }
      if (request.headers["x-webhook-secret"] !== secret) {
        return reply.status(401).send({ message: "Webhook no autorizado" });
      }
      return;
    }

    // Voice API (/v1/*): autentica por API key (Bearer sk_diana_...), no por JWT.
    if (path.startsWith("/v1/")) {
      const auth = String(request.headers.authorization ?? "");
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const { verifyApiKey } = await import("./modules/voiceapi/voice-api.service.js");
      const key = await verifyApiKey(token);
      if (!key) return reply.status(401).send({ message: "API key invalida o revocada" });
      request.apiKey = key;
      return;
    }

    // Token por query para SSE/WS/descargas (EventSource y <a download> no
    // pueden adjuntar el header Authorization).
    const queryToken = (request.query as Record<string, unknown> | undefined)?.token;
    if (!request.headers.authorization && typeof queryToken === "string" && queryToken) {
      request.headers.authorization = `Bearer ${queryToken}`;
    }
    await request.jwtVerify();
  });

  app.decorate("authenticate", async (request: any) => request.jwtVerify());

  // Autorizacion por rol: verifica el JWT y exige el permiso `permission` segun la
  // matriz de roles (role-policy). Devuelve un preHandler para usar en las rutas.
  app.decorate("authorize", (permission: Permission) => async (request: any) => {
    await request.jwtVerify();
    const role = request.user?.role as UserRole | undefined;
    if (!role || !Object.values(UserRole).includes(role) || !can(role, permission)) {
      throw new HttpError(403, "No autorizado");
    }
  });

  // Rate-limit dedicado anti fuerza-bruta (el global de 120/min es demasiado laxo
  // para el login).
  app.post("/auth/login", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request: any, reply) => {
    const body = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(request.body);
    const user = await prisma.user.findUnique({ where: { email: body.email } });
    const ok = user?.active ? await bcrypt.compare(body.password, user.passwordHash) : false;
    if (!user || !ok) {
      // Fase 1 auditoria: intentos de acceso fallidos quedan registrados (con IP).
      void recordAudit({ request, action: "auth.login_failed", entityType: "auth", entityId: body.email, metadata: { email: body.email } });
      throw new HttpError(401, "Invalid credentials");
    }
    const token = app.jwt.sign({ sub: user.id, role: user.role, email: user.email });
    void recordAudit({
      request: { user: { sub: user.id, email: user.email, role: user.role }, ip: request.ip, headers: request.headers },
      action: "auth.login",
      entityType: "auth",
      entityId: user.id
    });
    return reply.send({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
  });

  app.get("/auth/me", { preHandler: [(app as any).authenticate] }, async (request: any) => {
    return { user: request.user };
  });

  app.get("/roles/permissions", async () => {
    const seeded = await prisma.rolePermission.findMany({ orderBy: [{ role: "asc" }, { permission: "asc" }] });
    return { matrix: listRolePermissions(), seeded };
  });

  // --- Operadores del call center (multioperador) --------------------------------
  // Gestion: solo ADMIN (permiso operators:manage). Presencia: el propio operador.
  const wrapOperator = async (fn: () => Promise<any>) => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof OperatorError) throw new HttpError(error.status, error.message);
      throw error;
    }
  };

  app.get("/operators", { preHandler: [(app as any).authorize("operators:manage")] }, async () =>
    wrapOperator(() => listOperators())
  );

  app.post("/operators", { preHandler: [(app as any).authorize("operators:manage")] }, async (request: any) => {
    const body = z
      .object({
        name: z.string().min(1),
        email: z.string().email(),
        password: z.string().min(6),
        phoneNumber: z.string().min(6)
      })
      .parse(request.body);
    const op = await wrapOperator(() => createOperator(body));
    void recordAudit({ request, action: "operator.create", entityType: "user", entityId: op.id, after: { name: op.name, email: op.email, phoneNumber: op.phoneNumber } });
    return op;
  });

  app.patch("/operators/:id", { preHandler: [(app as any).authorize("operators:manage")] }, async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z
      .object({
        name: z.string().min(1).optional(),
        password: z.string().min(6).optional(),
        phoneNumber: z.string().min(6).optional(),
        active: z.boolean().optional()
      })
      .parse(request.body);
    const op = await wrapOperator(() => updateOperator(id, body));
    void recordAudit({ request, action: "operator.update", entityType: "user", entityId: id, after: { ...body, password: body.password ? "[REDACTED]" : undefined } });
    return op;
  });

  // --- Usuarios del sistema (register por admin; cualquier rol) -----------------
  const sanitizeUser = (u: any) => ({ id: u.id, name: u.name, email: u.email, role: u.role, active: u.active, createdAt: u.createdAt });

  app.get("/users", { preHandler: [(app as any).authorize("users:manage")] }, async () => {
    const users = await prisma.user.findMany({ orderBy: { createdAt: "asc" } });
    return users.map(sanitizeUser);
  });

  app.post("/users", { preHandler: [(app as any).authorize("users:manage")] }, async (request: any) => {
    const body = z
      .object({
        name: z.string().min(1),
        email: z.string().email(),
        password: z.string().min(6),
        role: z.nativeEnum(UserRole),
        // Solo aplica si role=OPERADOR: telefono al que la cola marca.
        phoneNumber: z.string().min(6).optional()
      })
      .parse(request.body);
    if (body.role === UserRole.OPERADOR) {
      if (!body.phoneNumber) throw new HttpError(400, "Un operador requiere phoneNumber");
      const op = await wrapOperator(() => createOperator({ name: body.name, email: body.email, password: body.password, phoneNumber: body.phoneNumber! }));
      void recordAudit({ request, action: "user.create", entityType: "user", entityId: op.id, after: { name: op.name, email: op.email, role: op.role } });
      return op;
    }
    const email = body.email.trim().toLowerCase();
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) throw new HttpError(409, "Ya existe un usuario con ese email");
    const user = await prisma.user.create({
      data: { name: body.name.trim(), email, passwordHash: await bcrypt.hash(body.password, 10), role: body.role, active: true }
    });
    void recordAudit({ request, action: "user.create", entityType: "user", entityId: user.id, after: sanitizeUser(user) });
    return sanitizeUser(user);
  });

  app.patch("/users/:id", { preHandler: [(app as any).authorize("users:manage")] }, async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z
      .object({
        name: z.string().min(1).optional(),
        password: z.string().min(6).optional(),
        role: z.nativeEnum(UserRole).optional(),
        active: z.boolean().optional()
      })
      .parse(request.body);
    const before = await prisma.user.findUnique({ where: { id } });
    if (!before) throw new HttpError(404, "Usuario no encontrado");
    // Guardas anti-bloqueo: no puedes desactivarte ni degradarte a ti mismo, y
    // el ultimo ADMIN activo no se puede desactivar ni degradar.
    if (id === request.user.sub && (body.active === false || (body.role && body.role !== before.role))) {
      throw new HttpError(400, "No puedes desactivar o cambiar el rol de tu propia cuenta");
    }
    if (before.role === UserRole.ADMIN && (body.active === false || (body.role && body.role !== UserRole.ADMIN))) {
      const admins = await prisma.user.count({ where: { role: UserRole.ADMIN, active: true } });
      if (admins <= 1) throw new HttpError(400, "No se puede desactivar o degradar al ultimo administrador activo");
    }
    const data: Record<string, unknown> = {};
    if (body.name !== undefined) data.name = body.name.trim();
    if (body.role !== undefined) data.role = body.role;
    if (body.active !== undefined) data.active = body.active;
    if (body.password) data.passwordHash = await bcrypt.hash(body.password, 10);
    const user = await prisma.user.update({ where: { id }, data });
    void recordAudit({ request, action: "user.update", entityType: "user", entityId: id, before: sanitizeUser(before), after: sanitizeUser(user) });
    return sanitizeUser(user);
  });

  // --- Registro de auditoria: ¿quien hizo que? (ADMIN y SUPERVISOR) -------------
  app.get("/audit", { preHandler: [(app as any).authorize("audit:read")] }, async (request) => {
    const query = z
      .object({
        entityType: z.string().optional(),
        entityId: z.string().optional(),
        userId: z.string().uuid().optional(),
        action: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(500).optional()
      })
      .parse(request.query);
    return { entries: await listAudit(query) };
  });

  // ==== VOICE API (espacio white-label estilo Retell; separado de cobranzas) ====
  // Auth: API key (Bearer sk_diana_...) validada en el gate global. Las keys se
  // administran con JWT de ADMIN via /apikeys.

  app.post("/apikeys", { preHandler: [(app as any).authorize("users:manage")] }, async (request: any) => {
    const body = z.object({ name: z.string().trim().min(1) }).parse(request.body);
    const { createApiKey } = await import("./modules/voiceapi/voice-api.service.js");
    const key = await createApiKey(body.name, request.user?.sub ?? null);
    void recordAudit({ request, action: "apikey.create", entityType: "api_key", entityId: key.id, after: { name: key.name, prefix: key.prefix } });
    // El token completo se devuelve UNA sola vez.
    return key;
  });

  app.get("/apikeys", { preHandler: [(app as any).authorize("users:manage")] }, async () => {
    const keys = await prisma.apiKey.findMany({ orderBy: { createdAt: "asc" } });
    return keys.map((k) => ({ id: k.id, name: k.name, prefix: k.prefix, active: k.active, lastUsedAt: k.lastUsedAt, createdAt: k.createdAt }));
  });

  app.delete("/apikeys/:id", { preHandler: [(app as any).authorize("users:manage")] }, async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    await prisma.apiKey.update({ where: { id }, data: { active: false } });
    void recordAudit({ request, action: "apikey.revoke", entityType: "api_key", entityId: id });
    return { revoked: true };
  });

  const serializeAgent = (a: any) => ({
    agent_id: a.id,
    name: a.name,
    prompt: a.prompt,
    language: a.language,
    voice: a.voice ?? null,
    webhook_url: a.webhookUrl ?? null,
    active: a.active,
    created_at: a.createdAt,
    updated_at: a.updatedAt
  });

  const agentBodySchema = z.object({
    name: z.string().trim().min(1),
    prompt: z.string().trim().min(10),
    language: z.string().trim().default("es"),
    voice: z
      .object({
        provider: z.enum(["openai", "elevenlabs"]).optional(),
        voice_id: z.string().trim().optional(),
        model: z.string().trim().optional(),
        speed: z.coerce.number().min(0.25).max(1.5).optional()
      })
      .nullable()
      .optional(),
    webhook_url: z.string().url().nullable().optional(),
    webhook_secret: z.string().trim().nullable().optional()
  });

  app.post("/v1/agents", async (request) => {
    const body = agentBodySchema.parse(request.body);
    const agent = await prisma.apiAgent.create({
      data: {
        name: body.name,
        prompt: body.prompt,
        language: body.language,
        voice: (body.voice ?? undefined) as object | undefined,
        webhookUrl: body.webhook_url ?? undefined,
        webhookSecret: body.webhook_secret ?? undefined
      }
    });
    return serializeAgent(agent);
  });

  app.get("/v1/agents", async () => {
    const agents = await prisma.apiAgent.findMany({ where: { active: true }, orderBy: { createdAt: "asc" }, take: 200 });
    return { agents: agents.map(serializeAgent) };
  });

  app.get("/v1/agents/:id", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const agent = await prisma.apiAgent.findUnique({ where: { id } });
    if (!agent) throw new HttpError(404, "agent no encontrado");
    return serializeAgent(agent);
  });

  app.patch("/v1/agents/:id", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = agentBodySchema.partial().parse(request.body);
    const data: Record<string, unknown> = {};
    if (body.name !== undefined) data.name = body.name;
    if (body.prompt !== undefined) data.prompt = body.prompt;
    if (body.language !== undefined) data.language = body.language;
    if (body.voice !== undefined) data.voice = body.voice as object | null;
    if (body.webhook_url !== undefined) data.webhookUrl = body.webhook_url;
    if (body.webhook_secret !== undefined) data.webhookSecret = body.webhook_secret;
    const agent = await prisma.apiAgent.update({ where: { id }, data }).catch(() => null);
    if (!agent) throw new HttpError(404, "agent no encontrado");
    return serializeAgent(agent);
  });

  app.delete("/v1/agents/:id", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    await prisma.apiAgent.update({ where: { id }, data: { active: false } }).catch(() => {
      throw new HttpError(404, "agent no encontrado");
    });
    return { deleted: true };
  });

  // Idempotencia: la clave (body `idempotency_key` o header `Idempotency-Key`)
  // se RESERVA en BD antes de marcar. Reintento con la misma clave y el mismo
  // payload devuelve la llamada ya creada (header x-idempotent-replay) sin
  // originar; misma clave con payload distinto => 409.
  app.post("/v1/calls", async (request, reply) => {
    const body = z
      .object({
        agent_id: z.string().uuid(),
        to_number: z.string().trim().min(6),
        metadata: z.record(z.unknown()).optional(),
        dynamic_variables: z.record(z.unknown()).optional(),
        idempotency_key: z.string().trim().min(1).max(255).optional()
      })
      .parse(request.body);
    const headerKey = typeof request.headers["idempotency-key"] === "string" ? String(request.headers["idempotency-key"]).trim() : "";
    const idempotencyKey = body.idempotency_key ?? (headerKey || undefined);
    const { createApiCall, serializeApiCall } = await import("./modules/voiceapi/voice-api.service.js");
    try {
      const call = await createApiCall({
        agentId: body.agent_id,
        toNumber: body.to_number,
        metadata: body.metadata,
        dynamicVariables: body.dynamic_variables,
        idempotencyKey,
        apiKeyId: (request as any).apiKey?.id ?? null
      });
      if ((call as any).idempotentReplayed) reply.header("x-idempotent-replay", "true");
      return serializeApiCall(call);
    } catch (error: any) {
      throw new HttpError(typeof error?.status === "number" ? error.status : 500, error?.message ?? "Error creando la llamada");
    }
  });

  // Nota: esta lista NO trae recording_url a proposito. Resolver la grabacion
  // implica un readdir de la base mas stats por cada carpeta yyyy-mm-dd, y a 200
  // llamadas por request eso son decenas de miles de stat. El campo se publica
  // en GET /v1/calls/:id y en los webhooks, donde es una sola consulta.
  // Aislamiento por consumidor: una API key solo ve SUS llamadas. Las filas
  // historicas (api_key_id NULL, anteriores a este campo) quedan visibles para
  // no romper integraciones ya existentes; las nuevas siempre llevan dueno.
  const ownedCallWhere = (request: any, id?: string) => ({
    ...(id ? { id } : {}),
    OR: [{ apiKeyId: request.apiKey?.id ?? "" }, { apiKeyId: null }]
  });
  const assertOwnedCall = async (request: any, id: string) => {
    const call = await prisma.apiCall.findFirst({ where: ownedCallWhere(request, id) });
    if (!call) throw new HttpError(404, "call no encontrada");
    return call;
  };

  app.get("/v1/calls", async (request: any) => {
    const query = z.object({ agent_id: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(200).optional() }).parse(request.query);
    const calls = await prisma.apiCall.findMany({
      where: { ...ownedCallWhere(request), ...(query.agent_id ? { agentId: query.agent_id } : {}) },
      orderBy: { createdAt: "desc" },
      take: query.limit ?? 50
    });
    const { serializeApiCall } = await import("./modules/voiceapi/voice-api.service.js");
    return { calls: calls.map((c) => serializeApiCall(c)) };
  });

  app.get("/v1/calls/:id", async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const call = await assertOwnedCall(request, id);
    const turns = call.sessionId
      ? await prisma.voiceTurn.findMany({ where: { sessionId: call.sessionId }, orderBy: { createdAt: "asc" } })
      : [];
    const { serializeApiCall, apiCallRecordingUrl } = await import("./modules/voiceapi/voice-api.service.js");
    return serializeApiCall(call, turns, { recordingUrl: apiCallRecordingUrl(call) });
  });

  // Grabaciones disponibles de la llamada (kind + bytes). La llamada existe pero
  // sin sesion => lista vacia, no 404.
  app.get("/v1/calls/:id/recordings", async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const call = await assertOwnedCall(request, id);
    if (!call.sessionId) return { call_id: call.id, recordings: [] };
    return {
      call_id: call.id,
      recordings: listSessionRecordings(call.sessionId).map((entry) => ({ kind: entry.kind, bytes: entry.bytes }))
    };
  });

  // Descarga del audio. Sin `kind` se aplica el orden de preferencia
  // (bridge > outbound > inbound-raw > inbound-fed) y se devuelve siempre
  // X-Recording-Kind para que el consumidor sepa QUE pista recibio: no existe
  // una mezcla honesta de los dos lados en una llamada 100% IA.
  // La credencial va por header Bearer sk_diana_*: /v1 NO acepta la API key por
  // query (acabaria en logs de proxy, historial y Referer).
  app.get("/v1/calls/:id/recording", async (request: any, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const query = z
      .object({
        kind: z.enum(["inbound-raw", "inbound-fed", "outbound", "bridge"]).optional(),
        format: z.enum(["wav", "mp3"]).default("wav")
      })
      .parse(request.query ?? {});
    // La comprobacion de propiedad ya trae la llamada: no se consulta dos veces
    // y el disco solo se toca si el portador de la key es el dueno.
    const call = await assertOwnedCall(request, id);
    if (!call.sessionId) throw new HttpError(404, "call sin grabacion");
    const entry = pickSessionRecording(call.sessionId, query.kind);
    reply.header("X-Recording-Kind", entry.kind);
    return sendRecordingReply(reply, entry, `${call.id}-${entry.kind}.${query.format}`, query.format);
  });

  // GET /v1/calls/:id/events — estado de ENTREGA de los webhooks de la llamada.
  // Solo lectura del outbox por el dedupeKey ya existente (apiwh:<call_id>:<evento>):
  // no cambia el mecanismo de entrega ni reencola nada.
  app.get("/v1/calls/:id/events", async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    await assertOwnedCall(request, id);
    const { getApiCallWebhookEvents } = await import("./modules/voiceapi/voice-api.service.js");
    const view = await getApiCallWebhookEvents(id);
    if (!view) throw new HttpError(404, "call no encontrada");
    return view;
  });
  // ==== fin VOICE API ====

  // Presencia del propio operador (login / pausa / logout de la cola).
  // Fase 6: incluye la llamada ACTIVA que la cola le asigno (screen-pop): el
  // frontend del operador la sondea y abre la ficha del cliente automaticamente.
  app.get("/agents/me", { preHandler: [(app as any).authenticate] }, async (request: any) => {
    const me = await wrapOperator(() => getOwnPresence(request.user.sub));
    let activeCall: null | { sessionId: string; connectedAt: string; customerId: string | null; customerName: string | null } = null;
    if (me.phoneNumber) {
      const { getAgentActiveCall } = await import("./modules/operators/agent-screen.service.js");
      const active = await getAgentActiveCall(me.phoneNumber);
      if (active) {
        const session = await prisma.voiceSession.findUnique({
          where: { id: active.sessionId },
          select: { status: true, customer: { select: { id: true, fullName: true } } }
        });
        // Solo mostrar si la sesion sigue viva (guard extra ante eventos perdidos).
        if (session && session.status === "ACTIVE") {
          activeCall = {
            sessionId: active.sessionId,
            connectedAt: active.connectedAt,
            customerId: session.customer?.id ?? null,
            customerName: session.customer?.fullName ?? null
          };
        }
      }
    }
    return { ...me, activeCall };
  });

  app.post("/agents/me/presence", { preHandler: [(app as any).authenticate] }, async (request: any) => {
    const body = z
      .object({ state: z.enum(["READY", "PAUSED", "LOGGED_OUT"]), reason: z.string().optional() })
      .parse(request.body);
    const result = await wrapOperator(() => setPresence(request.user.sub, body.state, body.reason));
    void recordAudit({ request, action: "agent.presence", entityType: "agent", entityId: request.user.sub, after: { state: body.state, reason: body.reason } });
    return result;
  });

  app.get("/telephony/accounts", async () => prisma.telephonyAccount.findMany({ orderBy: { createdAt: "desc" } }));
  app.post("/telephony/accounts", async (request) => {
    const body = z.object({
      alias: z.string().min(1).default(env.ASTERISK_ALIAS),
      accountNumber: z.string().min(6).default(env.ASTERISK_ACCOUNT),
      sipUri: z.string().min(3).default(env.ASTERISK_URI),
      callerIds: z.array(z.string()).default([env.ASTERISK_ACCOUNT]),
      passwordSecret: z.string().default(env.ASTERISK_PASSWORD_SECRET),
      allowSip: z.boolean().default(true),
      allowInterconnection: z.boolean().default(true),
      allowPinFree: z.boolean().default(false),
      active: z.boolean().default(true),
      audioSocketHost: z.string().default(env.ASTERISK_AUDIOSOCKET_HOST),
      audioSocketPort: z.coerce.number().default(env.ASTERISK_AUDIOSOCKET_PORT)
    }).parse(request.body ?? {});
    return prisma.telephonyAccount.upsert({
      where: { alias: body.alias },
      create: body,
      update: body
    });
  });

  app.get("/providers/config", async () => prisma.providerConfig.findMany({ orderBy: [{ service: "asc" }, { provider: "asc" }] }));
  app.get("/integrations/status", async () => {
    const smsMissing = [
      !env.TWILIO_ACCOUNT_SID ? "TWILIO_ACCOUNT_SID" : null,
      !env.TWILIO_AUTH_TOKEN ? "TWILIO_AUTH_TOKEN" : null,
      !env.TWILIO_MESSAGING_SERVICE_SID && !env.TWILIO_FROM_NUMBER ? "TWILIO_MESSAGING_SERVICE_SID or TWILIO_FROM_NUMBER" : null
    ].filter(Boolean);
    const whatsappMissing = [
      !env.WHATSAPP_CLOUD_TOKEN ? "WHATSAPP_CLOUD_TOKEN" : null,
      !env.WHATSAPP_CLOUD_PHONE_NUMBER_ID ? "WHATSAPP_CLOUD_PHONE_NUMBER_ID" : null
    ].filter(Boolean);
    const chatwootMissing = [
      !env.CHATWOOT_BASE_URL ? "CHATWOOT_BASE_URL" : null,
      !env.CHATWOOT_ACCESS_TOKEN ? "CHATWOOT_ACCESS_TOKEN" : null,
      !env.CHATWOOT_ACCOUNT_ID ? "CHATWOOT_ACCOUNT_ID" : null,
      !env.CHATWOOT_INBOX_ID ? "CHATWOOT_INBOX_ID" : null
    ].filter(Boolean);
    return {
      sms: {
        ok: env.SMS_MODE === "twilio" && smsMissing.length === 0,
        mode: env.SMS_MODE,
        provider: "twilio",
        missing: env.SMS_MODE === "twilio" ? smsMissing : ["SMS_MODE=twilio"]
      },
      whatsapp: {
        ok: env.WHATSAPP_MODE === "cloud" && whatsappMissing.length === 0,
        mode: env.WHATSAPP_MODE,
        provider: "whatsapp-cloud-api",
        missing: env.WHATSAPP_MODE === "cloud" ? whatsappMissing : ["WHATSAPP_MODE=cloud"]
      },
      chatwoot: {
        ok: chatwootMissing.length === 0,
        mode: chatwootMissing.length === 0 ? "real" : "mock",
        provider: "chatwoot",
        missing: chatwootMissing
      }
    };
  });

  app.get("/portfolio/external", async (request) => {
    const query = z.object({
      min: z.coerce.number().int().min(0).default(8),
      max: z.coerce.number().int().min(1).default(100),
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(10).max(100).default(50),
      search: z.string().trim().max(120).optional(),
      stage: z.coerce.number().int().min(1).max(4).optional(),
      refresh: z.enum(["true", "false"]).transform((value) => value === "true").default("false")
    }).refine((value) => value.max >= value.min, { message: "max debe ser mayor o igual que min" }).parse(request.query);
    try {
      return await queryExternalPortfolio(query);
    } catch (error) {
      throw new HttpError(502, error instanceof Error ? error.message : "No se pudo consultar la cartera n8n");
    }
  });

  app.get("/voice/config", getVoiceRuntimeConfig);

  // Selector de voz (feature aditiva). GET expone la voz efectiva + opciones;
  // PUT persiste la eleccion (ProviderConfig). Requiere sesion; escribir queda
  // limitado a ADMIN/SUPERVISOR.
  app.get("/voice/settings", { preHandler: [(app as any).authenticate] }, async () => {
    return {
      settings: await getVoiceSettings(),
      options: {
        tts: ["openai", "elevenlabs"],
        openaiVoices: OPENAI_REALTIME_VOICES,
        elevenlabsConfigured: isElevenLabsConfigured()
      }
    };
  });
  app.put("/voice/settings", { preHandler: [(app as any).authenticate] }, async (request: any) => {
    const role = request.user?.role;
    if (role !== "ADMIN" && role !== "SUPERVISOR") throw new HttpError(403, "No autorizado");
    const body = z
      .object({
        tts: z.enum(["openai", "elevenlabs"]).optional(),
        openaiVoice: z.string().min(1).optional(),
        openaiVoiceId: z.string().trim().nullable().optional(),
        elevenVoiceId: z.string().min(1).optional(),
        elevenModel: z.string().min(1).optional(),
        speed: z.coerce.number().min(0.25).max(1.5).optional()
      })
      .parse(request.body);
    const settings = await saveVoiceSettings(body);
    void recordAudit({ request, action: "voice.settings", entityType: "voice_settings", entityId: "global", after: settings });
    return { settings };
  });
  app.get("/voice/sessions", async () =>
    prisma.voiceSession.findMany({
      orderBy: { startedAt: "desc" },
      take: 100,
      include: { customer: true, call: true, telephonyAccount: true, turns: { orderBy: { createdAt: "asc" } } }
    })
  );
  app.post("/voice/sessions", async (request) => {
    const body = z.object({
      customerId: z.string().uuid().optional(),
      callId: z.string().uuid().optional(),
      telephonyAccountId: z.string().uuid().optional(),
      channelId: z.string().optional(),
      direction: z.enum(["INBOUND", "OUTBOUND"]).default("OUTBOUND"),
      metadata: z.record(z.any()).optional()
    }).parse(request.body ?? {});
    return startVoiceSession(body);
  });
  app.post("/voice/sessions/demo", async (request) => {
    const body = z.object({ customerId: z.string().uuid().optional(), text: z.string().default("Puedo pagar manana por Yape.") }).parse(request.body ?? {});
    const customerId = body.customerId ?? (await prisma.customer.findFirst({ where: { doNotCall: false, askedIfRobot: false }, orderBy: { delinquencyStage: "desc" } }))?.id;
    if (!customerId) throw new HttpError(404, "No demo customer available");
    const session = await startVoiceSession({ customerId, channelId: `dashboard-demo-${randomUUID()}`, direction: "OUTBOUND", metadata: { source: "dashboard-demo" } });
    const turn = await processVoiceTurn({ sessionId: session.id, text: body.text });
    return { session, turn };
  });
  app.post("/voice/calls/bulk", async (request) => {
    const body = z.object({
      customerIds: z.array(z.string().uuid()).min(1).max(20),
      mode: z.enum(["diana", "transfer_first_answer", "transfer_first_answer_others_ai", "queue"]).default("transfer_first_answer")
    }).parse(request.body);
    const { startBulkDial } = await import("./modules/voice/bulk-dialer.js");
    const result = await startBulkDial({ customerIds: body.customerIds, mode: body.mode, requestedBy: "api-bulk" });
    return result;
  });
  app.get("/voice/calls/bulk/:groupId", async (request) => {
    const params = z.object({ groupId: z.string() }).parse(request.params);
    const { bulkGroupStatus } = await import("./modules/voice/bulk-dialer.js");
    const status = await bulkGroupStatus(params.groupId);
    if (!status) throw new HttpError(404, "Bulk group not found");
    return status;
  });
  app.post("/voice/calls/originate", async (request, reply) => {
    const body = z.object({
      customerId: z.string().uuid(),
      phoneNumber: z.string().optional(),
      timeoutMs: z.coerce.number().default(45_000),
      speechMode: z.enum(["DOCUMENT_STRICT", "NAME_ONLY_DEMO"]).default("DOCUMENT_STRICT")
    }).parse(request.body);
    const customer = await prisma.customer.findUnique({ where: { id: body.customerId } });
    if (!customer) throw new HttpError(404, "Customer not found");
    if (customer.doNotCall || customer.askedIfRobot) throw new HttpError(409, "Customer must not be called by bot");

    let session = null as Awaited<ReturnType<typeof startVoiceSession>> | null;
    try {
      const originalPhoneNumber = body.phoneNumber ?? customer.phonePrimary;
      const dialNumber = normalizeOutboundPhoneNumber(originalPhoneNumber);
      const result = await originateCustomerAsteriskCall({
        customerId: customer.id,
        phoneNumber: originalPhoneNumber,
        timeoutMs: body.timeoutMs,
        retryAttempt: 1,
        requestedBy: "api",
        speechMode: body.speechMode
      });
      session = result.session;
      void recordAudit({ request: request as any, action: "voice.originate", entityType: "voice_session", entityId: result.session.id, metadata: { customerId: customer.id, dialNumber } });
      return { session: result.session, originate: { ...result.originate, originalPhoneNumber, dialNumber } };
    } catch (error: any) {
      session = error.session ?? session;
      if (!session) {
        session = await startVoiceSession({
          customerId: customer.id,
          channelId: `ami-originate-${randomUUID()}`,
          direction: "OUTBOUND",
          metadata: {
            source: "asterisk-ami",
            requestedBy: "api",
            speechMode: body.speechMode,
            retryPlan: { attemptNumber: 1, maxAttempts: 5, phoneNumber: body.phoneNumber ?? customer.phonePrimary }
          }
        });
      }
      const originalPhoneNumber = body.phoneNumber ?? customer.phonePrimary;
      const dialNumber = normalizeOutboundPhoneNumber(originalPhoneNumber);
      const reason = error.message ?? "Asterisk originate failed";
      const followUp = await runFailedOutboundFollowUp({
        sessionId: session.id,
        reason,
        originalPhoneNumber,
        dialNumber
      });
      if (session.callId) {
        await prisma.call.update({
          where: { id: session.callId },
          data: { status: "TECHNICAL_ERROR", summary: `${reason}. Seguimiento SMS/WhatsApp generado.` }
        });
      }
      return reply.status(200).send({
        error: true,
        status: "CALL_NOT_COMPLETED",
        message: `Asterisk originate failed: ${reason}. Se genero seguimiento SMS/WhatsApp.`,
        originalPhoneNumber,
        dialNumber,
        session,
        followUp
      });
    }
  });
  app.post("/voice/sessions/:id/turn", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({ text: z.string().min(1) }).parse(request.body);
    try {
      return await processVoiceTurn({ sessionId: id, text: body.text });
    } catch (error: any) {
      throw new HttpError(404, error.message ?? "Voice turn failed");
    }
  });
  app.post("/voice/sessions/:id/finish", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({ status: z.string().default("COMPLETED") }).parse(request.body ?? {});
    return finishVoiceSession(id, body.status);
  });
  // Grabaciones de la sesion (DIANA + puente asesor<->cliente via MixMonitor).
  app.get("/voice/sessions/:sessionId/recordings", async (request) => {
    const { sessionId } = z.object({ sessionId: z.string().uuid() }).parse(request.params);
    const recordings = listSessionRecordings(sessionId).map((entry) => ({
      kind: entry.kind,
      bytes: entry.bytes,
      exists: entry.exists
    }));
    return { sessionId, recordings };
  });
  app.get("/voice/sessions/:sessionId/recording", async (request, reply) => {
    const { sessionId } = z.object({ sessionId: z.string().uuid() }).parse(request.params);
    const query = z
      .object({ kind: z.enum(["inbound-raw", "inbound-fed", "outbound", "bridge"]).default("bridge"), format: z.enum(["wav", "mp3"]).default("wav") })
      .parse(request.query ?? {});
    const entry = readRecording(sessionId, query.kind);
    return sendRecordingReply(reply, entry, `${sessionId}-${query.kind}.${query.format}`, query.format);
  });
  app.get("/voice/sessions/:sessionId/transcript", async (request, reply) => {
    const { sessionId } = z.object({ sessionId: z.string().uuid() }).parse(request.params);
    const query = z.object({ format: z.enum(["json", "txt"]).default("json") }).parse(request.query ?? {});
    const session = await prisma.voiceSession.findUnique({
      where: { id: sessionId },
      include: { turns: { orderBy: { createdAt: "asc" } } }
    });
    if (!session) throw new HttpError(404, "Voice session not found");
    // Cada VoiceTurn guarda el turno del cliente (inputText) y la respuesta de
    // DIANA (outputText). Fallback a CallTurn si la sesion no tiene turnos pero si
    // esta asociada a una llamada.
    let lines: Array<{ speaker: string; text: string; at: string }> = [];
    for (const turn of session.turns) {
      if (turn.inputText) lines.push({ speaker: "CLIENTE", text: turn.inputText, at: turn.createdAt.toISOString() });
      if (turn.outputText) lines.push({ speaker: "DIANA", text: turn.outputText, at: turn.createdAt.toISOString() });
    }
    if (lines.length === 0 && session.callId) {
      const callTurns = await prisma.callTurn.findMany({ where: { callId: session.callId }, orderBy: { createdAt: "asc" } });
      lines = callTurns.map((turn) => ({
        speaker: turn.speaker === "DIANA" ? "DIANA" : "CLIENTE",
        text: turn.message,
        at: turn.createdAt.toISOString()
      }));
    }
    if (query.format === "txt") {
      reply.header("Content-Disposition", `attachment; filename="${sessionId}-transcript.txt"`);
      reply.type("text/plain; charset=utf-8");
      return reply.send(lines.map((line) => `${line.speaker}: ${line.text}`).join("\n"));
    }
    return { sessionId, turns: lines };
  });
  app.get("/voice/audiosocket/status", async () => ({
    started: audioSocketState.started,
    host: audioSocketState.host,
    port: audioSocketState.port,
    connections: audioSocketState.connections,
    frames: audioSocketState.frames
  }));
  app.get("/voice/asterisk/status", checkAsteriskAmiStatus);
  app.get("/voice/openai/status", checkOpenAiStatus);
  app.get("/voice/providers/status", async () => getVoiceProviderStatus());
  app.post("/voice/transcribe", async (request) => {
    const body = z.object({
      audioBase64: z.string().min(1),
      mimeType: z.string().default("audio/wav"),
      filename: z.string().optional(),
      prompt: z.string().optional()
    }).parse(request.body);
    try {
      return await transcribeAudioBase64(body);
    } catch (error: any) {
      throw new HttpError(502, error.message ?? "OpenAI transcription failed");
    }
  });
  app.post("/voice/synthesize", async (request) => {
    const body = z.object({
      text: z.string().min(1),
      voice: z.string().optional(),
      responseFormat: z.enum(["mp3", "wav", "pcm"]).default("mp3"),
      instructions: z.string().optional()
    }).parse(request.body);
    try {
      return await synthesizeSpeech(body);
    } catch (error: any) {
      throw new HttpError(502, error.message ?? "OpenAI speech failed");
    }
  });
  app.post("/integrations/chatwoot/test", async (request) => {
    const body = z.object({
      customerName: z.string().default("Cliente demo DIANA"),
      phoneNumber: z.string().default(env.ASTERISK_ACCOUNT),
      content: z.string().default("Prueba de conversacion DIANA desde dashboard."),
      sourceId: z.string().optional()
    }).parse(request.body ?? {});
    return chatwootAdapter.createConversation(body);
  });

  app.post("/customers/import", async (request) => {
    const body = z.object({ customers: z.array(z.record(z.any())).min(1) }).parse(request.body);
    const created = await prisma.$transaction(
      body.customers.map((customer) =>
        prisma.customer.create({
          data: {
            externalId: customer.external_id,
            dni: String(customer.dni),
            fullName: String(customer.full_name),
            birthDate: new Date(customer.birth_date),
            phonePrimary: String(customer.phone_primary),
            phoneSecondary: customer.phone_secondary,
            phoneWhatsapp: customer.phone_whatsapp,
            vehicleModel: customer.vehicle_model,
            currentOverdueInstallments: Number(customer.current_overdue_installments ?? customer.delinquency_stage),
            weeklyInstallmentAmount: String(customer.weekly_installment_amount),
            totalOverdueAmount: String(customer.total_overdue_amount),
            delinquencyStage: Number(customer.delinquency_stage),
            lastPaymentDate: customer.last_payment_date ? new Date(customer.last_payment_date) : undefined,
            brokenPromisesCount: Number(customer.broken_promises_count ?? 0),
            trustVoteUsed: Boolean(customer.trust_vote_used ?? false),
            doNotCall: Boolean(customer.do_not_call ?? false),
            askedIfRobot: Boolean(customer.asked_if_robot ?? false)
          }
        })
      )
    );
    void recordAudit({ request: request as any, action: "customer.import", entityType: "customer", entityId: "bulk", metadata: { imported: created.length } });
    return { imported: created.length };
  });

  app.post("/customers", async (request) => {
    const body = z.object({
      externalId: z.string().trim().optional(),
      dni: z.string().trim().min(6).max(15),
      fullName: z.string().trim().min(3),
      birthDate: z.string().min(8),
      phonePrimary: z.string().trim().min(7).max(15),
      phoneSecondary: z.string().trim().optional(),
      phoneWhatsapp: z.string().trim().optional(),
      vehicleModel: z.string().trim().optional(),
      currentOverdueInstallments: z.coerce.number().int().min(1),
      weeklyInstallmentAmount: z.coerce.number().positive(),
      totalOverdueAmount: z.coerce.number().positive().optional(),
      delinquencyStage: z.coerce.number().int().min(1).max(4),
      lastPaymentDate: z.string().optional(),
      brokenPromisesCount: z.coerce.number().int().min(0).default(0),
      trustVoteUsed: z.boolean().default(false),
      doNotCall: z.boolean().default(false),
      askedIfRobot: z.boolean().default(false),
      contactStatus: z.string().trim().default("NUEVO"),
      collectionStatus: z.string().trim().default("EN_MORA"),
      nextAction: z.string().trim().optional(),
      // Fase 2: financiamiento (opcional).
      financingId: z.string().trim().optional(),
      disbursementDate: z.string().optional(),
      totalFinancedAmount: z.coerce.number().positive().optional(),
      installmentsTotal: z.coerce.number().int().positive().optional(),
      installmentsPaid: z.coerce.number().int().min(0).optional()
    }).parse(request.body);
    const totalOverdueAmount = body.totalOverdueAmount ?? body.weeklyInstallmentAmount * body.currentOverdueInstallments;
    const customer = await prisma.customer.create({
      data: {
        externalId: body.externalId || undefined,
        dni: body.dni,
        fullName: body.fullName,
        birthDate: new Date(body.birthDate),
        phonePrimary: body.phonePrimary,
        phoneSecondary: body.phoneSecondary || undefined,
        phoneWhatsapp: body.phoneWhatsapp || body.phonePrimary,
        vehicleModel: body.vehicleModel || undefined,
        currentOverdueInstallments: body.currentOverdueInstallments,
        weeklyInstallmentAmount: String(body.weeklyInstallmentAmount),
        totalOverdueAmount: String(totalOverdueAmount),
        delinquencyStage: body.delinquencyStage,
        lastPaymentDate: body.lastPaymentDate ? new Date(body.lastPaymentDate) : undefined,
        brokenPromisesCount: body.brokenPromisesCount,
        trustVoteUsed: body.trustVoteUsed,
        doNotCall: body.doNotCall,
        askedIfRobot: body.askedIfRobot,
        contactStatus: body.contactStatus,
        collectionStatus: body.collectionStatus,
        nextAction: body.nextAction || (body.doNotCall ? "NO_LLAMAR_BOT" : body.askedIfRobot ? "HUMANO_OBLIGATORIO" : "LLAMAR"),
        financingId: body.financingId || undefined,
        disbursementDate: body.disbursementDate ? new Date(body.disbursementDate) : undefined,
        totalFinancedAmount: body.totalFinancedAmount !== undefined ? String(body.totalFinancedAmount) : undefined,
        installmentsTotal: body.installmentsTotal,
        installmentsPaid: body.installmentsPaid,
        createdBy: (request as any).user?.sub ?? null
      }
    });
    void recordAudit({ request: request as any, action: "customer.create", entityType: "customer", entityId: customer.id, after: customer });
    await prisma.systemLog.create({
      data: {
        level: "info",
        service: "customers",
        traceId: `customer-${customer.id}`,
        customerId: customer.id,
        action: "CUSTOMER_CREATED",
        message: `Moroso registrado: ${customer.fullName}`,
        context: { dni: customer.dni, delinquencyStage: customer.delinquencyStage }
      }
    });
    return customer;
  });

  app.get("/customers", async (request) => {
    const query = z.object({ q: z.string().optional(), stage: z.coerce.number().optional() }).parse(request.query);
    // Fase 2: la busqueda backend ahora cubre nombre, DNI, telefonos, id de
    // financiamiento e id externo (antes solo nombre+DNI; el resto se filtraba
    // en el frontend sobre 100 filas).
    return prisma.customer.findMany({
      where: {
        delinquencyStage: query.stage,
        OR: query.q
          ? [
              { fullName: { contains: query.q, mode: "insensitive" } },
              { dni: { contains: query.q } },
              { phonePrimary: { contains: query.q } },
              { phoneWhatsapp: { contains: query.q } },
              { financingId: { contains: query.q, mode: "insensitive" } },
              { externalId: { contains: query.q, mode: "insensitive" } }
            ]
          : undefined
      },
      orderBy: { createdAt: "desc" },
      take: 100
    });
  });

  app.get("/customers/:id", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const customer = await prisma.customer.findUnique({ where: { id } });
    if (!customer) throw new HttpError(404, "Customer not found");
    return customer;
  });

  app.patch("/customers/:id", async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.record(z.any()).parse(request.body);
    // Campos que el cliente HTTP no puede pisar (los maneja el sistema).
    for (const k of ["id", "createdAt", "updatedAt", "createdBy", "updatedBy"]) delete body[k];
    const before = await prisma.customer.findUnique({ where: { id } });
    if (!before) throw new HttpError(404, "Customer not found");
    const updated = await prisma.customer.update({ where: { id }, data: { ...body, updatedBy: request.user?.sub ?? null } });
    void recordAudit({ request, action: "customer.update", entityType: "customer", entityId: id, before, after: updated });
    // Fase 2: transiciones de estado (collectionStatus/contactStatus/tramo/doNotCall)
    // quedan en el historial propio del cliente (alimenta el timeline).
    void recordStatusChanges(id, before as any, body, request.user?.sub ?? null);
    return updated;
  });

  // --- Fase 2: notas/comentarios de gestion por cliente -------------------------
  app.get("/customers/:id/notes", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const notes = await prisma.customerNote.findMany({ where: { customerId: id }, orderBy: { createdAt: "desc" }, take: 100 });
    const authorIds = [...new Set(notes.map((n) => n.authorId).filter(Boolean))] as string[];
    const authors = authorIds.length ? await prisma.user.findMany({ where: { id: { in: authorIds } }, select: { id: true, name: true } }) : [];
    const byId = new Map(authors.map((a) => [a.id, a.name]));
    return notes.map((n) => ({ ...n, authorName: n.authorId ? byId.get(n.authorId) ?? null : null }));
  });

  app.post("/customers/:id/notes", async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({ body: z.string().trim().min(1).max(2000) }).parse(request.body);
    const customer = await prisma.customer.findUnique({ where: { id }, select: { id: true } });
    if (!customer) throw new HttpError(404, "Customer not found");
    const note = await prisma.customerNote.create({
      data: { customerId: id, authorId: request.user?.sub ?? null, body: body.body }
    });
    void recordAudit({ request, action: "customer.note", entityType: "customer", entityId: id, after: { note: body.body } });
    return note;
  });

  app.get("/customers/:id/timeline", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const [calls, attempts, promises, whatsapp, escalations, notes, statusHistory] = await Promise.all([
      prisma.call.findMany({ where: { customerId: id }, orderBy: { createdAt: "desc" }, take: 200 }),
      prisma.callAttempt.findMany({ where: { customerId: id }, orderBy: { createdAt: "desc" }, take: 200 }),
      prisma.paymentPromise.findMany({ where: { customerId: id }, orderBy: { createdAt: "desc" } }),
      prisma.whatsappMessage.findMany({ where: { customerId: id }, orderBy: { createdAt: "desc" } }),
      prisma.humanEscalation.findMany({ where: { customerId: id }, orderBy: { createdAt: "desc" } }),
      prisma.customerNote.findMany({ where: { customerId: id }, orderBy: { createdAt: "desc" }, take: 100 }),
      prisma.customerStatusHistory.findMany({ where: { customerId: id }, orderBy: { createdAt: "desc" }, take: 100 })
    ]);
    // Fase 4: stream cronologico unico ("events") ademas de los arrays crudos.
    const authorIds = [
      ...new Set([...notes.map((n) => n.authorId), ...statusHistory.map((s) => s.changedBy)].filter(Boolean))
    ] as string[];
    const authors = authorIds.length
      ? await prisma.user.findMany({ where: { id: { in: authorIds } }, select: { id: true, name: true } })
      : [];
    const { mergeTimelineEvents } = await import("./modules/customers/customer-timeline.service.js");
    const events = mergeTimelineEvents({
      calls,
      attempts,
      promises,
      whatsapp,
      escalations,
      notes,
      statusHistory,
      userNames: new Map(authors.map((a) => [a.id, a.name]))
    });
    return { events, calls, promises, whatsapp, escalations, notes, statusHistory };
  });

  app.post("/campaigns", async (request) => {
    const body = z.object({
      name: z.string(),
      description: z.string().optional(),
      stageFilter: z.coerce.number().int().min(1).max(4).optional(),
      allowedStartTime: z.string().default("08:00"),
      allowedEndTime: z.string().default("21:00"),
      maxAttemptsPerDay: z.coerce.number().int().min(1).max(5).default(3),
      maxAttemptsPerWeek: z.coerce.number().int().min(1).max(10).default(3),
      concurrencyLimit: z.coerce.number().int().min(1).max(100).default(3),
      speechMode: z.enum(["DOCUMENT_STRICT", "NAME_ONLY_DEMO"]).default("DOCUMENT_STRICT")
    }).parse(request.body);
    return prisma.campaign.create({ data: body });
  });

  app.post("/campaigns/from-filter", async (request) => {
    const body = z.object({
      name: z.string().trim().min(3),
      description: z.string().trim().optional(),
      stageFilter: z.coerce.number().int().min(1).max(4).optional(),
      minOverdueInstallments: z.coerce.number().int().min(0).default(1),
      maxOverdueInstallments: z.coerce.number().int().min(1).optional(),
      includeBlocked: z.boolean().default(false),
      allowedStartTime: z.string().default("08:00"),
      allowedEndTime: z.string().default("21:00"),
      maxAttemptsPerDay: z.coerce.number().int().min(1).max(5).default(3),
      maxAttemptsPerWeek: z.coerce.number().int().min(1).max(10).default(3),
      concurrencyLimit: z.coerce.number().int().min(1).max(100).default(3),
      speechMode: z.enum(["DOCUMENT_STRICT", "NAME_ONLY_DEMO"]).default("DOCUMENT_STRICT"),
      activate: z.boolean().default(true)
    }).parse(request.body);

    const overdueInstallmentsFilter: { gte: number; lte?: number } = { gte: body.minOverdueInstallments };
    if (body.maxOverdueInstallments !== undefined) overdueInstallmentsFilter.lte = body.maxOverdueInstallments;

    const customers = await prisma.customer.findMany({
      where: {
        delinquencyStage: body.stageFilter,
        currentOverdueInstallments: overdueInstallmentsFilter,
        ...(body.includeBlocked ? {} : { doNotCall: false, askedIfRobot: false }),
        collectionStatus: { not: "CERRADO" }
      },
      orderBy: [{ delinquencyStage: "desc" }, { currentOverdueInstallments: "desc" }, { createdAt: "asc" }],
      take: 500
    });

    const campaign = await prisma.campaign.create({
      data: {
        name: body.name,
        description: body.description ?? `Lista generada por filtros: tramo ${body.stageFilter ?? "todos"}`,
        stageFilter: body.stageFilter,
        status: body.activate ? "ACTIVA" : "BORRADOR",
        allowedStartTime: body.allowedStartTime,
        allowedEndTime: body.allowedEndTime,
        maxAttemptsPerDay: body.maxAttemptsPerDay,
        maxAttemptsPerWeek: body.maxAttemptsPerWeek,
        concurrencyLimit: body.concurrencyLimit,
        speechMode: body.speechMode,
        customers: {
          create: customers.map((customer, index) => ({
            customerId: customer.id,
            status: customer.doNotCall || customer.askedIfRobot ? "EXCLUIDO" : "PENDIENTE",
            excludedReason: customer.doNotCall ? "NO_LLAMAR_BOT" : customer.askedIfRobot ? "HUMANO_OBLIGATORIO" : undefined,
            nextAttemptAt: index < 5 ? new Date() : new Date(Date.now() + Math.floor(index / 5) * 15 * 60_000)
          }))
        }
      },
      include: { customers: { include: { customer: true } }, _count: { select: { customers: true, calls: true } } }
    });

    await prisma.systemLog.create({
      data: {
        level: "info",
        service: "campaigns",
        traceId: `campaign-${campaign.id}`,
        action: "CAMPAIGN_LIST_CREATED",
        message: `Lista/campana creada con ${customers.length} clientes: ${campaign.name}`,
        context: { stageFilter: body.stageFilter, minOverdueInstallments: body.minOverdueInstallments, maxOverdueInstallments: body.maxOverdueInstallments }
      }
    });

    return { campaign, matchedCustomers: customers.length };
  });

  app.post("/campaigns/from-selection", async (request) => {
    const body = z.object({
      name: z.string().trim().min(3),
      description: z.string().trim().optional(),
      customerIds: z.array(z.string().uuid()).min(1).max(500),
      allowedStartTime: z.string().default("08:00"),
      allowedEndTime: z.string().default("21:00"),
      maxAttemptsPerDay: z.coerce.number().int().min(1).max(5).default(3),
      maxAttemptsPerWeek: z.coerce.number().int().min(1).max(10).default(5),
      concurrencyLimit: z.coerce.number().int().min(1).max(100).default(3),
      speechMode: z.enum(["DOCUMENT_STRICT", "NAME_ONLY_DEMO"]).default("DOCUMENT_STRICT"),
      activate: z.boolean().default(true)
    }).parse(request.body);

    const customerIds = [...new Set(body.customerIds)];
    const customers = await prisma.customer.findMany({
      where: { id: { in: customerIds } },
      orderBy: [{ delinquencyStage: "desc" }, { currentOverdueInstallments: "desc" }]
    });
    if (customers.length === 0) throw new HttpError(404, "No se encontraron los clientes seleccionados");

    const campaign = await prisma.campaign.create({
      data: {
        name: body.name,
        description: body.description ?? `Grupo creado con ${customers.length} clientes seleccionados`,
        status: body.activate ? "ACTIVA" : "BORRADOR",
        allowedStartTime: body.allowedStartTime,
        allowedEndTime: body.allowedEndTime,
        maxAttemptsPerDay: body.maxAttemptsPerDay,
        maxAttemptsPerWeek: body.maxAttemptsPerWeek,
        concurrencyLimit: body.concurrencyLimit,
        speechMode: body.speechMode,
        customers: {
          create: customers.map((customer) => {
            const excludedReason = customer.doNotCall
              ? "NO_LLAMAR_BOT"
              : customer.askedIfRobot
                ? "HUMANO_OBLIGATORIO"
                : null;
            return {
              customerId: customer.id,
              status: excludedReason ? "EXCLUIDO" : "PENDIENTE",
              excludedReason,
              nextAttemptAt: excludedReason ? null : new Date()
            };
          })
        }
      },
      include: { customers: { include: { customer: true } }, _count: { select: { customers: true, calls: true } } }
    });

    const excludedCustomers = customers.filter((customer) => customer.doNotCall || customer.askedIfRobot).length;
    await prisma.systemLog.create({
      data: {
        level: "info",
        service: "campaigns",
        traceId: `campaign-${campaign.id}`,
        action: "CAMPAIGN_SELECTION_CREATED",
        message: `Campana creada desde seleccion con ${customers.length - excludedCustomers} clientes habilitados: ${campaign.name}`,
        context: { requestedCustomers: customerIds.length, foundCustomers: customers.length, excludedCustomers }
      }
    });

    return {
      campaign,
      requestedCustomers: customerIds.length,
      foundCustomers: customers.length,
      eligibleCustomers: customers.length - excludedCustomers,
      excludedCustomers
    };
  });

  app.get("/campaigns", async () =>
    prisma.campaign.findMany({
      orderBy: { createdAt: "desc" },
      include: { _count: { select: { customers: true, calls: true } } }
    })
  );
  app.get("/campaigns/:id", async (request) =>
    prisma.campaign.findUnique({
      where: z.object({ id: z.string().uuid() }).parse(request.params),
      include: { customers: { include: { customer: true } }, calls: true }
    })
  );

  app.post("/campaigns/:id/customers", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({ customerIds: z.array(z.string().uuid()) }).parse(request.body);
    const rows = await prisma.$transaction(
      body.customerIds.map((customerId) =>
        prisma.campaignCustomer.upsert({
          where: { campaignId_customerId: { campaignId: id, customerId } },
          create: { campaignId: id, customerId },
          update: { excludedReason: null }
        })
      )
    );
    return { added: rows.length };
  });

  app.get("/campaigns/:id/queue", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const rows = await prisma.campaignCustomer.findMany({
      where: { campaignId: id },
      orderBy: [{ status: "asc" }, { nextAttemptAt: "asc" }, { createdAt: "asc" }],
      include: { customer: true, campaign: true },
      take: 200
    });
    return rows;
  });

  async function dialReservedCampaignItem(campaign: any, item: any, timeoutMs: number) {
    try {
      const result = await originateCustomerAsteriskCall({
        customerId: item.customerId,
        phoneNumber: item.customer.phonePrimary,
        timeoutMs,
        retryAttempt: item.attemptsCount,
        maxAttempts: campaign.maxAttemptsPerWeek,
        requestedBy: "campaign-batch-dialer",
        speechMode: campaign.speechMode === "NAME_ONLY_DEMO" ? "NAME_ONLY_DEMO" : "DOCUMENT_STRICT"
      });
      if (result.session.callId) {
        await prisma.call.update({ where: { id: result.session.callId }, data: { campaignId: campaign.id } });
      }
      await prisma.campaignCustomer.update({ where: { id: item.id }, data: { status: "EN_CURSO", excludedReason: null } });
      return {
        ok: true,
        customerId: item.customerId,
        customerName: item.customer.fullName,
        phoneNumber: item.customer.phonePrimary,
        callId: result.session.callId,
        sessionId: result.session.id,
        originate: result.originate
      };
    } catch (error: any) {
      await prisma.campaignCustomer.update({
        where: { id: item.id },
        data: { status: "REINTENTAR", excludedReason: error.message ?? "Originate failed" }
      });
      return {
        ok: false,
        customerId: item.customerId,
        customerName: item.customer.fullName,
        phoneNumber: item.customer.phonePrimary,
        error: error.message ?? "Originate failed"
      };
    }
  }

  app.post("/campaigns/:id/dial-next", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({ dryRun: z.boolean().default(false), timeoutMs: z.coerce.number().default(45_000) }).parse(request.body ?? {});
    const campaign = await prisma.campaign.findUnique({ where: { id } });
    if (!campaign) throw new HttpError(404, "Campaign not found");
    if (campaign.status !== "ACTIVA") throw new HttpError(409, "Campaign must be active before dialing");

    const item = await prisma.campaignCustomer.findFirst({
      where: {
        campaignId: id,
        status: { in: ["PENDIENTE", "REINTENTAR"] },
        attemptsThisWeek: { lt: campaign.maxAttemptsPerWeek },
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
        customer: { doNotCall: false, askedIfRobot: false }
      },
      orderBy: [{ nextAttemptAt: "asc" }, { attemptsCount: "asc" }, { createdAt: "asc" }],
      include: { customer: true }
    });
    if (!item) return { status: "EMPTY", message: "No hay clientes pendientes para llamar ahora." };

    if (body.dryRun) return { status: "READY", campaign, item };

    const updated = await prisma.campaignCustomer.update({
      where: { id: item.id },
      data: {
        status: "LLAMANDO",
        attemptsCount: { increment: 1 },
        attemptsThisWeek: { increment: 1 },
        lastAttemptAt: new Date(),
        nextAttemptAt: new Date(Date.now() + 90 * 60_000)
      },
      include: { customer: true }
    });

    try {
      const result = await originateCustomerAsteriskCall({
        customerId: item.customerId,
        phoneNumber: item.customer.phonePrimary,
        timeoutMs: body.timeoutMs,
        retryAttempt: updated.attemptsCount,
        maxAttempts: campaign.maxAttemptsPerWeek,
        requestedBy: "campaign-dialer",
        speechMode: campaign.speechMode === "NAME_ONLY_DEMO" ? "NAME_ONLY_DEMO" : "DOCUMENT_STRICT"
      });
      if (result.session.callId) {
        await prisma.call.update({ where: { id: result.session.callId }, data: { campaignId: id } });
      }
      await prisma.campaignCustomer.update({ where: { id: item.id }, data: { status: "EN_CURSO" } });
      return { status: "DIALED", campaign, campaignCustomer: updated, session: result.session, originate: result.originate };
    } catch (error: any) {
      await prisma.campaignCustomer.update({
        where: { id: item.id },
        data: { status: "REINTENTAR", excludedReason: error.message ?? "Originate failed" }
      });
      throw error;
    }
  });

  app.post("/campaigns/:id/dial-batch", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({
      limit: z.coerce.number().int().min(1).max(100).optional(),
      timeoutMs: z.coerce.number().int().min(5_000).max(120_000).default(45_000),
      dryRun: z.boolean().default(false),
      now: z.coerce.date().optional()
    }).parse(request.body ?? {});
    const campaign = await prisma.campaign.findUnique({ where: { id } });
    if (!campaign) throw new HttpError(404, "Campaign not found");
    if (campaign.status !== "ACTIVA") throw new HttpError(409, "Campaign must be active before dialing");

    const requested = Math.min(body.limit ?? campaign.concurrencyLimit, campaign.concurrencyLimit, 100);
    const now = body.dryRun && body.now ? body.now : new Date();
    const limaParts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Lima",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(now);
    const part = (type: string) => limaParts.find((value) => value.type === type)?.value ?? "";
    const limaDate = `${part("year")}-${part("month")}-${part("day")}`;
    const dayStart = new Date(`${limaDate}T05:00:00.000Z`);
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    const limaTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Lima",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).format(now);
    if (limaTime < campaign.allowedStartTime || limaTime >= campaign.allowedEndTime) {
      throw new HttpError(409, `Campaign outside allowed hours ${campaign.allowedStartTime}-${campaign.allowedEndTime}`);
    }

    const [candidates, holidays] = await Promise.all([
      prisma.campaignCustomer.findMany({
        where: {
          campaignId: id,
          status: { in: ["PENDIENTE", "REINTENTAR"] },
          attemptsThisWeek: { lt: campaign.maxAttemptsPerWeek },
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
          customer: { doNotCall: false, askedIfRobot: false }
        },
        orderBy: [{ nextAttemptAt: "asc" }, { attemptsCount: "asc" }, { createdAt: "asc" }],
        include: { customer: true },
        take: Math.min(requested * 4, 400)
      }),
      prisma.holiday.findMany({ where: { active: true }, select: { date: true } })
    ]);

    const holidayDates = (holidays ?? []).map((holiday: any) => holiday.date.toISOString().slice(0, 10));
    const evaluated = await Promise.all((candidates ?? []).map(async (item: any) => {
      const attemptsToday = Number(await prisma.call.count({
        where: { campaignId: id, customerId: item.customerId, createdAt: { gte: dayStart, lt: dayEnd } }
      }) ?? 0);
      const policy = canDial({
        now,
        holidays: holidayDates,
        doNotCall: item.customer.doNotCall,
        askedIfRobot: item.customer.askedIfRobot,
        attemptsToday,
        attemptsThisWeek: item.attemptsThisWeek,
        maxAttemptsPerDay: campaign.maxAttemptsPerDay,
        maxAttemptsPerWeek: campaign.maxAttemptsPerWeek
      });
      return { item, policy, attemptsToday };
    }));
    const eligible = evaluated.filter((row) => row.policy.allowed).slice(0, requested);
    if (body.dryRun) {
      return {
        status: eligible.length ? "READY" : "EMPTY",
        requested,
        eligible: eligible.map((row) => ({ ...row.item, attemptsToday: row.attemptsToday })),
        excluded: evaluated.filter((row) => !row.policy.allowed).map((row) => ({ customerId: row.item.customerId, reason: row.policy.reason }))
      };
    }
    if (!eligible.length) return { status: "EMPTY", requested, started: 0, message: "No hay clientes elegibles para llamar ahora." };

    const reserved = await Promise.all(eligible.map(({ item }) => prisma.campaignCustomer.update({
      where: { id: item.id },
      data: {
        status: "LLAMANDO",
        attemptsCount: { increment: 1 },
        attemptsThisWeek: { increment: 1 },
        lastAttemptAt: now,
        nextAttemptAt: new Date(now.getTime() + 90 * 60_000)
      },
      include: { customer: true }
    })));
    const startedAt = new Date();
    const results = await Promise.all(reserved.map((item) => dialReservedCampaignItem(campaign, item, body.timeoutMs)));
    return {
      status: results.some((result) => result.ok) ? "DIALED" : "FAILED",
      requested,
      started: results.length,
      succeeded: results.filter((result) => result.ok).length,
      failed: results.filter((result) => !result.ok).length,
      startedAt,
      finishedAt: new Date(),
      speechMode: campaign.speechMode,
      results
    };
  });

  app.post("/campaigns/:id/start", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return prisma.campaign.update({ where: { id }, data: { status: "ACTIVA" } });
  });
  app.post("/campaigns/:id/pause", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return prisma.campaign.update({ where: { id }, data: { status: "PAUSADA" } });
  });
  app.post("/campaigns/:id/stop", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return prisma.campaign.update({ where: { id }, data: { status: "FINALIZADA" } });
  });
  app.get("/campaigns/:id/performance", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const calls = await prisma.call.groupBy({ by: ["callResult"], where: { campaignId: id }, _count: true });
    return { calls };
  });

  app.get("/dialer/queue", async () => {
    const [rows, statusCounts] = await Promise.all([
      prisma.campaignCustomer.findMany({
        where: { campaign: { status: "ACTIVA" } },
        orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }],
        include: { customer: true, campaign: true },
        take: 100
      }),
      prisma.campaignCustomer.groupBy({ by: ["status"], where: { campaign: { status: "ACTIVA" } }, _count: true })
    ]);
    return { rows, statusCounts };
  });

  app.post("/calls/outbound", async (request) => {
    const body = z.object({ customerId: z.string().uuid(), campaignId: z.string().uuid().optional(), phoneCalled: z.string().optional() }).parse(request.body);
    const customer = await prisma.customer.findUnique({ where: { id: body.customerId } });
    if (!customer) throw new HttpError(404, "Customer not found");
    if (customer.doNotCall || customer.askedIfRobot) throw new HttpError(409, "Customer must not be called by bot");
    const prompt = buildRetellPrompt({
      ...customer,
      weeklyInstallmentAmount: customer.weeklyInstallmentAmount.toString(),
      totalOverdueAmount: customer.totalOverdueAmount.toString()
    });
    return retellAdapter.createOutboundCall({
      customerId: customer.id,
      campaignId: body.campaignId,
      phoneCalled: body.phoneCalled ?? customer.phonePrimary,
      prompt,
      traceId: request.traceId
    });
  });

  app.get("/calls", async () => prisma.call.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { customer: true, promises: true, whatsappMessages: true, humanEscalations: true } }));
  app.get("/calls/:id", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const call = await prisma.call.findUnique({ where: { id }, include: { customer: true } });
    if (!call) throw new HttpError(404, "Call not found");
    return { ...call, customer: { ...call.customer, dni: maskDni(call.customer.dni), phonePrimary: maskPhone(call.customer.phonePrimary) } };
  });
  app.get("/calls/:id/transcript", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return prisma.callTurn.findMany({ where: { callId: id }, orderBy: { createdAt: "asc" } });
  });
  app.get("/calls/:id/events", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return prisma.callEvent.findMany({ where: { callId: id }, orderBy: { receivedAt: "asc" } });
  });
  app.get("/calls/:id/debug", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const call = await prisma.call.findUnique({ where: { id } });
    if (!call?.debugTraceId) return { call };
    const logs = await prisma.systemLog.findMany({ where: { traceId: call.debugTraceId }, orderBy: { createdAt: "asc" } });
    return { call, logs };
  });

  // --- Fase 7: webhook de WhatsApp (Meta Cloud) --------------------------------
  // GET = verificacion de Meta (hub.challenge). POST = mensajes entrantes; se
  // valida con ?token=<WHATSAPP_VERIFY_TOKEN> en la URL del callback (Meta no
  // manda headers custom). Sin token configurado: fail-closed en produccion.
  app.get("/webhooks/whatsapp", async (request: any, reply) => {
    const q = request.query ?? {};
    const verifyToken = env.WHATSAPP_VERIFY_TOKEN?.trim();
    if (!verifyToken) throw new HttpError(503, "Webhook WhatsApp no habilitado");
    if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === verifyToken) {
      return reply.send(q["hub.challenge"] ?? "");
    }
    throw new HttpError(403, "Verificacion invalida");
  });

  app.post("/webhooks/whatsapp", async (request: any) => {
    const verifyToken = env.WHATSAPP_VERIFY_TOKEN?.trim();
    if (!verifyToken) {
      if (env.NODE_ENV === "production") throw new HttpError(503, "Webhook WhatsApp no habilitado");
    } else if (request.query?.token !== verifyToken) {
      throw new HttpError(401, "Webhook no autorizado");
    }
    const { parseMetaWebhook, persistInboundWhatsapp } = await import("./modules/whatsapp/whatsapp-inbound.service.js");
    const messages = parseMetaWebhook(request.body);
    let stored = 0;
    for (const message of messages) {
      const row = await persistInboundWhatsapp(message).catch((error) => {
        app.log.warn({ error }, "whatsapp-inbound: persistencia fallo");
        return null;
      });
      if (row) stored += 1;
    }
    // Meta espera 200 rapido; siempre respondemos ok.
    return { received: messages.length, stored };
  });

  // --- WhatsApp entrante VIA CHATWOOT (la via real: su WhatsApp de cobranzas ya
  // esta conectado a Chatwoot). Configurar en Chatwoot > Integraciones > Webhooks:
  //   URL: https://<api>/webhooks/chatwoot?token=<CHATWOOT_WEBHOOK_TOKEN>
  //   Evento: message_created
  app.post("/webhooks/chatwoot", async (request: any) => {
    const token = env.CHATWOOT_WEBHOOK_TOKEN?.trim();
    if (!token) {
      if (env.NODE_ENV === "production") throw new HttpError(503, "Webhook Chatwoot no habilitado");
    } else if (request.query?.token !== token) {
      throw new HttpError(401, "Webhook no autorizado");
    }
    const { parseChatwootWebhook, persistInboundWhatsapp } = await import("./modules/whatsapp/whatsapp-inbound.service.js");
    const message = parseChatwootWebhook(request.body);
    if (!message) return { received: 0, stored: 0 }; // evento no relevante (saliente/privado/sin texto)
    const row = await persistInboundWhatsapp(message).catch((error) => {
      app.log.warn({ error }, "chatwoot-inbound: persistencia fallo");
      return null;
    });
    return { received: 1, stored: row ? 1 : 0 };
  });

  app.post("/webhooks/retell", async (request, reply) => {
    retellAdapter.validateWebhook(request.headers, request.body);
    const payload: any = request.body;
    const mapped = retellAdapter.mapRetellEventToInternalEvent(payload);
    const idempotencyKey = payload.event_id ?? retellAdapter.idempotencyKey(payload);
    const existing = await prisma.callEvent.findUnique({ where: { idempotencyKey } });
    if (existing) return reply.send({ duplicate: true, eventId: existing.id });
    const call = mapped.retellCallId ? await prisma.call.findUnique({ where: { retellCallId: mapped.retellCallId } }) : null;
    const event = await prisma.callEvent.create({
      data: {
        callId: call?.id,
        retellCallId: mapped.retellCallId,
        eventType: mapped.eventType,
        eventPayload: payload,
        idempotencyKey,
        processingStatus: "PROCESSED",
        processedAt: new Date()
      }
    });
    if (call) {
      await prisma.call.update({
        where: { id: call.id },
        data: {
          status: mapped.status ?? call.status,
          transcript: payload.transcript ?? call.transcript,
          recordingUrl: payload.recording_url ?? call.recordingUrl,
          summary: payload.summary ?? call.summary,
          detectedIntent: payload.analysis?.intent ?? call.detectedIntent,
          detectedProfile: payload.analysis?.profile ?? call.detectedProfile,
          callResult: payload.analysis?.result ?? call.callResult,
          retellRawPayload: payload
        }
      });
    }
    return { processed: true, eventId: event.id };
  });

  app.post("/retell/functions/validate-identity", async (request) => {
    const body = z.object({ customerId: z.string().uuid(), birthDate: z.string() }).parse(request.body);
    const customer = await prisma.customer.findUnique({ where: { id: body.customerId } });
    if (!customer) throw new HttpError(404, "Customer not found");
    return { validated: validateIdentity(customer, body.birthDate) };
  });

  app.post("/retell/functions/register-promise", async (request) => {
    const body = z.object({ customerId: z.string().uuid(), callId: z.string().uuid().optional(), amount: z.coerce.number(), promisedDate: z.string() }).parse(request.body);
    return prisma.paymentPromise.create({
      data: { customerId: body.customerId, callId: body.callId, amount: String(body.amount), promisedDate: new Date(body.promisedDate), status: "PENDIENTE" }
    });
  });
  app.post("/retell/functions/register-payment-claim", async (request) => {
    const body = z.object({ customerId: z.string().uuid(), callId: z.string().uuid(), notes: z.string().optional() }).parse(request.body);
    return prisma.paymentClaim.create({ data: { customerId: body.customerId, callId: body.callId, claimDate: new Date(), status: "PENDIENTE_COMPROBANTE", notes: body.notes } });
  });
  app.post("/retell/functions/do-not-call", async (request) => {
    const body = z.object({ customerId: z.string().uuid(), callId: z.string().uuid().optional() }).parse(request.body);
    await prisma.customer.update({ where: { id: body.customerId }, data: { doNotCall: true, nextAction: "NO_LLAMAR_BOT" } });
    if (body.callId) await prisma.call.update({ where: { id: body.callId }, data: { doNotCallRequested: true, callResult: "DO_NOT_CALL" } });
    return { ok: true };
  });
  app.post("/retell/functions/escalate-human", async (request) => {
    const body = z.object({ customerId: z.string().uuid(), callId: z.string().uuid().optional(), reason: z.string(), priority: z.string().default("MEDIA") }).parse(request.body);
    return prisma.humanEscalation.create({ data: { customerId: body.customerId, callId: body.callId, reason: body.reason, priority: body.priority, status: "ABIERTA" } });
  });
  app.post("/retell/functions/send-whatsapp", async (request) => {
    const body = z.object({ customerId: z.string().uuid(), callId: z.string().uuid().optional(), phoneTo: z.string(), templateName: z.string(), payload: z.record(z.any()).default({}) }).parse(request.body);
    return whatsappAdapter.send({ ...body, templateName: body.templateName as WhatsappTemplate });
  });
  app.post("/retell/functions/send-sms", async (request) => {
    const body = z.object({ customerId: z.string().uuid(), callId: z.string().uuid().optional(), phoneTo: z.string(), templateName: z.string(), payload: z.record(z.any()).default({}) }).parse(request.body);
    return smsAdapter.send({ ...body, traceId: request.traceId });
  });
  app.post("/retell/functions/update-whatsapp-phone", async (request) => {
    const body = z.object({ customerId: z.string().uuid(), phoneWhatsapp: z.string() }).parse(request.body);
    return prisma.customer.update({ where: { id: body.customerId }, data: { phoneWhatsapp: body.phoneWhatsapp } });
  });
  app.post("/retell/functions/register-non-payment-reason", async (request) => {
    const body = z.object({ callId: z.string().uuid(), reason: z.string() }).parse(request.body);
    return prisma.call.update({ where: { id: body.callId }, data: { nonPaymentReason: body.reason } });
  });
  app.post("/retell/functions/get-payment-link", async (request) => {
    const body = z.object({ customerId: z.string().uuid() }).parse(request.body);
    return { url: `https://pagos.globalgo.example/customer/${body.customerId}`, requiresProof: false };
  });

  app.get("/demo/scenarios", async () => ({
    scenarios: [
      { id: "payment_promise", label: "Promesa de pago", intent: "PROMETE_PAGAR", result: "PAYMENT_PROMISE" },
      { id: "payment_live", label: "Pago en vivo", intent: "PAGA_AHORA", result: "PAYMENT_LIVE" },
      { id: "already_paid", label: "Ya pago sin comprobante", intent: "YA_PAGO", result: "CLAIMED_ALREADY_PAID" },
      { id: "human_escalation", label: "Derivar a humano", intent: "SOLICITA_HUMANO", result: "ESCALATED_HUMAN" },
      { id: "asked_robot", label: "Pregunta si es robot", intent: "PREGUNTA_ROBOT", result: "ESCALATED_HUMAN" },
      { id: "do_not_call", label: "No llamar mas", intent: "NO_LLAMAR", result: "DO_NOT_CALL" },
      { id: "hostile", label: "Hostil", intent: "HOSTIL", result: "HOSTILE" },
      { id: "no_answer", label: "No contesta", intent: "SILENCIO", result: "NO_ANSWER" }
    ]
  }));

  app.post("/demo/run-scenario", async (request) => {
    const body = z.object({
      customerId: z.string().uuid(),
      campaignId: z.string().uuid().optional(),
      scenario: z.enum(["payment_promise", "payment_live", "already_paid", "human_escalation", "asked_robot", "do_not_call", "hostile", "no_answer"])
    }).parse(request.body);
    const customer = await prisma.customer.findUnique({ where: { id: body.customerId } });
    if (!customer) throw new HttpError(404, "Customer not found");

    const profileByScenario: Record<typeof body.scenario, string> = {
      payment_promise: "NEGOCIADOR",
      payment_live: "COOPERATIVO",
      already_paid: "YA_PAGO",
      human_escalation: "EVASIVO",
      asked_robot: "EVASIVO",
      do_not_call: "HOSTIL",
      hostile: "HOSTIL",
      no_answer: "EVASIVO"
    };
    const intentByScenario: Record<typeof body.scenario, string> = {
      payment_promise: "PROMETE_PAGAR",
      payment_live: "PAGA_AHORA",
      already_paid: "YA_PAGO",
      human_escalation: customer.delinquencyStage >= 3 ? "SIN_TRABAJO" : "SOLICITA_HUMANO",
      asked_robot: "PREGUNTA_ROBOT",
      do_not_call: "NO_LLAMAR",
      hostile: "HOSTIL",
      no_answer: "SILENCIO"
    };
    const resultByScenario: Record<typeof body.scenario, string> = {
      payment_promise: "PAYMENT_PROMISE",
      payment_live: "PAYMENT_LIVE",
      already_paid: "CLAIMED_ALREADY_PAID",
      human_escalation: "ESCALATED_HUMAN",
      asked_robot: "ESCALATED_HUMAN",
      do_not_call: "DO_NOT_CALL",
      hostile: "HOSTILE",
      no_answer: "NO_ANSWER"
    };

    const traceId = `demo-${randomUUID()}`;
    const duration = body.scenario === "no_answer" ? 0 : body.scenario === "hostile" || body.scenario === "do_not_call" ? 34 : 116;
    const status = body.scenario === "no_answer" ? "NO_ANSWER" : "COMPLETED";
    const result = resultByScenario[body.scenario];
    const intent = intentByScenario[body.scenario];
    const profile = profileByScenario[body.scenario];
    const firstName = customer.fullName.split(" ")[0];
    const summary = `Demo ${body.scenario}: ${firstName} genero resultado ${result} con intencion ${intent}.`;

    const call = await prisma.call.create({
      data: {
        retellCallId: `retell_demo_live_${randomUUID()}`,
        campaignId: body.campaignId,
        customerId: customer.id,
        phoneCalled: customer.phonePrimary,
        status,
        startedAt: duration > 0 ? new Date() : null,
        endedAt: duration > 0 ? new Date(Date.now() + duration * 1000) : null,
        durationSeconds: duration,
        callResult: result,
        identityValidationStatus: duration > 0 ? "VALIDATED" : null,
        detectedProfile: profile,
        detectedIntent: intent,
        nonPaymentReason: intent === "SIN_TRABAJO" ? "Cliente indica perdida temporal de trabajo" : intent === "YA_PAGO" ? "Cliente afirma que pago y falta voucher" : null,
        livePaymentDone: body.scenario === "payment_live",
        livePaymentAmount: body.scenario === "payment_live" ? customer.weeklyInstallmentAmount : undefined,
        proofRequested: ["payment_promise", "already_paid"].includes(body.scenario),
        proofPhone: ["payment_promise", "already_paid"].includes(body.scenario) ? "999-999-999" : null,
        transferredToHuman: ["human_escalation", "asked_robot"].includes(body.scenario),
        doNotCallRequested: body.scenario === "do_not_call",
        askedIfRobot: body.scenario === "asked_robot",
        emotionalState: profile === "HOSTIL" ? "HOSTIL" : "COOPERATIVO",
        hangupType: duration === 0 ? null : duration < 60 ? "EARLY" : "LATE",
        nextAction: result === "PAYMENT_PROMISE" ? "RECORDAR_PROMESA" : result === "ESCALATED_HUMAN" ? "GESTOR_HUMANO" : result === "CLAIMED_ALREADY_PAID" ? "ESPERAR_COMPROBANTE" : null,
        recordingUrl: duration > 0 ? `https://storage.globalgo.local/recordings/${traceId}.mp3` : null,
        transcript: duration > 0 ? `DIANA: Hola ${firstName}, te llamo de Global Go. Cliente: Si, dime. DIANA valida identidad y ejecuta flujo ${body.scenario}.` : null,
        summary,
        retellRawPayload: { mode: "demo", scenario: body.scenario, trace_id: traceId },
        debugTraceId: traceId
      }
    });

    if (duration > 0) {
      await prisma.callTurn.createMany({
        data: [
          { callId: call.id, speaker: "DIANA", message: `Hola ${firstName}, te llamo de Global Go. Mira, queria revisar algo contigo.`, timestampMs: 0 },
          { callId: call.id, speaker: "CUSTOMER", message: body.scenario === "already_paid" ? "Yo ya pague por Yape." : "Si, dime.", timestampMs: 2800, intentDetected: intent, confidence: "0.9200" },
          { callId: call.id, speaker: "DIANA", message: "Antes de mencionar cuotas, confirmo tu fecha de nacimiento.", timestampMs: 5500 },
          { callId: call.id, speaker: "DIANA", message: summary, timestampMs: 8800, intentDetected: intent, confidence: "0.9400" }
        ]
      });
    }

    await prisma.callEvent.create({
      data: {
        callId: call.id,
        retellCallId: call.retellCallId,
        eventType: body.scenario === "no_answer" ? "call_no_answer" : "call_analyzed",
        eventPayload: { scenario: body.scenario, result, intent, profile, debug_trace_id: traceId },
        idempotencyKey: `demo-${call.id}`,
        processedAt: new Date(),
        processingStatus: "PROCESSED"
      }
    });

    let promise = null;
    let claim = null;
    let escalation = null;
    let whatsapp = null;

    if (body.scenario === "payment_promise") {
      promise = await prisma.paymentPromise.create({
        data: {
          customerId: customer.id,
          callId: call.id,
          amount: customer.weeklyInstallmentAmount,
          promisedDate: new Date(Date.now() + 2 * 86_400_000),
          status: "PENDIENTE",
          notes: customer.brokenPromisesCount >= 2 && !customer.trustVoteUsed ? "Voto de confianza aplicado en demo" : "Promesa demo maximo 48 horas"
        }
      });
      whatsapp = await whatsappAdapter.send({
        customerId: customer.id,
        callId: call.id,
        promiseId: promise.id,
        phoneTo: customer.phoneWhatsapp ?? customer.phonePrimary,
        templateName: "POST_LLAMADA_PROMESA",
        payload: { amount: customer.weeklyInstallmentAmount.toString(), promisedDate: promise.promisedDate.toISOString().slice(0, 10) }
      });
    }

    if (body.scenario === "payment_live") {
      whatsapp = await whatsappAdapter.send({
        customerId: customer.id,
        callId: call.id,
        phoneTo: customer.phoneWhatsapp ?? customer.phonePrimary,
        templateName: "POST_LLAMADA_PAGO",
        payload: { amount: customer.weeklyInstallmentAmount.toString(), channel: "WEB_TARJETA" }
      });
    }

    if (body.scenario === "already_paid") {
      claim = await prisma.paymentClaim.create({
        data: { customerId: customer.id, callId: call.id, claimDate: new Date(), status: "PENDIENTE_COMPROBANTE", notes: "Demo: cliente afirma pago, falta comprobante." }
      });
      whatsapp = await whatsappAdapter.send({
        customerId: customer.id,
        callId: call.id,
        phoneTo: customer.phoneWhatsapp ?? customer.phonePrimary,
        templateName: "YA_PAGO_SIN_COMPROBANTE",
        payload: { proofPhone: "999-999-999" }
      });
    }

    if (["human_escalation", "asked_robot", "hostile"].includes(body.scenario)) {
      escalation = await prisma.humanEscalation.create({
        data: {
          customerId: customer.id,
          callId: call.id,
          reason: body.scenario === "asked_robot" ? "PREGUNTA_ROBOT" : body.scenario === "hostile" ? "HOSTIL" : "DERIVACION_HUMANA",
          priority: customer.delinquencyStage >= 3 || body.scenario === "asked_robot" ? "ALTA" : "MEDIA",
          status: "ABIERTA",
          scheduledAt: new Date(Date.now() + 86_400_000),
          preferredChannel: "TELEFONO",
          notes: summary
        }
      });
    }

    if (body.scenario === "do_not_call") {
      await prisma.customer.update({ where: { id: customer.id }, data: { doNotCall: true, nextAction: "NO_LLAMAR_BOT", contactStatus: "NO_LLAMAR" } });
    }
    if (body.scenario === "asked_robot") {
      await prisma.customer.update({ where: { id: customer.id }, data: { askedIfRobot: true, nextAction: "HUMANO_OBLIGATORIO", contactStatus: "ROBOT" } });
    }

    await prisma.outboxEvent.create({
      data: { eventType: `DEMO_${result}`, payload: { debug_trace_id: traceId, callId: call.id, customerId: customer.id }, status: "PROCESSED", processedAt: new Date() }
    });
    await prisma.systemLog.create({
      data: {
        level: body.scenario === "hostile" ? "warn" : "info",
        service: "demo",
        traceId,
        customerId: customer.id,
        callId: call.id,
        retellCallId: call.retellCallId,
        action: "DEMO_SCENARIO_RUN",
        message: summary,
        context: { scenario: body.scenario, result, intent, profile }
      }
    });

    return { traceId, call, promise, claim, escalation, whatsapp };
  });

  app.get("/promises", async () => prisma.paymentPromise.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { customer: true, call: true } }));
  app.patch("/promises/:id/fulfilled", async (request: any) => {
    const where = z.object({ id: z.string().uuid() }).parse(request.params);
    const updated = await prisma.paymentPromise.update({ where, data: { status: "CUMPLIDA", fulfilledAt: new Date() } });
    void recordAudit({ request, action: "promise.fulfilled", entityType: "promise", entityId: where.id, after: { status: "CUMPLIDA" } });
    await syncCustomerPromiseDates(updated.customerId);
    return updated;
  });
  app.patch("/promises/:id/broken", async (request: any) => {
    const where = z.object({ id: z.string().uuid() }).parse(request.params);
    const updated = await prisma.paymentPromise.update({ where, data: { status: "INCUMPLIDA", brokenAt: new Date() } });
    void recordAudit({ request, action: "promise.broken", entityType: "promise", entityId: where.id, after: { status: "INCUMPLIDA" } });
    await syncCustomerPromiseDates(updated.customerId);
    return updated;
  });

  app.get("/payment-claims", async () => prisma.paymentClaim.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { customer: true, call: true } }));
  app.get("/whatsapp-messages", async () => prisma.whatsappMessage.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { customer: true, call: true, promise: true } }));
  app.get("/escalations", async () => prisma.humanEscalation.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { customer: true, call: true } }));
  app.patch("/escalations/:id/status", async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({ status: z.string(), assignedTo: z.string().uuid().optional(), notes: z.string().optional() }).parse(request.body);
    const before = await prisma.humanEscalation.findUnique({ where: { id } });
    const updated = await prisma.humanEscalation.update({ where: { id }, data: body });
    void recordAudit({ request, action: "escalation.status", entityType: "escalation", entityId: id, before: { status: before?.status }, after: body });
    return updated;
  });
  app.get("/quality/reviews", async () => prisma.qualityReview.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { call: { include: { customer: true } }, reviewer: true } }));
  app.post("/quality/reviews", async (request) => {
    const body = z.object({
      callId: z.string().uuid(),
      reviewerId: z.string().uuid(),
      score: z.coerce.number(),
      soundedHuman: z.boolean(),
      legalComplianceOk: z.boolean(),
      identityValidationOk: z.boolean(),
      notes: z.string().optional()
    }).parse(request.body);
    return prisma.qualityReview.create({ data: { ...body, score: String(body.score) } });
  });
  app.get("/logs/system", async () => prisma.systemLog.findMany({ orderBy: { createdAt: "desc" }, take: 200 }));
  app.get("/outbox", async () => prisma.outboxEvent.findMany({ orderBy: { createdAt: "desc" }, take: 100 }));
  app.get("/settings/holidays", async () => prisma.holiday.findMany({ orderBy: { date: "asc" } }));
  app.post("/settings/holidays", async (request) => {
    const body = z.object({ date: z.string(), name: z.string(), active: z.boolean().default(true) }).parse(request.body);
    return prisma.holiday.create({ data: { date: new Date(body.date), name: body.name, active: body.active } });
  });

  app.get("/dashboard/summary", dashboardSummary);
  app.get("/dashboard/operations", dashboardSummary);
  app.get("/dashboard/collections", dashboardSummary);
  app.get("/dashboard/quality", dashboardSummary);
  app.get("/dashboard/errors", async () => prisma.systemLog.findMany({ where: { level: { in: ["error", "fatal"] } }, orderBy: { createdAt: "desc" }, take: 100 }));
  app.get("/dashboard/calls", async () => prisma.call.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { customer: true, promises: true, whatsappMessages: true, humanEscalations: true, paymentClaims: true } }));
  app.get("/dashboard/promises", async () => prisma.paymentPromise.findMany({ orderBy: { createdAt: "desc" }, take: 100 }));
  app.get("/dashboard/export/calls.csv", async (_request, reply) => {
    const calls = await prisma.call.findMany({ orderBy: { createdAt: "desc" }, take: 1000 });
    const rows = ["id,retell_call_id,status,result,intent,profile,created_at"].concat(
      calls.map((c: Call) => [c.id, c.retellCallId, c.status, c.callResult, c.detectedIntent, c.detectedProfile, c.createdAt.toISOString()].map((v) => `"${v ?? ""}"`).join(","))
    );
    return reply.header("content-type", "text/csv").send(rows.join("\n"));
  });

  app.get("/debug/trace/:traceId", async (request) => {
    const { traceId } = z.object({ traceId: z.string() }).parse(request.params);
    const [logs, calls, events, outbox] = await Promise.all([
      prisma.systemLog.findMany({ where: { traceId }, orderBy: { createdAt: "asc" } }),
      prisma.call.findMany({ where: { debugTraceId: traceId }, orderBy: { createdAt: "asc" } }),
      prisma.callEvent.findMany({ where: { eventPayload: { path: ["debug_trace_id"], equals: traceId } }, orderBy: { receivedAt: "asc" } }),
      prisma.outboxEvent.findMany({ where: { payload: { path: ["debug_trace_id"], equals: traceId } }, orderBy: { createdAt: "asc" } })
    ]);
    return { traceId, logs, calls, events, outbox };
  });
  // --- Grupo de rutas /scripts: guiones editables con audio pre-renderizado (Fase 2 flow mode) ---
  const validScriptKeys = new Set<string>([
    ...GLOBAL_BLOCK_KEYS,
    ...[1, 2, 3, 4].flatMap((stage) => STAGE_BLOCK_KEYS.map((name) => `t${stage}.${name}`))
  ]);

  function wrapPcmInWav(pcm: Buffer, sampleRate = 8000, channels = 1, bitsPerSample = 16): Buffer {
    const blockAlign = (channels * bitsPerSample) / 8;
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVE", 8, "ascii");
    header.write("fmt ", 12, "ascii");
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * blockAlign, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bitsPerSample, 34);
    header.write("data", 36, "ascii");
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]);
  }

  app.get("/scripts", async (request) => {
    const query = z.object({
      stage: z.coerce.number().int().min(1).max(4).optional(),
      etapa: z.string().trim().min(1).optional(),
      key: z.string().trim().min(1).optional(),
      active: z.enum(["true", "false"]).transform((value) => value === "true").optional()
    }).parse(request.query ?? {});
    const blocks = await listScriptBlocks({ stage: query.stage, key: query.key, active: query.active });
    return query.etapa ? blocks.filter((block) => block.etapa === query.etapa) : blocks;
  });

  app.post("/scripts", async (request) => {
    const body = z.object({
      key: z.string().trim().min(1),
      etapa: z.string().trim().min(1),
      variant: z.coerce.number().int().min(1).max(5).default(1),
      text: z.string().trim().min(1),
      active: z.boolean().default(true)
    }).parse(request.body);
    if (!validScriptKeys.has(body.key)) {
      throw new HttpError(400, `Clave de guion invalida: ${body.key}. Usa t{1-4}.<bloque> o una clave global g.*`);
    }
    const stage = body.key.startsWith("g.") ? null : Number(body.key.charAt(1));
    return upsertScriptBlock({ key: body.key, stage, etapa: body.etapa, variant: body.variant, text: body.text, active: body.active });
  });

  app.patch("/scripts/:id", async (request) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const body = z.object({
      text: z.string().trim().min(1).optional(),
      active: z.boolean().optional()
    }).refine((value) => value.text !== undefined || value.active !== undefined, { message: "Debes enviar text o active" }).parse(request.body ?? {});
    const block = await getScriptBlock(id);
    if (!block) throw new HttpError(404, "Bloque de guion no encontrado");
    return upsertScriptBlock({
      key: block.key,
      stage: block.stage,
      etapa: block.etapa,
      variant: block.variant,
      text: body.text ?? block.text,
      active: body.active ?? block.active
    });
  });

  // Renderiza todos los bloques PENDING (p.ej. sembrados por seed): audio para los
  // que no tienen placeholders y marca de plantilla para los que sí (skippedTemplates).
  app.post("/scripts/render-all", async () => renderAllPendingBlocks());

  app.post("/scripts/:id/render", async (request) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const block = await getScriptBlock(id);
    if (!block) throw new HttpError(404, "Bloque de guion no encontrado");
    const rendered = await renderScriptBlock(id);
    return rendered ?? (await getScriptBlock(id));
  });

  app.get("/scripts/:id/audio", async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const block = await getScriptBlock(id);
    if (!block) throw new HttpError(404, "Bloque de guion no encontrado");
    if (!block.audioPath || block.audioStatus !== "RENDERED") throw new HttpError(404, "El bloque no tiene audio renderizado");
    let raw: Buffer;
    try {
      raw = await readFile(block.audioPath);
    } catch {
      throw new HttpError(404, "Archivo de audio no disponible");
    }
    const wav = raw.length >= 4 && raw.subarray(0, 4).toString("ascii") === "RIFF" ? raw : wrapPcmInWav(raw);
    return reply.header("content-type", "audio/wav").header("cache-control", "no-store").send(wav);
  });
  // --- fin grupo /scripts ---

  // --- Grupo de rutas /callcenter: campana bulk + puenteo, para el dashboard de supervision (QA) ---
  app.post("/callcenter/campaigns", async (request) => {
    const body = z.object({
      phones: z.array(z.string()).min(1),
      operatorNumber: z.string().trim().optional(),
      name: z.string().trim().optional()
    }).parse(request.body);
    const { createCampaign } = await import("./modules/callcenter/callcenter.service.js");
    return createCampaign(body);
  });

  app.get("/callcenter/campaigns", async (request) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }).parse(request.query);
    const { listCampaigns } = await import("./modules/callcenter/callcenter.service.js");
    return { campaigns: await listCampaigns(limit) };
  });

  app.get("/callcenter/campaigns/:id", async (request) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const { getCampaign } = await import("./modules/callcenter/callcenter.service.js");
    const campaign = await getCampaign(id);
    if (!campaign) throw new HttpError(404, "Campana no encontrada");
    return campaign;
  });

  app.get("/callcenter/calls", async (request) => {
    const { campaignRunId, limit } = z.object({
      campaignRunId: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(500).optional()
    }).parse(request.query);
    const { listAttempts } = await import("./modules/callcenter/callcenter.service.js");
    return { attempts: await listAttempts({ campaignRunId, limit }) };
  });

  app.post("/callcenter/test-bridge", async (request) => {
    const body = z.object({
      phone: z.string().trim().min(3),
      operatorNumber: z.string().trim().optional()
    }).parse(request.body);
    const { bridgeSingle } = await import("./modules/callcenter/callcenter.service.js");
    return bridgeSingle(body);
  });

  // Lista de operadores para el selector del Call Center (subconjunto no sensible).
  // La pueden ver quienes lanzan campanas (calls:start), no solo el admin.
  app.get("/callcenter/operators", { preHandler: [(app as any).authorize("calls:start")] }, async () =>
    listOperators()
  );

  // Despacho coherente: elige LEADS (clientes) + OPERADORES creados y lanza en modo
  // cola. Los operadores marcados entran a la cola (QueueAdd via presencia READY);
  // DIANA marca a los leads y el que contesta se reparte entre esos operadores.
  app.post("/callcenter/dispatch", { preHandler: [(app as any).authorize("calls:start")] }, async (request) => {
    const body = z
      .object({
        customerIds: z.array(z.string().uuid()).min(1).max(20),
        operatorIds: z.array(z.string().uuid()).max(20).default([]),
        name: z.string().trim().optional()
      })
      .parse(request.body);

    // 1) Conectar a los operadores elegidos (presencia READY -> QueueAdd).
    const operators: Array<{ id: string; name: string; phoneNumber: string | null; connected: boolean; detail: string }> = [];
    for (const operatorId of body.operatorIds) {
      const op = await prisma.user.findUnique({ where: { id: operatorId }, include: { agent: true } });
      if (!op || op.role !== "OPERADOR") { operators.push({ id: operatorId, name: "?", phoneNumber: null, connected: false, detail: "no es operador" }); continue; }
      try {
        const r = await setPresence(op.id, "READY");
        operators.push({ id: op.id, name: op.name, phoneNumber: r.phoneNumber, connected: true, detail: r.ami });
      } catch (error) {
        const msg = error instanceof OperatorError ? error.message : "no se pudo conectar";
        operators.push({ id: op.id, name: op.name, phoneNumber: op.agent?.phoneNumber ?? null, connected: false, detail: msg });
      }
    }

    // 2) Marcar a los leads en modo cola (nadie se cuelga: entran en espera).
    const { startBulkDial } = await import("./modules/voice/bulk-dialer.js");
    const result = await startBulkDial({ customerIds: body.customerIds, mode: "queue", requestedBy: "callcenter-dispatch" });

    // 3) Resolver nombres/telefonos de los leads para la tabla en vivo.
    const customers = await prisma.customer.findMany({ where: { id: { in: body.customerIds } }, select: { id: true, fullName: true, phonePrimary: true } });
    const byId = new Map(customers.map((c) => [c.id, c]));
    const leads = [
      ...result.originated.map((o) => ({ customerId: o.customerId, name: byId.get(o.customerId)?.fullName ?? "Cliente", phone: byId.get(o.customerId)?.phonePrimary ?? "", sessionId: o.sessionId, error: null as string | null })),
      ...result.failed.map((f) => ({ customerId: f.customerId, name: byId.get(f.customerId)?.fullName ?? "Cliente", phone: byId.get(f.customerId)?.phonePrimary ?? "", sessionId: null as string | null, error: f.error }))
    ];

    void recordAudit({
      request: request as any,
      action: "callcenter.dispatch",
      entityType: "campaign",
      entityId: result.groupId,
      metadata: { name: body.name ?? null, leads: body.customerIds.length, operators: operators.map((o) => ({ id: o.id, connected: o.connected })) }
    });
    return { groupId: result.groupId, name: body.name ?? null, operators, leads };
  });

  // Estado en vivo del despacho: estado por sesion de cada lead.
  app.get("/callcenter/dispatch/:groupId", { preHandler: [(app as any).authenticate] }, async (request) => {
    const { groupId } = z.object({ groupId: z.string().min(1) }).parse(request.params);
    const { bulkGroupStatus } = await import("./modules/voice/bulk-dialer.js");
    const status = await bulkGroupStatus(groupId);
    if (!status) throw new HttpError(404, "Despacho no encontrado");
    const sessions = status.sessions.length
      ? await prisma.voiceSession.findMany({ where: { id: { in: status.sessions } }, include: { customer: true } })
      : [];
    const leads = sessions.map((s) => ({
      sessionId: s.id,
      name: s.customer?.fullName ?? "Cliente",
      phone: s.customer?.phonePrimary ?? "",
      status: s.status,
      startedAt: s.startedAt,
      endedAt: s.endedAt
    }));
    return { groupId, done: status.done, leads };
  });

  // Warm transfer: DIANA saluda, valida identidad por fecha de nacimiento y
  // recien ahi transfiere al operador (a diferencia de test-bridge, que puentea
  // apenas contesta sin que DIANA hable).
  app.post("/callcenter/warm-transfer", async (request) => {
    const body = z.object({
      customerId: z.string().trim().uuid(),
      requestedBy: z.string().trim().optional()
    }).parse(request.body);
    const { originateCustomerAsteriskCall } = await import("./modules/voice/voice-orchestrator.service.js");
    const { session, originate } = await originateCustomerAsteriskCall({
      customerId: body.customerId,
      requestedBy: body.requestedBy ?? "warm-transfer",
      flowMode: "screen_transfer"
    });
    return { sessionId: session.id, originate };
  });
  // --- fin grupo /callcenter ---

  // --- WebSocket de escucha de supervision en vivo (QA, brief §12.3) ---
  // Se engancha al http.Server subyacente (app.server) via el evento `upgrade`.
  // Usamos ws con noServer para no depender de @fastify/websocket. El WSS se
  // cierra en el hook onClose para no colgar los tests de integracion (que hacen
  // buildApp()+app.close() repetidamente).
  const listenWss = new WebSocketServer({ noServer: true });
  const listenPathRegex = /^\/voice\/listen\/([^/]+)$/;

  app.server.on("upgrade", (req, socket, head) => {
    const [path, queryString] = (req.url ?? "").split("?");
    const match = listenPathRegex.exec(path);
    if (!match) {
      socket.destroy();
      return;
    }
    // Fase 0 seguridad: la escucha en vivo transmite audio de llamadas -> exige
    // JWT valido via ?token= (los WebSocket del navegador no mandan headers).
    if (env.API_AUTH_ENFORCED) {
      const token = new URLSearchParams(queryString ?? "").get("token");
      try {
        if (!token) throw new Error("missing token");
        app.jwt.verify(token);
      } catch {
        socket.destroy();
        return;
      }
    }
    const sessionId = decodeURIComponent(match[1]);
    listenWss.handleUpgrade(req, socket, head, (ws) => {
      // Primer mensaje del contrato: header JSON con el formato del stream binario.
      try {
        ws.send(JSON.stringify(LISTEN_HEADER));
      } catch {
        try { ws.close(); } catch { /* noop */ }
        return;
      }
      const unsubscribe = subscribeListen(
        sessionId,
        (chunk) => {
          if (ws.readyState === ws.OPEN) ws.send(chunk, { binary: true });
        },
        () => {
          try { ws.close(); } catch { /* noop */ }
        }
      );
      ws.on("close", () => unsubscribe());
      ws.on("error", () => unsubscribe());
    });
  });

  app.addHook("onClose", async () => {
    for (const client of listenWss.clients) {
      try { client.terminate(); } catch { /* noop */ }
    }
    await new Promise<void>((resolve) => listenWss.close(() => resolve()));
  });
  // --- fin WebSocket de escucha ---

  app.get("/health", async () => ({ status: "ok" }));
  app.get("/ready", async () => {
    await prisma.$queryRaw`select 1`;
    return { status: "ready" };
  });

  return app;
}
