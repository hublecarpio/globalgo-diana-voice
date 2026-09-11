import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { chatwootAdapter } from "../chatwoot/chatwoot.adapter.js";
import { getStageStrategy } from "../conversation/stage.strategy.js";
import { smsAdapter } from "../sms/sms.adapter.js";
import { whatsappAdapter } from "../whatsapp/whatsapp.adapter.js";
import { runExternalEffect } from "./external-effect.js";
import { DEFERRED_EVENT_SMS, DEFERRED_EVENT_WHATSAPP } from "../outbox/deferred-handlers.js";
import { WhatsappTemplate } from "../../shared/domain/enums.js";
import { normalizeOutboundPhoneNumber, originateAsteriskCall } from "../asterisk/ami.client.js";
import { pickCallerId } from "../asterisk/caller-id.js";
import * as callcenterAudit from "../callcenter/callcenter.audit.js";
import { prepareRealtimeSession, takePreparedRealtimeSession } from "./realtime-session.js";
import { getVoiceProvider } from "./voice-provider.js";
import { getVoiceProviderStatus } from "./openai-audio.service.js";
import { DianaToolAction, VoiceSessionStartInput, VoiceTurnInput } from "./voice.types.js";
import {
  classifyRetryableCallResult,
  parseRetryDelaysSeconds,
  retryDelaySecondsForAttempt,
  shouldScheduleOutboundRetry
} from "./outbound-retry.policy.js";

function asMoney(value: unknown, fallback = 250) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resultForIntent(intent: string) {
  const map: Record<string, string> = {
    PROMETE_PAGAR: "PAYMENT_PROMISE",
    PAGA_AHORA: "PAYMENT_LIVE",
    YA_PAGO: "CLAIMED_ALREADY_PAID",
    NO_LLAMAR: "DO_NOT_CALL",
    PREGUNTA_ROBOT: "ESCALATED_HUMAN",
    SOLICITA_HUMANO: "ESCALATED_HUMAN",
    NO_PUEDE_PAGAR: "ESCALATED_HUMAN",
    HOSTIL: "HOSTILE",
    IDENTIDAD_VALIDADA: "CONTACTED_VALIDATED",
    IDENTIDAD_NO_VALIDADA: "CONTACTED_NOT_VALIDATED"
  };
  return map[intent] ?? "CONTACTED_NOT_VALIDATED";
}

function templateForPaymentClaim(): WhatsappTemplate {
  return "YA_PAGO_SIN_COMPROBANTE" as WhatsappTemplate;
}

function objectMeta(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

function retryPlanFromMeta(meta: unknown) {
  const record = objectMeta(meta);
  const retryPlan = objectMeta(record.retryPlan);
  return {
    source: String(record.source ?? ""),
    speechMode: record.speechMode === "NAME_ONLY_DEMO" ? "NAME_ONLY_DEMO" as const : "DOCUMENT_STRICT" as const,
    phoneNumber: typeof retryPlan.phoneNumber === "string" ? retryPlan.phoneNumber : undefined,
    rootSessionId: typeof retryPlan.rootSessionId === "string" ? retryPlan.rootSessionId : undefined,
    attemptNumber: Number(retryPlan.attemptNumber) > 0 ? Number(retryPlan.attemptNumber) : 1,
    maxAttempts: Number(retryPlan.maxAttempts) > 0 ? Number(retryPlan.maxAttempts) : env.OUTBOUND_MIN_ATTEMPTS
  };
}

async function getActiveTelephonyAccount() {
  const existing = await prisma.telephonyAccount.findFirst({ where: { active: true }, orderBy: { createdAt: "desc" } });
  if (existing) return existing;
  return prisma.telephonyAccount.create({
    data: {
      alias: env.ASTERISK_ALIAS,
      accountNumber: env.ASTERISK_ACCOUNT,
      sipUri: env.ASTERISK_URI,
      callerIds: [env.ASTERISK_ACCOUNT],
      passwordSecret: env.ASTERISK_PASSWORD_SECRET,
      allowSip: true,
      allowInterconnection: true,
      allowPinFree: false,
      active: true,
      audioSocketHost: env.ASTERISK_AUDIOSOCKET_HOST,
      audioSocketPort: env.ASTERISK_AUDIOSOCKET_PORT
    }
  });
}

export async function getVoiceRuntimeConfig() {
  const [telephonyAccounts, providers, sessions] = await Promise.all([
    prisma.telephonyAccount.findMany({ orderBy: { createdAt: "desc" } }),
    prisma.providerConfig.findMany({ orderBy: [{ service: "asc" }, { provider: "asc" }] }),
    prisma.voiceSession.findMany({ orderBy: { startedAt: "desc" }, take: 10, include: { customer: true, telephonyAccount: true, turns: { orderBy: { createdAt: "asc" } } } })
  ]);

  return {
    audioSocket: {
      enabled: env.ASTERISK_AUDIOSOCKET_ENABLED,
      host: env.ASTERISK_AUDIOSOCKET_HOST,
      port: env.ASTERISK_AUDIOSOCKET_PORT
    },
    voiceMode: env.VOICE_MODE,
    voicePipeline: getVoiceProviderStatus(),
    realtimeVoice: {
      builtin: env.OPENAI_REALTIME_VOICE,
      customVoiceIdConfigured: Boolean(env.OPENAI_REALTIME_VOICE_ID?.trim()),
      active: env.OPENAI_REALTIME_VOICE_ID?.trim() ? "custom" : "builtin"
    },
    openaiConfigured: Boolean(env.OPENAI_API_KEY),
    chatwootConfigured: Boolean(env.CHATWOOT_BASE_URL && env.CHATWOOT_ACCESS_TOKEN),
    sms: {
      mode: env.SMS_MODE,
      configured: env.SMS_MODE === "twilio"
        ? Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && (env.TWILIO_MESSAGING_SERVICE_SID || env.TWILIO_FROM_NUMBER))
        : false
    },
    whatsapp: {
      mode: env.WHATSAPP_MODE,
      configured: env.WHATSAPP_MODE === "cloud" ? Boolean(env.WHATSAPP_CLOUD_TOKEN && env.WHATSAPP_CLOUD_PHONE_NUMBER_ID) : false
    },
    telephonyAccounts,
    providers,
    recentSessions: sessions
  };
}

