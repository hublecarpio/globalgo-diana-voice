// Fase 4 — timeline consolidado del cliente: fusiona todas las fuentes en UN
// stream cronologico (lo que pidio el cliente: llamada 1, resultado, llamada 2,
// WhatsApp, compromiso, incumplimiento, cambio de estado, nota del operador...).
// El merge es puro (testeable); el endpoint solo recolecta y llama aqui.

export interface TimelineEvent {
  type:
    | "call"
    | "call_attempt"
    | "promise"
    | "promise_fulfilled"
    | "promise_broken"
    | "whatsapp"
    | "whatsapp_in"
    | "escalation"
    | "note"
    | "status_change";
  at: Date;
  title: string;
  detail: string | null;
  actor: string | null; // "DIANA" | nombre de usuario | null
  refId: string;
}

const CALL_RESULT_LABELS: Record<string, string> = {
  PROMISE_OBTAINED: "Compromiso de pago obtenido",
  PAYMENT_CLAIMED: "Cliente reporta pago",
  DO_NOT_CALL: "Pidió no ser llamado",
  ESCALATED_HUMAN: "Derivada a humano",
  CONTACTED_NO_COMMITMENT: "Contactado, sin compromiso",
  CONTACTED_NOT_VALIDATED: "Contactado, identidad no validada",
  NO_ANSWER: "No contestó",
  TECHNICAL_ERROR: "Error técnico"
};

const DIAL_RESULT_LABELS: Record<string, string> = {
  NO_ANSWER: "No contestó",
  FAILED: "Falló",
  CANCELLED: "Cancelada",
  BUSY: "Ocupado",
  QUEUED: "En cola",
  RINGING: "Timbrando"
};

const STATUS_FIELD_LABELS: Record<string, string> = {
  collectionStatus: "Estado de cobranza",
  contactStatus: "Estado de contacto",
  delinquencyStage: "Tramo de mora",
  doNotCall: "No llamar"
};

function money(value: unknown): string {
  const n = Number(value ?? 0);
  return `S/ ${n.toLocaleString("es-PE", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function dateLabel(value: unknown): string {
  try {
    return new Date(value as string).toLocaleDateString("es-PE", { day: "2-digit", month: "2-digit", year: "numeric" });
  } catch {
    return String(value ?? "");
  }
}

export function mergeTimelineEvents(sources: {
  calls: any[];
  attempts: any[];
  promises: any[];
  whatsapp: any[];
  escalations: any[];
  notes: any[];
  statusHistory: any[];
  /** id de usuario -> nombre (para autor de notas/cambios). */
  userNames?: Map<string, string>;
}): TimelineEvent[] {
  const names = sources.userNames ?? new Map<string, string>();
  const who = (id?: string | null) => (id ? names.get(id) ?? "usuario" : null);
  const events: TimelineEvent[] = [];

  for (const c of sources.calls) {
    events.push({
      type: "call",
      at: new Date(c.createdAt),
      title: `Llamada${c.callResult ? ` · ${CALL_RESULT_LABELS[c.callResult] ?? c.callResult}` : ""}`,
      detail: c.summary ?? c.nonPaymentReason ?? null,
      actor: "DIANA",
      refId: c.id
    });
  }

  // Intentos de campana SIN llamada de negocio asociada (no contestadas,
  // canceladas, fallidas): antes eran invisibles en el timeline.
  for (const a of sources.attempts) {
    if (a.answered || a.callId) continue; // la llamada contestada ya sale como "call"
    events.push({
      type: "call_attempt",
      at: new Date(a.createdAt),
      title: `Intento de llamada · ${DIAL_RESULT_LABELS[a.dialResult] ?? a.dialResult}`,
      detail: a.reason ?? null,
      actor: "DIANA",
      refId: a.id
    });
  }

  for (const p of sources.promises) {
    events.push({
      type: "promise",
      at: new Date(p.createdAt),
      title: `Compromiso de pago · ${money(p.amount)} para el ${dateLabel(p.promisedDate)}`,
      detail: p.notes ?? null,
      actor: "DIANA",
      refId: p.id
    });
    if (p.fulfilledAt) {
      events.push({ type: "promise_fulfilled", at: new Date(p.fulfilledAt), title: `Pago cumplido · ${money(p.amount)}`, detail: null, actor: null, refId: p.id });
    }
    if (p.brokenAt) {
      events.push({ type: "promise_broken", at: new Date(p.brokenAt), title: `Compromiso incumplido · ${money(p.amount)}`, detail: null, actor: null, refId: p.id });
    }
  }

  for (const w of sources.whatsapp) {
    if (w.direction === "INBOUND") {
      // Fase 7: respuesta del cliente por WhatsApp, con su texto.
      events.push({
        type: "whatsapp_in",
        at: new Date(w.createdAt),
        title: "WhatsApp recibido del cliente",
        detail: w.body ?? null,
        actor: null,
        refId: w.id
      });
      continue;
    }
    events.push({
      type: "whatsapp",
      at: new Date(w.createdAt),
      title: `WhatsApp enviado · ${w.templateName}`,
      detail: w.status === "MOCK_RECORDED" ? "(simulado)" : null,
      actor: "DIANA",
      refId: w.id
    });
  }

  for (const e of sources.escalations) {
    events.push({
      type: "escalation",
      at: new Date(e.createdAt),
      title: `Derivación a humano${e.status ? ` · ${e.status}` : ""}`,
      detail: e.reason ?? e.notes ?? null,
      actor: "DIANA",
      refId: e.id
    });
  }

  for (const n of sources.notes) {
    events.push({ type: "note", at: new Date(n.createdAt), title: "Nota de gestión", detail: n.body, actor: who(n.authorId), refId: n.id });
  }

  for (const s of sources.statusHistory) {
    events.push({
      type: "status_change",
      at: new Date(s.createdAt),
      title: `${STATUS_FIELD_LABELS[s.field] ?? s.field}: ${s.oldValue ?? "—"} → ${s.newValue}`,
      detail: null,
      actor: s.changedBy ? who(s.changedBy) : "DIANA",
      refId: s.id
    });
  }

  return events.sort((a, b) => b.at.getTime() - a.at.getTime());
}
