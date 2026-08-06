// Call center multioperador: gestion de operadores (usuarios rol OPERADOR con un
// telefono propio) y su presencia en la cola. El "admin principal" (rol ADMIN)
// crea/administra operadores; cada operador hace login/pausa/logout, lo que lo
// agrega/pausa/quita como MIEMBRO de la cola de Asterisk via AMI.
//
// Aditivo: reutiliza los modelos Agent/AgentSession (Fase A0, antes inertes) y la
// cola app_queue ya existente. El telefono se marca por el trunk
// (Local/<phone>@diana-agent-dial), sin softphone.
import bcrypt from "bcryptjs";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { UserRole } from "../../shared/domain/enums.js";
import {
  normalizeOutboundPhoneNumber,
  queueAddMember,
  queuePause,
  queueRemoveMember
} from "../asterisk/ami.client.js";

export type PresenceState = "READY" | "PAUSED" | "LOGGED_OUT";

const QUEUE = env.CALLCENTER_QUEUE_NAME;

export class OperatorError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function sanitizeOperator(user: any) {
  const agent = user.agent ?? null;
  const openSession = agent?.sessions?.find((s: any) => !s.logoutAt) ?? null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    active: user.active,
    phoneNumber: agent?.phoneNumber ?? null,
    agentActive: agent?.active ?? false,
    presence: (openSession?.state ?? "LOGGED_OUT") as PresenceState,
    pauseReason: openSession?.pauseReason ?? null,
    since: openSession?.loginAt ?? null
  };
}

export async function listOperators() {
  const users = await prisma.user.findMany({
    where: { role: UserRole.OPERADOR },
    orderBy: { createdAt: "asc" },
    include: { agent: { include: { sessions: { where: { logoutAt: null }, orderBy: { loginAt: "desc" }, take: 1 } } } }
  });
  return users.map(sanitizeOperator);
}

export async function createOperator(input: { name: string; email: string; password: string; phoneNumber: string }) {
  const phone = normalizeOutboundPhoneNumber(input.phoneNumber);
  if (!phone || phone.length < 6) throw new OperatorError(400, "Telefono invalido");
  const email = input.email.trim().toLowerCase();

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) throw new OperatorError(409, "Ya existe un usuario con ese email");
  const phoneTaken = await prisma.agent.findUnique({ where: { phoneNumber: phone } });
  if (phoneTaken) throw new OperatorError(409, "Ya existe un operador con ese telefono");

  const passwordHash = await bcrypt.hash(input.password, 10);
  const user = await prisma.user.create({
    data: {
      name: input.name.trim(),
      email,
      passwordHash,
      role: UserRole.OPERADOR,
      active: true,
      agent: { create: { phoneNumber: phone, active: true } }
    },
    include: { agent: { include: { sessions: { where: { logoutAt: null }, orderBy: { loginAt: "desc" }, take: 1 } } } }
  });
  return sanitizeOperator(user);
}

export async function updateOperator(
  id: string,
  patch: { name?: string; password?: string; phoneNumber?: string; active?: boolean }
) {
  const user = await prisma.user.findUnique({ where: { id }, include: { agent: true } });
  if (!user || user.role !== UserRole.OPERADOR) throw new OperatorError(404, "Operador no encontrado");

  const userData: Record<string, unknown> = {};
  if (patch.name !== undefined) userData.name = patch.name.trim();
  if (patch.active !== undefined) userData.active = patch.active;
  if (patch.password) userData.passwordHash = await bcrypt.hash(patch.password, 10);

  let phone: string | undefined;
  if (patch.phoneNumber !== undefined) {
    phone = normalizeOutboundPhoneNumber(patch.phoneNumber);
    if (!phone || phone.length < 6) throw new OperatorError(400, "Telefono invalido");
    const taken = await prisma.agent.findFirst({ where: { phoneNumber: phone, NOT: { userId: id } } });
    if (taken) throw new OperatorError(409, "Ya existe un operador con ese telefono");
  }

  await prisma.$transaction(async (tx) => {
    if (Object.keys(userData).length) await tx.user.update({ where: { id }, data: userData });
    if (phone !== undefined || patch.active !== undefined) {
      const agentData: Record<string, unknown> = {};
      if (phone !== undefined) agentData.phoneNumber = phone;
      // Desactivar el usuario tambien desactiva su agente (no puede recibir cola).
      if (patch.active === false) agentData.active = false;
      if (patch.active === true) agentData.active = true;
      if (user.agent) {
        if (Object.keys(agentData).length) await tx.agent.update({ where: { userId: id }, data: agentData });
      } else if (phone) {
        await tx.agent.create({ data: { userId: id, phoneNumber: phone, active: true } });
      }
    }
  });

  // Si se desactiva, sacarlo de la cola por las dudas (best-effort).
  if (patch.active === false && (user.agent?.phoneNumber || phone)) {
    const p = phone ?? user.agent?.phoneNumber;
    if (p) await queueRemoveMember(QUEUE, p).catch(() => undefined);
  }

  const fresh = await prisma.user.findUnique({
    where: { id },
    include: { agent: { include: { sessions: { where: { logoutAt: null }, orderBy: { loginAt: "desc" }, take: 1 } } } }
  });
  return sanitizeOperator(fresh);
}