export async function startVoiceSession(input: VoiceSessionStartInput) {
  const account = input.telephonyAccountId
    ? await prisma.telephonyAccount.findUnique({ where: { id: input.telephonyAccountId } })
    : await getActiveTelephonyAccount();
  const customer = input.customerId ? await prisma.customer.findUnique({ where: { id: input.customerId } }) : null;

  const call = input.callId
    ? await prisma.call.findUnique({ where: { id: input.callId } })
    : customer
      ? await prisma.call.create({
          data: {
            retellCallId: `asterisk_${randomUUID()}`,
            customerId: customer.id,
            phoneCalled: customer.phonePrimary,
            direction: input.direction ?? "OUTBOUND",
            status: "IN_PROGRESS",
            startedAt: new Date(),
            retellRawPayload: { source: "asterisk-audiosocket", channelId: input.channelId ?? null },
            debugTraceId: `voice-${randomUUID()}`
          }
        })
      : null;

  return prisma.voiceSession.create({
    data: {
      callId: call?.id,
      customerId: customer?.id,
      telephonyAccountId: account?.id,
      channelId: input.channelId ?? `manual-${randomUUID()}`,
      direction: input.direction ?? "OUTBOUND",
      status: "ACTIVE",
      audioCodec: "slin16",
      sttProvider: env.STT_PROVIDER === "auto"
        ? (env.DEEPGRAM_API_KEY ? "deepgram" : env.OPENAI_API_KEY ? "openai" : "mock")
        : env.STT_PROVIDER,
      llmProvider: env.VOICE_MODE === "openai" ? "openai" : "mock",
      ttsProvider: env.TTS_PROVIDER === "auto"
        ? (env.CARTESIA_API_KEY && env.CARTESIA_TTS_VOICE_ID ? "cartesia" : env.OPENAI_API_KEY ? "openai" : "edge")
        : env.TTS_PROVIDER,
      metadata: (input.metadata ?? { source: "dashboard" }) as Prisma.InputJsonValue
    },
    include: { customer: true, call: true, telephonyAccount: true, turns: true }
  });
}

