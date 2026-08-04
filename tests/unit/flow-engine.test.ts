import { describe, expect, it } from "vitest";
import { FlowEngine, describeFlow, parsePromiseDate } from "../../src/modules/voice/flow-engine.js";
import type { FlowAction, FlowCustomerContext, FlowIntent, IntentName } from "../../src/modules/voice/flow.types.js";

const NOW = new Date("2026-07-21T10:00:00-05:00");

function ctx(stage: 1 | 2 | 3 | 4, overrides: Partial<FlowCustomerContext> = {}): FlowCustomerContext {
  return {
    customerId: "c-1",
    firstName: "Juan",
    stage,
    birthDate: "1982-03-15",
    weeklyInstallmentAmount: 280,
    totalOverdueAmount: 280 * stage,
    currentOverdueInstallments: stage,
    brokenPromisesCount: 0,
    trustVoteUsed: false,
    ...overrides
  };
}

function engine(stage: 1 | 2 | 3 | 4, overrides: Partial<FlowCustomerContext> = {}): FlowEngine {
  const e = new FlowEngine(ctx(stage, overrides), () => new Date(NOW));
  e.onCallStart();
  return e;
}

const i = (name: IntentName, slots?: Record<string, unknown>): FlowIntent => ({ name, slots });

function playKeys(actions: FlowAction[]): string[] {
  return actions.filter((a): a is Extract<FlowAction, { type: "play" }> => a.type === "play").map((a) => a.key);
}
function toolNames(actions: FlowAction[]): string[] {
  return actions.filter((a): a is Extract<FlowAction, { type: "tool" }> => a.type === "tool").map((a) => a.name);
}
function hasHangup(actions: FlowAction[]): boolean {
  return actions.some((a) => a.type === "hangup");
}
/** Valida al titular: FECHA_NACIMIENTO + reinyección de ACEPTA, dejando el motor en SITUACION. */
function validar(e: FlowEngine): void {
  e.onIntent(i("TITULAR_SI"));
  e.onIntent(i("FECHA_NACIMIENTO", { fecha: "15 de marzo del 82" }));
  e.onIntent(i("ACEPTA"));
}

describe("FlowEngine — inicio y gancho", () => {
  it("1. onCallStart reproduce el opener del tramo y queda en GANCHO", () => {
    const e = new FlowEngine(ctx(1), () => new Date(NOW));
    const r = e.onCallStart();
    expect(r).toEqual({ actions: [{ type: "play", key: "t1.opener" }], state: "GANCHO" });
  });

  it("2. TITULAR_SI pasa a identidad/VALIDACION", () => {
    const e = engine(2);
    const r = e.onIntent(i("TITULAR_SI"));
    expect(playKeys(r.actions)).toEqual(["t2.identidad"]);
    expect(r.state).toBe("VALIDACION");
  });

  it("3. ALO_REPITE: un único replay del opener; el segundo va a identidad (opener suena una sola vez)", () => {
    const e = engine(1);
    const r1 = e.onIntent(i("ALO_REPITE"));
    expect(playKeys(r1.actions)).toEqual(["g.te_escucho", "t1.opener"]);
    expect(r1.state).toBe("GANCHO");
    const r2 = e.onIntent(i("ALO_REPITE"));
    expect(playKeys(r2.actions)).toEqual(["g.te_escucho", "t1.identidad"]);
    expect(r2.state).toBe("VALIDACION");
  });

  it("4. QUIEN_ERES: se presenta sin repetir opener y pide identidad", () => {
    const e = engine(1);
    const r = e.onIntent(i("QUIEN_ERES"));
    expect(r.actions[0]).toEqual({ type: "speakText", text: "Soy Diana, del equipo de Global Go." });
    expect(playKeys(r.actions)).toEqual(["t1.identidad"]);
    expect(r.state).toBe("VALIDACION");
  });

  it("5. Tercero: primer TITULAR_NO avisa y queda en GANCHO; el segundo cuelga cordial", () => {
    const e = engine(1);
    const r1 = e.onIntent(i("TITULAR_NO"));
    expect(playKeys(r1.actions)).toEqual(["g.tercero"]);
    expect(r1.state).toBe("GANCHO");
    const r2 = e.onIntent(i("TITULAR_NO"));
    expect(playKeys(r2.actions)).toEqual(["g.tercero"]);
    expect(hasHangup(r2.actions)).toBe(true);
    expect(r2.state).toBe("FIN");
  });

  it("6. INAUDIBLE en GANCHO: máximo 2 g.no_entiendo, luego corte con reintento", () => {
    const e = engine(1);
    expect(playKeys(e.onIntent(i("INAUDIBLE")).actions)).toEqual(["g.no_entiendo"]);
    expect(playKeys(e.onIntent(i("INAUDIBLE")).actions)).toEqual(["g.no_entiendo"]);
    const r3 = e.onIntent(i("INAUDIBLE"));
    expect(playKeys(r3.actions)).toEqual(["g.corte_llamada"]);
    expect(hasHangup(r3.actions)).toBe(true);
    expect(r3.state).toBe("FIN");
  });
});