/** Estado de presencia actual del operador (para GET /agents/me). */
export async function getOwnPresence(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { agent: { include: { sessions: { where: { logoutAt: null }, orderBy: { loginAt: "desc" }, take: 1 } } } }
  });
  if (!user || user.role !== UserRole.OPERADOR) throw new OperatorError(403, "Solo operadores tienen presencia");
  if (!user.agent) throw new OperatorError(409, "Operador sin agente/telefono configurado");
  return sanitizeOperator(user);
}

/**
 * Cambia la presencia del operador y sincroniza la membresia de la cola:
 *  READY       -> QueueAdd (o QueuePause=false si venia pausado)
 *  PAUSED      -> QueuePause=true
 *  LOGGED_OUT  -> QueueRemove
 * La verdad de negocio (AgentSession) se persiste; el AMI es best-effort y su
 * resultado se devuelve para diagnostico.
 */
export async function setPresence(userId: string, target: PresenceState, reason?: string) {
  const agent = await prisma.agent.findUnique({
    where: { userId },
    include: { sessions: { where: { logoutAt: null }, orderBy: { loginAt: "desc" }, take: 1 } }
  });
  if (!agent) throw new OperatorError(409, "Operador sin agente/telefono configurado");
  if (!agent.phoneNumber) throw new OperatorError(409, "Operador sin telefono configurado");
  if (!agent.active && target !== "LOGGED_OUT") throw new OperatorError(403, "Operador desactivado por el administrador");

  const phone = agent.phoneNumber;
  const open = agent.sessions[0] ?? null;
  let amiMessage = "";

  if (target === "LOGGED_OUT") {
    if (open) await prisma.agentSession.update({ where: { id: open.id }, data: { state: "LOGGED_OUT", logoutAt: new Date() } });
    amiMessage = (await queueRemoveMember(QUEUE, phone).catch((e) => ({ ok: false, message: String(e?.message ?? e) }))).message;
  } else if (target === "PAUSED") {
    if (!open) throw new OperatorError(409, "Debes iniciar sesion antes de pausar");
    await prisma.agentSession.update({ where: { id: open.id }, data: { state: "PAUSED", pauseReason: reason ?? null } });
    amiMessage = (await queuePause(QUEUE, phone, true, reason).catch((e) => ({ ok: false, message: String(e?.message ?? e) }))).message;
  } else {
    // READY
    if (!open) {
      await prisma.agentSession.create({ data: { agentId: agent.id, state: "READY" } });
      amiMessage = (await queueAddMember(QUEUE, phone, { memberName: `op-${phone}` }).catch((e) => ({ ok: false, message: String(e?.message ?? e) }))).message;
    } else {
      await prisma.agentSession.update({ where: { id: open.id }, data: { state: "READY", pauseReason: null } });
      // Reactivar: por si estaba pausado o el proceso reinicio, aseguramos ambas cosas.
      await queueAddMember(QUEUE, phone, { memberName: `op-${phone}` }).catch(() => undefined);
      amiMessage = (await queuePause(QUEUE, phone, false).catch((e) => ({ ok: false, message: String(e?.message ?? e) }))).message;
    }
  }

  logger.info({ userId, phone, target, queue: QUEUE, amiMessage }, "operator presence updated");
  return { presence: target, phoneNumber: phone, queue: QUEUE, ami: amiMessage };
}