export async function originateCustomerAsteriskCall(input: {
  customerId: string;
  phoneNumber?: string;
  timeoutMs?: number;
  retryAttempt?: number;
  maxAttempts?: number;
  rootSessionId?: string;
  requestedBy?: string;
  speechMode?: "DOCUMENT_STRICT" | "NAME_ONLY_DEMO";
  flowMode?: "collections" | "screen_transfer";
}) {
  const customer = await prisma.customer.findUnique({ where: { id: input.customerId } });
  if (!customer) throw new Error("Customer not found");
  if (customer.doNotCall || customer.askedIfRobot) throw new Error("Customer must not be called by bot");

  const phoneNumber = input.phoneNumber ?? customer.phonePrimary;
  const attemptNumber = input.retryAttempt ?? 1;
  const maxAttempts = Math.max(input.maxAttempts ?? env.OUTBOUND_MIN_ATTEMPTS, env.OUTBOUND_MIN_ATTEMPTS);
  const session = await startVoiceSession({
    customerId: customer.id,
    channelId: `ami-originate-${randomUUID()}`,
    direction: "OUTBOUND",
    metadata: {
      source: "asterisk-ami",
      requestedBy: input.requestedBy ?? "api",
      speechMode: input.speechMode ?? "DOCUMENT_STRICT",
      flowMode: input.flowMode ?? "collections",
      retryPlan: {
        attemptNumber,
        maxAttempts,
        rootSessionId: input.rootSessionId,
        phoneNumber
      }
    }
  });

  if (env.VOICE_PRECONNECT_ENABLED && env.VOICE_REALTIME_ENABLED && env.VOICE_PIPELINE_MODE === "realtime") {
    prepareRealtimeSession(session.id);
  }
  if (env.VOICE_ORCHESTRATION_MODE === "flow") {
    // Pre-materializa los bloques de guion del cliente durante el ring
    // (fire-and-forget; import dinamico para evitar ciclos de modulos).
    import("../scripts/script.service.js")
      .then((mod) => mod.prematerializeForCustomer(customer.id))
      .catch((error) => logger.warn({ error, customerId: customer.id }, "prematerializeForCustomer fallo"));
  }

  let originate;
  try {
    originate = await originateAsteriskCall({
      phoneNumber,
      customerId: customer.id,
      callId: session.callId ?? undefined,
      sessionId: session.id,
      timeoutMs: input.timeoutMs,
      // Rotacion de DIDs: usa los caller IDs de la cuenta telefonica (si tiene
      // varios) o el pool del entorno; sticky/round-robin segun estrategia.
      callerId: pickCallerId({ customerId: customer.id, pool: session.telephonyAccount?.callerIds })
    });
  } catch (error: any) {
    takePreparedRealtimeSession(session.id)?.disposePrepared("originate_failed");
    error.session = session;
    throw error;
  }
  if (session.callId) {
    await prisma.call.update({
      where: { id: session.callId },
      data: {
        status: "INITIATED",
        retellRawPayload: {
          ...(session.call?.retellRawPayload && typeof session.call.retellRawPayload === "object" ? session.call.retellRawPayload : {}),
          retryPlan: { attemptNumber, maxAttempts, rootSessionId: input.rootSessionId, phoneNumber }
        } as Prisma.InputJsonValue
      }
    });
  }
  return { session, originate };
}

export async function attachAudioSocketToSession(input: {
  sessionId?: string;
  channelId: string;
  remoteAddress?: string;
}) {
  if (!input.sessionId) return null;
  const session = await prisma.voiceSession.findUnique({
    where: { id: input.sessionId },
    include: { customer: true, call: true, telephonyAccount: true, turns: { orderBy: { createdAt: "asc" } } }
  });
  if (!session) return null;
  return prisma.voiceSession.update({
    where: { id: session.id },
    data: {
      channelId: input.channelId,
      status: "ACTIVE",
      metadata: {
        ...((session.metadata && typeof session.metadata === "object" && !Array.isArray(session.metadata)) ? session.metadata : {}),
        audioSocket: {
          connectedAt: new Date().toISOString(),
          remoteAddress: input.remoteAddress ?? null
        }
      } as Prisma.InputJsonValue
    },
    include: { customer: true, call: true, telephonyAccount: true, turns: { orderBy: { createdAt: "asc" } } }
  });
}

export async function buildInitialVoiceGreeting(sessionId: string) {
  const session = await prisma.voiceSession.findUnique({
    where: { id: sessionId },
    include: { customer: true, turns: { orderBy: { createdAt: "asc" } } }
  });
  const customer = session?.customer;
  if (!customer) {
    return "Hola, buenas. Hablo con el titular?";
  }

  const metadata = session?.metadata;
  const speechMode = metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? metadata.speechMode
    : "DOCUMENT_STRICT";
  if (speechMode !== "NAME_ONLY_DEMO") {
    return getStageStrategy({
      fullName: customer.fullName,
      delinquencyStage: customer.delinquencyStage,
      currentOverdueInstallments: customer.currentOverdueInstallments,
      weeklyInstallmentAmount: customer.weeklyInstallmentAmount?.toString(),
      totalOverdueAmount: customer.totalOverdueAmount?.toString()
    }).opener;
  }
  const firstName = customer.fullName.split(" ")[0] || customer.fullName;
  return `Hola ${firstName}?`;
}