describe("FlowEngine — validación de identidad", () => {
  it("7. FECHA_NACIMIENTO emite validate_identity y espera la reinyección", () => {
    const e = engine(1);
    e.onIntent(i("TITULAR_SI"));
    const r = e.onIntent(i("FECHA_NACIMIENTO", { fecha: "15 de marzo del 82" }));
    expect(r.actions).toEqual([{ type: "tool", name: "validate_identity", args: { birth_date: "15 de marzo del 82" } }]);
    expect(r.state).toBe("VALIDACION");
    const ok = e.onIntent(i("ACEPTA"));
    expect(playKeys(ok.actions)).toEqual(["t1.situacion"]);
    expect(ok.state).toBe("SITUACION");
  });

  it("8. Datos cruzados: RECHAZA (identidad no valida) cierra sin revelar y cuelga", () => {
    const e = engine(2);
    e.onIntent(i("TITULAR_SI"));
    e.onIntent(i("FECHA_NACIMIENTO", { fecha: "1 de enero del 90" }));
    const r = e.onIntent(i("RECHAZA"));
    expect(playKeys(r.actions)).toEqual(["g.datos_cruzados"]);
    expect(hasHangup(r.actions)).toBe(true);
    expect(r.state).toBe("FIN");
  });

  it("9. PREGUNTA_LIBRE sobre deuda pre-validación se bloquea y re-pregunta identidad", () => {
    const e = engine(2);
    e.onIntent(i("TITULAR_SI"));
    const r = e.onIntent(i("PREGUNTA_LIBRE", { texto: "¿cuánto debo exactamente?", respuestaSugerida: "Debes 3 cuotas" }));
    expect(r.actions[0].type).toBe("speakText");
    expect((r.actions[0] as { text: string }).text).not.toContain("cuotas");
    expect(playKeys(r.actions)).toEqual(["t2.identidad"]);
    expect(r.state).toBe("VALIDACION");
  });

  it("10. INAUDIBLE en VALIDACION: no_entiendo, repite identidad y a la tercera datos cruzados", () => {
    const e = engine(1);
    e.onIntent(i("TITULAR_SI"));
    expect(playKeys(e.onIntent(i("INAUDIBLE")).actions)).toEqual(["g.no_entiendo"]);
    expect(playKeys(e.onIntent(i("INAUDIBLE")).actions)).toEqual(["t1.identidad"]);
    const r3 = e.onIntent(i("INAUDIBLE"));
    expect(playKeys(r3.actions)).toEqual(["g.datos_cruzados"]);
    expect(hasHangup(r3.actions)).toBe(true);
    expect(r3.state).toBe("FIN");
  });
});

