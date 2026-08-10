// Fase 1 auditoria de acciones: registro persistente de "quien hizo que" en
// audit_logs (tabla que existia pero nadie escribia). Cada mutacion relevante
// llama a recordAudit con el request autenticado: se captura usuario (sub del
// JWT), IP (respetando proxy) y user-agent, mas el antes/despues de la entidad.
//
// Best-effort deliberado: la auditoria JAMAS rompe la operacion de negocio
// (si la escritura falla se loguea y se sigue). Responde a: ¿quien modifico
// este cliente? ¿quien cambio este estado? ¿que hizo tal operador y cuando?
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";

export interface AuditInput {
  /** Request de Fastify autenticado (o null para acciones de sistema). */
  request?: {
    user?: { sub?: string; email?: string; role?: string };
    ip?: string;
    headers?: Record<string, unknown>;
  } | null;
  action: string; // p.ej. "customer.update", "operator.create", "voice.originate"
  entityType: string; // p.ej. "customer", "user", "voice_session"
  entityId: string;
  before?: unknown;
  after?: unknown;
  metadata?: Record<string, unknown>;
}

function clientIp(request: AuditInput["request"]): string | null {
  if (!request) return null;
  const fwd = request.headers?.["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0].trim();
  return request.ip ?? null;
}

// Campos que nunca deben quedar en el log (hashes/secretos).
const REDACTED_KEYS = new Set(["passwordHash", "password", "sipPassword", "authToken", "apiKey"]);

function sanitize(value: unknown): unknown {
  if (!value || typeof value !== "object") return value ?? undefined;
  if (Array.isArray(value)) return value.map(sanitize);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = REDACTED_KEYS.has(k) ? "[REDACTED]" : v instanceof Date ? v.toISOString() : typeof v === "object" && v !== null ? sanitize(v) : v;
  }
  return out;
}

/** Registra una accion en audit_logs. Nunca lanza. */
export async function recordAudit(input: AuditInput): Promise<void> {
  try {
    const user = input.request?.user;
    await prisma.auditLog.create({
      data: {
        actorType: user?.sub ? "USER" : "SYSTEM",
        actorId: user?.email ?? null,
        userId: user?.sub ?? null,
        ipAddress: clientIp(input.request),
        userAgent: typeof input.request?.headers?.["user-agent"] === "string" ? (input.request.headers["user-agent"] as string).slice(0, 300) : null,
        action: input.action,
        entityType: input.entityType,
        entityId: String(input.entityId),
        before: sanitize(input.before) as object | undefined,
        after: sanitize(input.after) as object | undefined,
        metadata: input.metadata ? (sanitize(input.metadata) as object) : undefined
      }
    });
  } catch (error) {
    logger.error({ error: (error as Error)?.message, action: input.action }, "audit: fallo al registrar (no bloquea)");
  }
}

/** Consulta de auditoria con filtros simples (para /audit). */
export async function listAudit(filter: {
  entityType?: string;
  entityId?: string;
  userId?: string;
  action?: string;
  limit?: number;
}) {
  const where: Record<string, unknown> = {};
  if (filter.entityType) where.entityType = filter.entityType;
  if (filter.entityId) where.entityId = filter.entityId;
  if (filter.userId) where.userId = filter.userId;
  if (filter.action) where.action = { contains: filter.action };
  const rows = await prisma.auditLog.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: Math.min(filter.limit ?? 100, 500)
  });
  // Resolver nombres de usuario en un solo query (sin FK dura).
  const userIds = [...new Set(rows.map((r) => r.userId).filter(Boolean))] as string[];
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }) : [];
  const byId = new Map(users.map((u) => [u.id, u]));
  return rows.map((r) => ({ ...r, user: r.userId ? byId.get(r.userId) ?? null : null }));
}