export async function executeToolAction(
  action: DianaToolAction,
  session: any,
  responseText: string,
  opts: { defer?: boolean } = {}
) {
  const customer = session.customer;
  const call = session.call;
  if (!customer) return null;

  // With defer: fast DB writes are still awaited, but WhatsApp sends are fired
  // without await (fire-and-forget) so the live call never waits on delivery.
  const dispatchWhatsapp = (
    input: Parameters<typeof whatsappAdapter.send>[0]
  ): Promise<{ queued: true } | Awaited<ReturnType<typeof whatsappAdapter.send>>> => {
    if (!opts.defer) return whatsappAdapter.send(input);
    whatsappAdapter.send(input).catch((error) => {
      logger.error(
        { error, customerId: input.customerId, templateName: input.templateName },
        "Deferred WhatsApp send failed"
      );
    });
    return Promise.resolve({ queued: true as const });
  };

  if (action.name === "register_promise") {
    const amount = asMoney(action.payload.amount, asMoney(customer.weeklyInstallmentAmount));
    const promise = await prisma.paymentPromise.create({
      data: {
        customerId: customer.id,
        callId: call?.id,
        amount: String(amount),
        promisedDate: new Date(action.payload.promisedDate),
        status: "PENDIENTE",
        notes: action.payload.reason
      }
    });
    // Fase 2 integridad: back-reference Call.promiseId (antes quedaba NULL) y
    // compromisos desnormalizados en el cliente. Best-effort: no rompe la llamada.
    if (call?.id) {
      await prisma.call.update({ where: { id: call.id }, data: { promiseId: promise.id } }).catch(() => undefined);
    }
    const { syncCustomerPromiseDates } = await import("../customers/customer-history.service.js");
    await syncCustomerPromiseDates(customer.id);
    const whatsapp = await dispatchWhatsapp({
      customerId: customer.id,
      callId: call?.id,
      promiseId: promise.id,
      phoneTo: customer.phoneWhatsapp ?? customer.phonePrimary,
      templateName: "POST_LLAMADA_PROMESA",
      payload: { amount: String(amount), promisedDate: action.payload.promisedDate, source: "voice" }
    });
    return { promise, whatsapp };
  }

  if (action.name === "register_payment_claim" && call?.id) {
    const claim = await prisma.paymentClaim.create({
      data: {
        customerId: customer.id,
        callId: call.id,
        claimDate: new Date(),
        proofReceived: false,
        status: "PENDIENTE_COMPROBANTE",
        notes: action.payload.reason
      }
    });
    const whatsapp = await dispatchWhatsapp({
      customerId: customer.id,
      callId: call.id,
      phoneTo: customer.phoneWhatsapp ?? customer.phonePrimary,
      templateName: templateForPaymentClaim(),
      payload: { proofPhone: "999-999-999", source: "voice" }
    });
    return { claim, whatsapp };
  }

  if (action.name === "escalate_human") {
    const escalation = await prisma.humanEscalation.create({
      data: {
        customerId: customer.id,
        callId: call?.id,
        reason: action.payload.reason,
        priority: action.payload.priority,
        status: "ABIERTA",
        scheduledAt: new Date(Date.now() + 86_400_000),
        preferredChannel: "TELEFONO",
        notes: responseText
      }
    });
    return { escalation };
  }

  if (action.name === "mark_do_not_call") {
    const updatedCustomer = await prisma.customer.update({
      where: { id: customer.id },
      data: { doNotCall: true, contactStatus: "NO_LLAMAR", nextAction: "NO_LLAMAR_BOT" }
    });
    return { customer: updatedCustomer };
  }

  if (action.name === "send_payment_link") {
    const whatsapp = await dispatchWhatsapp({
      customerId: customer.id,
      callId: call?.id,
      phoneTo: customer.phoneWhatsapp ?? customer.phonePrimary,
      templateName: "POST_LLAMADA_PAGO",
      payload: { paymentLink: `https://pagos.globalgo.example/customer/${customer.id}`, channel: action.payload.channel, source: "voice" }
    });
    return { whatsapp };
  }

  return null;
}