describe("FlowEngine — camino feliz por tramo", () => {
  it("11. S1 completo: situación → no puede → sabes pagar → pago en vivo → pago confirmado", () => {
    const e = engine(1);
    validar(e);
    const r1 = e.onIntent(i("NO_PUEDE", { motivo: "Se me olvidó", perfil: "COOPERATIVO" }));
    expect(toolNames(r1.actions)).toEqual(["register_non_payment_reason"]);
    expect(playKeys(r1.actions)).toEqual(["t1.pregunta_pago"]);
    expect(r1.state).toBe("SABES_PAGAR");
    const r2 = e.onIntent(i("SABE_PAGAR_NO"));
    expect(playKeys(r2.actions)).toEqual(["t1.pago_vivo"]);
    expect(r2.state).toBe("PAGO_VIVO");
    const r3 = e.onIntent(i("PAGO_CONFIRMADO"));
    expect(toolNames(r3.actions)).toEqual(["register_payment_claim", "finalizar_llamada"]);
    expect(playKeys(r3.actions)).toEqual(["t1.cierre"]);
    expect(r3.state).toBe("FIN");
  });

  it("12. S2 con voto de confianza: promesa activa t2.voto y el ACEPTA registra y finaliza", () => {
    const e = engine(2, { brokenPromisesCount: 2 });
    validar(e);
    const r1 = e.onIntent(i("PROMESA", { fecha: "mañana", monto: 280 }));
    expect(playKeys(r1.actions)).toEqual(["t2.voto"]);
    expect(r1.state).toBe("SITUACION");
    const r2 = e.onIntent(i("ACEPTA"));
    const promise = r2.actions.find((a) => a.type === "tool" && a.name === "register_promise") as
      | Extract<FlowAction, { type: "tool" }>
      | undefined;
    expect(promise?.args.trust_vote).toBe(true);
    expect(promise?.args.amount).toBe(280);
    expect(promise?.args.promised_date).toBe("2026-07-22");
    expect(playKeys(r2.actions)).toEqual(["t2.cierre"]);
    expect(toolNames(r2.actions)).toContain("finalizar_llamada");
    expect(r2.state).toBe("FIN");
  });

  it("13. S2 pago confirmado incluye recordatorio de comprobante (t2.comprobante)", () => {
    const e = engine(2);
    validar(e);
    e.onIntent(i("PAGA_AHORA"));
    const r = e.onIntent(i("PAGO_CONFIRMADO"));
    expect(playKeys(r.actions)).toEqual(["t2.comprobante", "t2.cierre"]);
    expect(toolNames(r.actions)).toEqual(["register_payment_claim", "finalizar_llamada"]);
    expect(r.state).toBe("FIN");
  });

  it("14. S3: no puede → oferta de refinanciamiento (PAGO_VIVO en rol agenda)", () => {
    const e = engine(3);
    validar(e);
    const r = e.onIntent(i("NO_PUEDE", { motivo: "Bajaron mis ventas", perfil: "NEGOCIADOR" }));
    expect(toolNames(r.actions)).toEqual(["register_non_payment_reason"]);
    expect(playKeys(r.actions)).toEqual(["t3.refinanciamiento"]);
    expect(r.state).toBe("PAGO_VIVO");
  });

  it("15. S4: directo a agendar con el jefe (CIERRE) y despedida sin t4.cierre hablado", () => {
    const e = engine(4);
    validar(e);
    const r = e.onIntent(i("NO_PUEDE", { motivo: "No tengo ingresos" }));
    expect(playKeys(r.actions)).toEqual(["t4.agenda_jefe"]);
    expect(r.state).toBe("CIERRE");
    const fin = e.onIntent(i("ACEPTA"));
    expect(playKeys(fin.actions)).toEqual(["g.despedida_validada"]);
    expect(toolNames(fin.actions)).toContain("finalizar_llamada");
    expect(fin.state).toBe("FIN");
  });

  it("16. S1: RECHAZA en SABES_PAGAR añade educación sobre la mora antes del pago en vivo", () => {
    const e = engine(1);
    validar(e);
    e.onIntent(i("NO_PUEDE", { motivo: "x" }));
    const r = e.onIntent(i("RECHAZA"));
    expect(playKeys(r.actions)).toEqual(["t1.educacion", "t1.pago_vivo"]);
    expect(r.state).toBe("PAGO_VIVO");
  });
});

