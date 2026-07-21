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

  it("23. NO_LLAMAR: registra do-not-call y cuelga de inmediato", () => {
    const e = engine(2);
    const r = e.onIntent(i("NO_LLAMAR"));
    expect(playKeys(r.actions)).toEqual(["g.no_llamar"]);
    expect(toolNames(r.actions)).toEqual(["mark_do_not_call"]);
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

  it("25. HOSTIL: cierre respetuoso, registro de perfil y cuelga sin escalar", () => {
    const e = engine(2);
    validar(e);
    const r = e.onIntent(i("HOSTIL"));
    expect(r.actions[0].type).toBe("speakText");
    const reg = r.actions.find((a) => a.type === "tool") as Extract<FlowAction, { type: "tool" }>;
    expect(reg.name).toBe("register_non_payment_reason");
    expect(reg.args.profile).toBe("HOSTIL");
    expect(hasHangup(r.actions)).toBe(true);
    expect(r.state).toBe("FIN");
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

  it("39. parsePromiseDate entiende relativos y formatos comunes", () => {
    const now = new Date(NOW);
    expect(parsePromiseDate("mañana", now)?.getDate()).toBe(22);
    expect(parsePromiseDate("pasado mañana", now)?.getDate()).toBe(23);
    expect(parsePromiseDate("22/07/2026", now)?.getDate()).toBe(22);
    expect(parsePromiseDate("el viernes", now)).toBeNull();
  });

  it("40. describeFlow expone la tabla de estados para debugging/API", () => {
    const table = describeFlow();
    expect(Object.keys(table)).toContain("GANCHO");
    expect(Object.keys(table)).toContain("PAGO_VIVO");
    expect(table.eventos.onCallStart).toContain("opener");
  });
});