export async function processVoiceTurn(input: VoiceTurnInput) {
  const session = await prisma.voiceSession.findUnique({
    where: { id: input.sessionId },
    include: {
      customer: true,
      call: true,
      turns: { orderBy: { createdAt: "asc" } }
    }
  });
  if (!session) throw new Error("Voice session not found");
  if (session.status !== "ACTIVE") throw new Error("Voice session is not active");

  const provider = getVoiceProvider();
  const sessionMetadata = session.metadata && typeof session.metadata === "object" && !Array.isArray(session.metadata)
    ? session.metadata
    : {};
  const response = await provider.generate({
    customer: session.customer
      ? {
          fullName: session.customer.fullName,
          birthDate: session.customer.birthDate,
          currentOverdueInstallments: session.customer.currentOverdueInstallments,
          weeklyInstallmentAmount: session.customer.weeklyInstallmentAmount.toString(),
          totalOverdueAmount: session.customer.totalOverdueAmount.toString(),
          delinquencyStage: session.customer.delinquencyStage,
          brokenPromisesCount: session.customer.brokenPromisesCount,
          trustVoteUsed: session.customer.trustVoteUsed
        }
      : null,
    transcript: session.turns,
    userText: input.text,
    speechMode: sessionMetadata.speechMode === "NAME_ONLY_DEMO" ? "NAME_ONLY_DEMO" : "DOCUMENT_STRICT"
  });

  const turn = await prisma.voiceTurn.create({
    data: {
      sessionId: session.id,
      speaker: "CUSTOMER",
      inputText: input.text,
      outputText: response.text,
      intentDetected: response.intent,
      toolName: response.toolAction.name,
      toolPayload: response.toolAction.payload as Prisma.InputJsonValue,
      latencyMs: response.latencyMs,
      confidence: String(response.confidence)
    }
  });

  if (session.callId) {
    await prisma.callTurn.createMany({
      data: [
        { callId: session.callId, speaker: "CUSTOMER", message: input.text, intentDetected: response.intent, confidence: String(response.confidence) },
        { callId: session.callId, speaker: "DIANA", message: response.text, intentDetected: response.intent, confidence: String(response.confidence) }
      ]
    });
    await prisma.call.update({
      where: { id: session.callId },
      data: {
        status: "IN_PROGRESS",
        detectedIntent: response.intent,
        callResult: resultForIntent(response.intent),
        identityValidationStatus: response.intent === "IDENTIDAD_VALIDADA"
          ? "VALIDATED"
          : response.intent === "IDENTIDAD_NO_VALIDADA"
            ? "FAILED"
            : undefined,
        transcript: [...session.turns.map((item) => `${item.speaker}: ${item.inputText ?? item.outputText ?? ""}`), `CUSTOMER: ${input.text}`, `DIANA: ${response.text}`].join("\n"),
        summary: response.text
      }
    });
  }

  const actionResult = await executeToolAction(response.toolAction, session, response.text);
  await prisma.systemLog.create({
    data: {
      level: response.toolAction.name === "none" ? "info" : "warn",
      service: "voice",
      traceId: session.call?.debugTraceId ?? session.channelId ?? session.id,
      customerId: session.customerId ?? undefined,
      callId: session.callId ?? undefined,
      retellCallId: session.call?.retellCallId ?? undefined,
      action: "VOICE_TURN_PROCESSED",
      message: response.text,
      context: {
        intent: response.intent,
        provider: response.provider,
        model: response.model,
        cognitiveRoute: response.cognitiveRoute,
        routingReason: response.routingReason,
        reasoningEffort: response.reasoningEffort,
        requestId: response.requestId,
        fallbackReason: response.fallbackReason,
        toolAction: response.toolAction.name
      }
    }
  });

  return { sessionId: session.id, turn, response, actionResult };
}