describe("FlowEngine — política de promesas (§10)", () => {
  it("17. Promesa a más de 48 horas se rechaza y se queda esperando otra fecha", () => {
    const e = engine(1);
    validar(e);
    const r1 = e.onIntent(i("PROMESA", { fecha: "2026-07-30", monto: 280 }));
    expect(r1.actions).toHaveLength(1);
    expect(r1.actions[0].type).toBe("speakText");
    expect(r1.state).toBe("SITUACION");
    const r2 = e.onIntent(i("PROMESA", { fecha: "pasado mañana", monto: 280 }));
    const promise = r2.actions.find((a) => a.type === "tool" && a.name === "register_promise") as
      | Extract<FlowAction, { type: "tool" }>
      | undefined;
    expect(promise?.args.promised_date).toBe("2026-07-23");
    expect(playKeys(r2.actions)).toEqual(["t1.cierre"]);
    expect(r2.state).toBe("FIN");
  });

  it("18. Voto gastado: no acepta nueva promesa, recuerda incumplimiento y deriva a humano", () => {
    const e = engine(2, { brokenPromisesCount: 3, trustVoteUsed: true });
    validar(e);
    const r = e.onIntent(i("PROMESA", { fecha: "mañana", monto: 280 }));
    expect(r.actions[0].type).toBe("speakText");
    expect(toolNames(r.actions)).toEqual(["escalate_human"]);
    expect(hasHangup(r.actions)).toBe(true);
    expect(r.state).toBe("FIN");
  });

  it("19. Voto ofrecido fuera de S2 usa speakText equivalente (no existe t{S}.voto)", () => {
    const e = engine(1, { brokenPromisesCount: 2 });
    validar(e);
    const r = e.onIntent(i("PROMESA", { fecha: "mañana" }));
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0].type).toBe("speakText");
    expect(r.state).toBe("SITUACION");
  });

  it("20. RECHAZA tras ofrecer el voto registra EVASIVO y escala", () => {
    const e = engine(2, { brokenPromisesCount: 2 });
    validar(e);
    e.onIntent(i("PROMESA", { fecha: "mañana", monto: 280 }));
    const r = e.onIntent(i("RECHAZA"));
    expect(toolNames(r.actions)).toEqual(["register_non_payment_reason", "escalate_human"]);
    expect(hasHangup(r.actions)).toBe(true);
    expect(r.state).toBe("FIN");
  });

  it("21. Promesa normal registra fecha/monto y finaliza con cierre del tramo", () => {
    const e = engine(2);
    validar(e);
    const r = e.onIntent(i("PROMESA", { fecha: "2026-07-22", monto: 560 }));
    const promise = r.actions.find((a) => a.type === "tool" && a.name === "register_promise") as
      | Extract<FlowAction, { type: "tool" }>
      | undefined;
    expect(promise?.args).toMatchObject({ promised_date: "2026-07-22", amount: 560 });
    expect(promise?.args.trust_vote).toBeUndefined();
    expect(playKeys(r.actions)).toEqual(["t2.cierre"]);
    expect(r.state).toBe("FIN");
  });
});