async function scheduleRetryForFinishedSession(sessionId: string) {
  const session = await prisma.voiceSession.findUnique({
    where: { id: sessionId },
    include: {
      customer: true,
      call: true,
      turns: { orderBy: { createdAt: "asc" } }
    }
  });
  if (!session?.customer || !session.call || session.direction !== "OUTBOUND") return null;

  const plan = retryPlanFromMeta(session.metadata);
  if (plan.source !== "asterisk-ami") return null;

  const retryableResult = classifyRetryableCallResult({
    existingResult: session.call.callResult,
    durationSeconds: session.call.durationSeconds,
    turns: session.turns
  });
  const decision = shouldScheduleOutboundRetry({
    enabled: env.OUTBOUND_RETRY_ENABLED,
    doNotCall: session.customer.doNotCall,
    askedIfRobot: session.customer.askedIfRobot,
    attemptNumber: plan.attemptNumber,
    maxAttempts: plan.maxAttempts,
    retryableResult
  });

  const now = new Date();
  const nextAttemptNumber = plan.attemptNumber + 1;
  const nextRetryAt = decision.allowed
    ? new Date(now.getTime() + retryDelaySecondsForAttempt(plan.attemptNumber, parseRetryDelaysSeconds(env.OUTBOUND_RETRY_DELAYS_SECONDS)) * 1000)
    : null;
  const nextAction = decision.allowed ? `REINTENTAR_LLAMADA_${nextAttemptNumber}_DE_${plan.maxAttempts}` : session.customer.nextAction;

  await prisma.call.update({
    where: { id: session.call.id },
    data: {
      callResult: retryableResult ?? session.call.callResult,
      nextAction,
      retellRawPayload: {
        ...(session.call.retellRawPayload && typeof session.call.retellRawPayload === "object" ? session.call.retellRawPayload : {}),
        retryPlan: {
          attemptNumber: plan.attemptNumber,
          maxAttempts: plan.maxAttempts,
          rootSessionId: plan.rootSessionId ?? session.id,
          phoneNumber: plan.phoneNumber ?? session.call.phoneCalled,
          retryableResult,
          retryDecision: decision,
          nextRetryAt: nextRetryAt?.toISOString() ?? null
        }
      } as Prisma.InputJsonValue
    }
  });

  if (!decision.allowed || !nextRetryAt) return { scheduled: false, reason: decision.reason, retryableResult };

  const event = await prisma.outboxEvent.create({
    data: {
      eventType: "OUTBOUND_CALL_RETRY",
      status: "PENDING",
      nextRetryAt,
      payload: {
        sessionId: session.id,
        callId: session.call.id,
        customerId: session.customer.id,
        phoneNumber: plan.phoneNumber ?? session.call.phoneCalled,
        attemptNumber: nextAttemptNumber,
        maxAttempts: plan.maxAttempts,
        rootSessionId: plan.rootSessionId ?? session.id,
        speechMode: plan.speechMode,
        reason: retryableResult
      } as Prisma.InputJsonValue
    }
  });

  await prisma.customer.update({
    where: { id: session.customer.id },
    data: { lastCallAt: now, contactStatus: retryableResult === "VOICEMAIL" ? "BUZON" : "NO_CONTESTA", nextAction }
  });

  await prisma.systemLog.create({
    data: {
      level: "info",
      service: "voice",
      traceId: session.call.debugTraceId ?? session.id,
      customerId: session.customer.id,
      callId: session.call.id,
      retellCallId: session.call.retellCallId ?? undefined,
      action: "OUTBOUND_RETRY_SCHEDULED",
      message: `Intento ${plan.attemptNumber}/${plan.maxAttempts} termino en ${retryableResult}; siguiente intento ${nextAttemptNumber}/${plan.maxAttempts} programado.`,
      context: { nextRetryAt: nextRetryAt.toISOString(), outboxEventId: event.id, retryableResult }
    }
  });

  return { scheduled: true, event, nextRetryAt, retryableResult };
}

export async function finishVoiceSession(sessionId: string, status = "COMPLETED") {
  const session = await prisma.voiceSession.update({
    where: { id: sessionId },
    data: { status, endedAt: new Date() },
    include: { call: true, turns: { orderBy: { createdAt: "asc" } } }
  });
  if (session.callId) {
    await prisma.call.update({
      where: { id: session.callId },
      data: {
        status,
        endedAt: new Date(),
        durationSeconds: Math.max(1, Math.round((Date.now() - session.startedAt.getTime()) / 1000)),
        summary: session.summary ?? session.turns.at(-1)?.outputText ?? session.call?.summary
      }
    });
  }
  // Auditoria de call center: cierra el CallAttempt correlacionado por sessionId
  // (no-op si la sesion no es de una campana/puente).
  callcenterAudit.markEndedBySession(sessionId, {
    endedAt: new Date(),
    durationSeconds: Math.max(1, Math.round((Date.now() - session.startedAt.getTime()) / 1000)),
    hangupCause: status
  }).catch(() => undefined);
  await scheduleRetryForFinishedSession(sessionId).catch(() => undefined);
  // Fase 3 cierre IA↔CRM: desenlace de negocio + resumen IA de vuelta al CRM.
  // Fire-and-forget: el resumen puede tardar (LLM) y no debe bloquear el cierre.
  import("./call-closure.service.js")
    .then(({ closeCallBusinessOutcome }) => closeCallBusinessOutcome(session))
    .catch(() => undefined);
  // Voice API: si la sesion nacio de /v1/calls, cerrar la ApiCall y disparar
  // call_ended (+transcript) y call_analyzed (resumen). No-op para cobranzas.
  if ((session.metadata as any)?.apiCallId) {
    import("../voiceapi/voice-api.service.js")
      .then(({ closeApiCall }) => closeApiCall(session))
      .catch(() => undefined);
  }
  return session;
}

export async function runFailedOutboundFollowUp(input: {
  sessionId: string;
  reason: string;
  originalPhoneNumber?: string;
  dialNumber?: string;
}) {
  const session = await prisma.voiceSession.findUnique({
    where: { id: input.sessionId },
    include: { customer: true, call: true }
  });
  if (!session?.customer) throw new Error("Voice session/customer not found for failed-call follow up");

  const traceId = session.call?.debugTraceId ?? `voice-failed-${session.id}`;
  const phoneTo = session.customer.phoneWhatsapp ?? session.customer.phonePrimary;
  const voiceMessage = `Hola ${session.customer.fullName.split(" ")[0]}, soy DIANA de Global Go. Intentamos comunicarnos contigo por tus cuotas pendientes. Puedes responder este mensaje o escribirnos por WhatsApp para coordinar tu pago.`;
  const now = new Date();

  // Fase 2B-3: los envios externos del follow-up pasan por runExternalEffect. Con
  // enforcement OFF (default) es passthrough (misma conducta actual). Con
  // enforcement ON: Redis vivo -> lock + envio; Redis caido -> intencion durable
  // (el drainer la entrega). Se preserva el contrato de retorno (fila del adapter)
  // via captura; si se difiere/omite, se refleja el estado.
  // Capturas locales: dentro de las closures TS no re-narrowa session.customer.
  const followUpCustomerId = session.customer.id;
  const followUpPhonePrimary = session.customer.phonePrimary;
  const waTemplatePayload = {
    voiceMessage,
    reason: input.reason,
    originalPhoneNumber: input.originalPhoneNumber,
    dialNumber: input.dialNumber,
    source: "asterisk-failed-call"
  };
  const sendWhatsappFollowUp = async () => {
    let row: any = null;
    const outcome = await runExternalEffect({
      policy: "FAIL_CLOSED",
      lockKey: `send:wa:fu:${session.id}`,
      ttlMs: env.LOCK_TTL_FOLLOWUP_MS,
      dedupeKey: `fu-wa:${session.id}`,
      deferEventType: DEFERRED_EVENT_WHATSAPP,
      deferPayload: { customerId: followUpCustomerId, callId: session.callId ?? undefined, phoneTo, templateName: "LLAMADA_CORTADA", templatePayload: waTemplatePayload },
      dispatch: async () => {
        row = await whatsappAdapter.send({ customerId: followUpCustomerId, callId: session.callId ?? undefined, phoneTo, templateName: "LLAMADA_CORTADA", payload: waTemplatePayload });
        return { externalMessageId: (row as any)?.providerMessageId ?? (row as any)?.id ?? null };
      }
    });
    return outcome.suppressed ? { status: outcome.status, deferred: true } : row;
  };
  const sendSmsFollowUp = async () => {
    let row: any = null;
    const outcome = await runExternalEffect({
      policy: "FAIL_CLOSED",
      lockKey: `send:sms:fu:${session.id}`,
      ttlMs: env.LOCK_TTL_FOLLOWUP_MS,
      dedupeKey: `fu-sms:${session.id}`,
      deferEventType: DEFERRED_EVENT_SMS,
      deferPayload: { to: followUpPhonePrimary, text: voiceMessage },
      dispatch: async () => {
        row = await smsAdapter.send({ customerId: followUpCustomerId, callId: session.callId ?? undefined, phoneTo: followUpPhonePrimary, templateName: "LLAMADA_CORTADA", payload: { text: voiceMessage, reason: input.reason, source: "asterisk-failed-call" }, traceId });
        return { externalMessageId: (row as any)?.providerMessageId ?? null };
      }
    });
    return outcome.suppressed ? { status: outcome.status, deferred: true } : row;
  };

  const [call, customer, whatsapp, sms, outbox] = await Promise.all([
    session.callId
      ? prisma.call.update({
          where: { id: session.callId },
          data: {
            status: "TECHNICAL_ERROR",
            endedAt: now,
            durationSeconds: Math.max(1, Math.round((Date.now() - session.startedAt.getTime()) / 1000)),
            callResult: "TECHNICAL_ERROR",
            hangupType: "NO_CONNECTION",
            nextAction: "REINTENTAR_LLAMADA",
            summary: `Llamada no completada. Seguimiento SMS/WhatsApp generado. Motivo: ${input.reason}`,
            retellRawPayload: {
              ...(session.call?.retellRawPayload && typeof session.call.retellRawPayload === "object" ? session.call.retellRawPayload : {}),
              followUp: "SMS_WHATSAPP_AFTER_FAILED_CALL",
              originalPhoneNumber: input.originalPhoneNumber,
              dialNumber: input.dialNumber,
              reason: input.reason,
              voiceMessage
            }
          }
        })
      : Promise.resolve(null),
    prisma.customer.update({
      where: { id: session.customer.id },
      data: { lastCallAt: now, contactStatus: "NO_CONTESTA", nextAction: "REINTENTAR_LLAMADA" }
    }),
    sendWhatsappFollowUp(),
    sendSmsFollowUp(),
    prisma.outboxEvent.create({
      data: {
        eventType: "FAILED_CALL_FOLLOW_UP",
        payload: {
          debug_trace_id: traceId,
          sessionId: session.id,
          callId: session.callId,
          customerId: session.customer.id,
          phoneTo,
          originalPhoneNumber: input.originalPhoneNumber,
          dialNumber: input.dialNumber,
          reason: input.reason,
          voiceMessage
        },
        status: "PROCESSED",
        processedAt: now
      }
    })
  ]);

  await prisma.voiceSession.update({
    where: { id: session.id },
    data: { status: "FAILED", endedAt: now, summary: `Seguimiento generado: ${voiceMessage}` }
  });
  await scheduleRetryForFinishedSession(session.id).catch(() => undefined);

  const chatwoot = await chatwootAdapter.createConversation({
    customerName: session.customer.fullName,
    phoneNumber: phoneTo,
    sourceId: `failed-call-${session.id}`,
    content: voiceMessage
  }).catch((error: any) => ({
    mode: "chatwoot",
    status: "failed",
    error: error.message ?? "Chatwoot follow-up failed",
    content: voiceMessage
  }));

  await prisma.systemLog.create({
    data: {
      level: "warn",
      service: "voice",
      traceId,
      customerId: session.customer.id,
      callId: session.callId ?? undefined,
      retellCallId: session.call?.retellCallId ?? undefined,
      action: "FAILED_CALL_FOLLOW_UP_RECORDED",
      message: "Llamada no completada; se genero seguimiento. SMS/WhatsApp se registran como mock si no hay proveedor real configurado.",
      context: {
        reason: input.reason,
        originalPhoneNumber: input.originalPhoneNumber,
        dialNumber: input.dialNumber,
        voiceMessage,
        whatsappId: (whatsapp as any)?.id ?? null,
        smsProviderMessageId: (sms as any)?.providerMessageId ?? null,
        chatwoot,
        outboxId: outbox.id
      }
    }
  });

  return { call, customer, whatsapp, sms, chatwoot, outbox, voiceMessage };
}