describe("FlowEngine — interrupciones globales", () => {
  it("22. ROBOT: honestidad funcional y agendamiento humano al aceptar", () => {
    const e = engine(1);
    validar(e);
    const r1 = e.onIntent(i("ROBOT"));
    expect(playKeys(r1.actions)).toEqual(["g.robot"]);
    expect(r1.state).toBe("SITUACION");
    const r2 = e.onIntent(i("ACEPTA", { horario: "2026-07-22T10:00:00-05:00" }));
    expect(toolNames(r2.actions)).toEqual(["schedule_callback"]);
    expect(hasHangup(r2.actions)).toBe(true);
    expect(r2.state).toBe("FIN");
  });

  it("23. NO_LLAMAR post-validación: g.no_llamar + do-not-call y cuelga de inmediato", () => {
    const e = engine(2);
    validar(e);
    const r = e.onIntent(i("NO_LLAMAR"));
    expect(playKeys(r.actions)).toEqual(["g.no_llamar"]);
    expect(toolNames(r.actions)).toEqual(["mark_do_not_call"]);
    expect(hasHangup(r.actions)).toBe(true);
    expect(r.state).toBe("FIN");
  });

  it("23b. NO_LLAMAR pre-validación: acuse breve SIN detalles de deuda + do-not-call + hangup", () => {
    const e = engine(2); // GANCHO: interlocutor no validado
    const r = e.onIntent(i("NO_LLAMAR"));
    expect(playKeys(r.actions)).toEqual([]); // nunca g.no_llamar (menciona deuda/mora/gestor)
    expect(r.actions[0].type).toBe("speakText");
    const text = (r.actions[0] as { text: string }).text;
    expect(text).toContain("no volveremos a llamar");
    expect(text).not.toMatch(/deud|mora|gestor|cobranza/i);
    expect(toolNames(r.actions)).toEqual(["mark_do_not_call"]);
    expect(hasHangup(r.actions)).toBe(true);
    expect(r.state).toBe("FIN");
  });

  it("23c. FRECUENCIA_OTRA pre-validación: respuesta neutra sin deuda + re-pregunta identidad", () => {
    const e = engine(2);
    const r = e.onIntent(i("FRECUENCIA_OTRA"));
    expect(playKeys(r.actions)).toEqual(["t2.identidad"]); // nunca g.frecuencia (habla del contrato y la mora)
    expect(r.actions[0].type).toBe("speakText");
    expect((r.actions[0] as { text: string }).text).not.toMatch(/deud|mora|cuota|contrato|vencid/i);
    expect(r.state).toBe("VALIDACION");
  });

  it("23d. ENFERMO_SIN_TRABAJO pre-validación: empatía neutra + escalate ALTA + hangup, sin g.enfermo", () => {
    const e = engine(2);
    e.onIntent(i("TITULAR_SI")); // VALIDACION, aún sin validar
    const r = e.onIntent(i("ENFERMO_SIN_TRABAJO"));
    expect(playKeys(r.actions)).toEqual([]); // nunca g.enfermo (implica plan de deuda)
    expect(r.actions[0].type).toBe("speakText");
    expect((r.actions[0] as { text: string }).text).not.toMatch(/deud|plan|supervisor|pag/i);
    const esc = r.actions.find((a) => a.type === "tool") as Extract<FlowAction, { type: "tool" }>;
    expect(esc.name).toBe("escalate_human");
    expect(esc.args.priority).toBe("ALTA");
    expect(hasHangup(r.actions)).toBe(true);
    expect(r.state).toBe("FIN");
  });

  it("24. BUZON: mensaje sin revelar deuda y finalizar", () => {
    const e = engine(3);
    const r = e.onIntent(i("BUZON"));
    expect(playKeys(r.actions)).toEqual(["g.buzon"]);
    expect(toolNames(r.actions)).toEqual(["finalizar_llamada"]);
    expect(r.state).toBe("FIN");
  });

  it("25. HOSTIL (post-validación): de-escala, registra perfil y SIGUE (NO cuelga)", () => {
    const e = engine(2);
    validar(e);
    const r = e.onIntent(i("HOSTIL"));
    expect(r.actions[0].type).toBe("speakText"); // de-escalación hablada
    const reg = r.actions.find((a) => a.type === "tool") as Extract<FlowAction, { type: "tool" }>;
    expect(reg.name).toBe("register_non_payment_reason");
    expect(reg.args.profile).toBe("HOSTIL");
    expect(hasHangup(r.actions)).toBe(false); // cobranza: DIANA NO cuelga
    expect(r.state).not.toBe("FIN");
    expect(r.state).toBe("SABES_PAGAR"); // sigue gestionando el pago
  });

  it("25b. HOSTIL (pre-validación): de-escala SIN revelar deuda, vuelve a identidad, NO cuelga", () => {
    const e = engine(1); // sin validar identidad todavía
    const r = e.onIntent(i("HOSTIL"));
    expect(r.actions[0].type).toBe("speakText");
    // no revela deuda (no register_non_payment_reason ni bloques de mora) y no cuelga
    expect(toolNames(r.actions)).toEqual([]);
    expect(hasHangup(r.actions)).toBe(false);
    expect(r.state).toBe("VALIDACION");
  });

  it("26. FRECUENCIA_OTRA: refuerza pago semanal y sigue en la misma etapa", () => {
    const e = engine(2);
    validar(e);
    const r = e.onIntent(i("FRECUENCIA_OTRA"));
    expect(playKeys(r.actions)).toEqual(["g.frecuencia"]);
    expect(r.state).toBe("SITUACION");
  });

  it("27. OCUPADO_LUEGO: sin horario pregunta; con horario y whatsapp agenda, actualiza y cuelga", () => {
    const e = engine(1);
    const r1 = e.onIntent(i("OCUPADO_LUEGO"));
    expect(playKeys(r1.actions)).toEqual(["g.ocupado"]);
    expect(r1.state).toBe("GANCHO");
    const r2 = e.onIntent(i("OCUPADO_LUEGO", { horario: "2026-07-22T18:00:00-05:00", telefonoWhatsapp: "999888777" }));
    expect(toolNames(r2.actions)).toEqual(["schedule_callback", "update_whatsapp_phone"]);
    expect(hasHangup(r2.actions)).toBe(true);
    expect(r2.state).toBe("FIN");
  });

  it("28. ENFERMO_SIN_TRABAJO: empatía + escalamiento prioritario y cuelga", () => {
    const e = engine(2);
    validar(e);
    const r = e.onIntent(i("ENFERMO_SIN_TRABAJO"));
    expect(playKeys(r.actions)).toEqual(["g.enfermo"]);
    const esc = r.actions.find((a) => a.type === "tool") as Extract<FlowAction, { type: "tool" }>;
    expect(esc.name).toBe("escalate_human");
    expect(esc.args.priority).toBe("ALTA");
    expect(r.state).toBe("FIN");
  });

  it("29. HUMANO: deriva a asesor y cuelga", () => {
    const e = engine(1);
    validar(e);
    const r = e.onIntent(i("HUMANO"));
    expect(toolNames(r.actions)).toEqual(["escalate_human"]);
    expect(hasHangup(r.actions)).toBe(true);
    expect(r.state).toBe("FIN");
  });

  it("30. Silencio: primero ¿sigues ahí?, luego corte y cuelgue limpio", () => {
    const e = engine(1);
    validar(e);
    const r1 = e.onSilence(1);
    expect(playKeys(r1.actions)).toEqual(["g.sigues_ahi"]);
    expect(r1.state).toBe("SITUACION");
    const r2 = e.onSilence(2);
    expect(playKeys(r2.actions)).toEqual(["g.corte_llamada"]);
    expect(hasHangup(r2.actions)).toBe(true);
    expect(r2.state).toBe("FIN");
  });
});