let retryWorkerStarted = false;

export function startOutboundRetryWorker() {
  if (retryWorkerStarted || !env.OUTBOUND_RETRY_ENABLED) return;
  retryWorkerStarted = true;

  const tick = async () => {
    const dueEvents = await prisma.outboxEvent.findMany({
      where: {
        eventType: "OUTBOUND_CALL_RETRY",
        status: "PENDING",
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: new Date() } }]
      },
      orderBy: { createdAt: "asc" },
      take: 5
    });

    for (const event of dueEvents) {
      try {
        const payload = objectMeta(event.payload);
        await prisma.outboxEvent.update({
          where: { id: event.id },
          data: { status: "PROCESSING", retries: { increment: 1 } }
        });

        await originateCustomerAsteriskCall({
          customerId: String(payload.customerId),
          phoneNumber: typeof payload.phoneNumber === "string" ? payload.phoneNumber : undefined,
          retryAttempt: Number(payload.attemptNumber) || 1,
          maxAttempts: Number(payload.maxAttempts) || env.OUTBOUND_MIN_ATTEMPTS,
          rootSessionId: typeof payload.rootSessionId === "string" ? payload.rootSessionId : undefined,
          requestedBy: "retry-worker",
          speechMode: payload.speechMode === "NAME_ONLY_DEMO" ? "NAME_ONLY_DEMO" : "DOCUMENT_STRICT"
        });

        await prisma.outboxEvent.update({
          where: { id: event.id },
          data: { status: "PROCESSED", processedAt: new Date() }
        });
      } catch (error: any) {
        const retryCount = event.retries + 1;
        await prisma.outboxEvent.update({
          where: { id: event.id },
          data: {
            status: retryCount >= 3 ? "FAILED" : "PENDING",
            nextRetryAt: retryCount >= 3 ? null : new Date(Date.now() + 60_000),
            payload: {
              ...objectMeta(event.payload),
              workerError: error.message ?? "Retry worker failed"
            } as Prisma.InputJsonValue
          }
        }).catch(() => undefined);
      }
    }
  };

  setInterval(() => tick().catch(() => undefined), 15_000).unref();
  tick().catch(() => undefined);
}