describe("FlowEngine — objeciones y ramas restantes", () => {
  it("31. YA_PAGO: pide comprobante sin confirmar el pago y registra el claim", () => {
    const e = engine(2);
    validar(e);
    const r = e.onIntent(i("YA_PAGO"));
    expect(playKeys(r.actions)).toEqual(["g.ya_pago"]);
    expect(toolNames(r.actions)).toEqual(["register_payment_claim"]);
    expect(r.state).toBe("CIERRE");
    const fin = e.onIntent(i("ACEPTA"));
    expect(playKeys(fin.actions)).toEqual(["t2.cierre"]);
    expect(fin.state).toBe("FIN");
  });

  it("32. PAGO_VIVO S2: primer RECHAZA avisa gestor; el segundo registra EVASIVO y escala", () => {
    const e = engine(2);
    validar(e);
    e.onIntent(i("PAGA_AHORA"));
    const r1 = e.onIntent(i("RECHAZA"));
    expect(playKeys(r1.actions)).toEqual(["t2.gestor"]);
    expect(r1.state).toBe("PAGO_VIVO");
    const r2 = e.onIntent(i("RECHAZA"));
    expect(toolNames(r2.actions)).toEqual(["register_non_payment_reason", "escalate_human"]);
    expect(hasHangup(r2.actions)).toBe(true);
    expect(r2.state).toBe("FIN");
  });

  it("33. PAGO_VIVO S2 NO_PUEDE: empatía con cooperativos, gestor con evasivos", () => {
    const a = engine(2);
    validar(a);
    a.onIntent(i("PAGA_AHORA"));
    expect(playKeys(a.onIntent(i("NO_PUEDE", { perfil: "COOPERATIVO" })).actions)).toEqual(["t2.empatia"]);
    const b = engine(2);
    validar(b);
    b.onIntent(i("PAGA_AHORA"));
    expect(playKeys(b.onIntent(i("NO_PUEDE", { perfil: "EVASIVO" })).actions)).toEqual(["t2.gestor"]);
  });

  it("34. PREGUNTA_LIBRE post-validación deja pasar la respuesta sugerida por la IA", () => {
    const e = engine(1);
    validar(e);
    const r = e.onIntent(i("PREGUNTA_LIBRE", { texto: "¿dónde queda su oficina?", respuestaSugerida: "Estamos en San Isidro." }));
    expect(r.actions).toEqual([{ type: "speakText", text: "Estamos en San Isidro." }]);
    expect(r.state).toBe("SITUACION");
  });

  it("35. ALO_REPITE fuera de GANCHO repite el último bloque principal, nunca el opener", () => {
    const e = engine(1);
    validar(e);
    const r = e.onIntent(i("ALO_REPITE"));
    expect(playKeys(r.actions)).toEqual(["g.te_escucho", "t1.situacion"]);
    expect(r.state).toBe("SITUACION");
  });

  it("36. CIERRE nunca termina sin acuerdo: RECHAZA re-engancha y a la segunda escala", () => {
    const e = engine(4);
    validar(e);
    e.onIntent(i("NO_PUEDE"));
    const r1 = e.onIntent(i("RECHAZA"));
    expect(r1.actions[0].type).toBe("speakText");
    expect(r1.state).toBe("CIERRE");
    const r2 = e.onIntent(i("RECHAZA"));
    expect(toolNames(r2.actions)).toEqual(["escalate_human"]);
    expect(hasHangup(r2.actions)).toBe(true);
    expect(r2.state).toBe("FIN");
  });

  it("37. PAGO_CONFIRMADO con canal WEB/LINK envía link en vez de claim", () => {
    const e = engine(1);
    validar(e);
    e.onIntent(i("PAGA_AHORA"));
    const r = e.onIntent(i("PAGO_CONFIRMADO", { canal: "WEB" }));
    expect(toolNames(r.actions)).toEqual(["send_payment_link", "finalizar_llamada"]);
    expect(r.state).toBe("FIN");
  });

  it("38. FIN es absorbente: cualquier intent posterior devuelve none", () => {
    const e = engine(1);
    e.onIntent(i("NO_LLAMAR"));
    const r = e.onIntent(i("ACEPTA"));
    expect(r).toEqual({ actions: [{ type: "none" }], state: "FIN" });
    expect(e.onSilence(1).actions).toEqual([{ type: "none" }]);
  });

  it("39. parsePromiseDate entiende relativos, formatos comunes y días de semana", () => {
    const now = new Date(NOW); // martes 2026-07-21
    expect(parsePromiseDate("mañana", now)?.getDate()).toBe(22);
    expect(parsePromiseDate("pasado mañana", now)?.getDate()).toBe(23);
    expect(parsePromiseDate("22/07/2026", now)?.getDate()).toBe(22);
    expect(parsePromiseDate("el viernes", now)?.getDate()).toBe(24); // próxima ocurrencia
    expect(parsePromiseDate("el sábado", now)?.getDate()).toBe(25); // con tilde
    expect(parsePromiseDate("el martes", now)?.getDate()).toBe(28); // hoy es martes -> +7
    expect(parsePromiseDate("el otro mes", now)).toBeNull();
  });

  it("39b. PROMESA con día de semana aplica la política de 48h; fecha no parseable pide fecha concreta", () => {
    // "el viernes" desde el martes = +3 días > 48h: se rechaza.
    const a = engine(1);
    validar(a);
    const r1 = a.onIntent(i("PROMESA", { fecha: "el viernes", monto: 280 }));
    expect(r1.actions).toHaveLength(1);
    expect(r1.actions[0].type).toBe("speakText");
    expect(toolNames(r1.actions)).toEqual([]);
    expect(r1.state).toBe("SITUACION");
    // "el jueves" = +2 días: dentro de 48h, se registra normalizada a ISO.
    const r2 = a.onIntent(i("PROMESA", { fecha: "el jueves" }));
    const promise = r2.actions.find((x) => x.type === "tool" && x.name === "register_promise") as
      | Extract<FlowAction, { type: "tool" }>
      | undefined;
    expect(promise?.args.promised_date).toBe("2026-07-23");
    expect(r2.state).toBe("FIN");

    // Fecha no interpretable: NUNCA llega cruda a register_promise; se pide fecha exacta.
    const b = engine(1);
    validar(b);
    const r3 = b.onIntent(i("PROMESA", { fecha: "el otro mes", monto: 300 }));
    expect(r3.actions).toHaveLength(1);
    expect(r3.actions[0].type).toBe("speakText");
    expect((r3.actions[0] as { text: string }).text).toMatch(/fecha concreta|cuarenta y ocho/);
    expect(toolNames(r3.actions)).toEqual([]);
    expect(r3.state).toBe("SITUACION");
    // El reintento con fecha válida registra (y conserva el monto capturado antes).
    const r4 = b.onIntent(i("PROMESA", { fecha: "mañana" }));
    const promise2 = r4.actions.find((x) => x.type === "tool" && x.name === "register_promise") as
      | Extract<FlowAction, { type: "tool" }>
      | undefined;
    expect(promise2?.args).toMatchObject({ promised_date: "2026-07-22", amount: 300 });
    expect(r4.state).toBe("FIN");
  });

  it("39c. onToolFailure(register_promise): sale de FIN, pide la fecha de nuevo y permite reintentar", () => {
    const e = engine(2);
    validar(e);
    const r = e.onIntent(i("PROMESA", { fecha: "mañana", monto: 280 }));
    expect(toolNames(r.actions)).toContain("register_promise");
    expect(r.state).toBe("FIN");
    // El integrador reporta que register_promise devolvió ok:false.
    const rec = e.onToolFailure("register_promise");
    expect(rec.actions).toHaveLength(1);
    expect(rec.actions[0].type).toBe("speakText");
    expect(rec.state).toBe("CIERRE");
    expect(e.state).toBe("CIERRE");
    // Nueva PROMESA vuelve a intentar el registro (la fecha vieja se descartó).
    const retry = e.onIntent(i("PROMESA", { fecha: "pasado mañana", monto: 280 }));
    const promise = retry.actions.find((x) => x.type === "tool" && x.name === "register_promise") as
      | Extract<FlowAction, { type: "tool" }>
      | undefined;
    expect(promise?.args.promised_date).toBe("2026-07-23");
  });

  it("39d. onToolFailure(schedule_callback): vuelve del FIN y re-arma la espera de horario", () => {
    const e = engine(1);
    const r1 = e.onIntent(i("OCUPADO_LUEGO"));
    expect(r1.state).toBe("GANCHO"); // primera vez pregunta horario (g.ocupado)
    const r2 = e.onIntent(i("OCUPADO_LUEGO", { horario: "mañana en la tarde" }));
    expect(toolNames(r2.actions)).toEqual(["schedule_callback"]);
    expect(r2.state).toBe("FIN");
    const rec = e.onToolFailure("schedule_callback");
    expect(rec.actions[0].type).toBe("speakText");
    expect(rec.state).not.toBe("FIN");
    // El siguiente horario reintenta el agendamiento.
    const retry = e.onIntent(i("OCUPADO_LUEGO", { horario: "el jueves en la mañana" }));
    expect(toolNames(retry.actions)).toContain("schedule_callback");
    expect(retry.state).toBe("FIN");
  });

  it("40. describeFlow expone la tabla de estados para debugging/API", () => {
    const table = describeFlow();
    expect(Object.keys(table)).toContain("GANCHO");
    expect(Object.keys(table)).toContain("PAGO_VIVO");
    expect(table.eventos.onCallStart).toContain("opener");
  });
});

describe("FlowEngine modo screen_transfer (warm transfer)", () => {
  it("tras validar identidad, transfiere al operador en vez de cobrar", async () => {
    const { FlowEngine } = await import("../../src/modules/voice/flow-engine.js");
    const ctx = {
      customerId: "c1", firstName: "Cesar", stage: 1 as const, birthDate: "1974-10-10",
      weeklyInstallmentAmount: 280, totalOverdueAmount: 280, currentOverdueInstallments: 1,
      brokenPromisesCount: 0, trustVoteUsed: false, mode: "screen_transfer" as const
    };
    const engine = new FlowEngine(ctx);
    engine.onCallStart();
    engine.onIntent({ name: "TITULAR_SI" });
    engine.onIntent({ name: "FECHA_NACIMIENTO", slots: { fecha: "10/10/1974" } });
    const res = engine.onIntent({ name: "ACEPTA" }); // identidad validada
    const tools = res.actions.filter((a: any) => a.type === "tool").map((a: any) => a.name);
    expect(tools).toContain("transferir_humano");
    expect(res.actions.some((a: any) => a.type === "play" && a.key.includes("situacion"))).toBe(false);
    expect(res.state).toBe("FIN");
  });

  it("en modo collections (default) NO transfiere: pasa a situacion", async () => {
    const { FlowEngine } = await import("../../src/modules/voice/flow-engine.js");
    const ctx = {
      customerId: "c1", firstName: "Cesar", stage: 1 as const, birthDate: "1974-10-10",
      weeklyInstallmentAmount: 280, totalOverdueAmount: 280, currentOverdueInstallments: 1,
      brokenPromisesCount: 0, trustVoteUsed: false
    };
    const engine = new FlowEngine(ctx);
    engine.onCallStart();
    engine.onIntent({ name: "TITULAR_SI" });
    engine.onIntent({ name: "FECHA_NACIMIENTO", slots: { fecha: "10/10/1974" } });
    const res = engine.onIntent({ name: "ACEPTA" });
    expect(res.actions.some((a: any) => a.type === "play" && a.key.includes("situacion"))).toBe(true);
    expect(res.state).toBe("SITUACION");
  });
});
