import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  whatsappMessage: { findFirst: vi.fn(), create: vi.fn(), count: vi.fn() },
  customer: { findFirst: vi.fn() }
}));
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

import { hasCustomerReplied, parseChatwootWebhook, parseMetaWebhook, persistInboundWhatsapp } from "../../src/modules/whatsapp/whatsapp-inbound.service.js";
import { mergeTimelineEvents } from "../../src/modules/customers/customer-timeline.service.js";

// Payload real (recortado) del webhook de Meta Cloud.
const META_PAYLOAD = {
  entry: [{
    changes: [{
      value: {
        messages: [
          { id: "wamid.1", from: "51992544801", timestamp: "1755600000", text: { body: "Ya pagué, mando el voucher" } },
          { id: "wamid.2", from: "51992544801", type: "image" }, // sin texto -> se ignora
          { id: "wamid.3", from: "51906405030", interactive: { button_reply: { title: "Pagar hoy" } } }
        ],
        statuses: [{ id: "wamid.9", status: "delivered" }] // estados -> se ignoran
      }
    }]
  }]
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.whatsappMessage.findFirst.mockResolvedValue(null);
  prismaMock.whatsappMessage.create.mockImplementation(async ({ data }: any) => ({ id: "wm-1", ...data }));
  prismaMock.customer.findFirst.mockResolvedValue({ id: "cust-1", fullName: "TEST Cliente" });
});

describe("parseMetaWebhook", () => {
  it("extrae solo mensajes con texto (texto directo y boton interactivo)", () => {
    const messages = parseMetaWebhook(META_PAYLOAD);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ providerMessageId: "wamid.1", phoneFrom: "51992544801", body: "Ya pagué, mando el voucher" });
    expect(messages[1].body).toBe("Pagar hoy");
  });

  it("payload vacio/deforme -> lista vacia sin lanzar", () => {
    expect(parseMetaWebhook({})).toEqual([]);
    expect(parseMetaWebhook(null)).toEqual([]);
  });
});

describe("parseChatwootWebhook (via real: WhatsApp de cobranzas en Chatwoot)", () => {
  const INCOMING = {
    event: "message_created",
    id: 12345,
    message_type: "incoming",
    private: false,
    content: "Ya pagué por Yape",
    created_at: "2026-08-20T10:00:00Z",
    sender: { phone_number: "+51992544801" },
    conversation: { meta: { sender: { phone_number: "+51992544801" } } }
  };

  it("mensaje entrante -> InboundWhatsapp con telefono sin + y id chatwoot-*", () => {
    const m = parseChatwootWebhook(INCOMING);
    expect(m).toMatchObject({ providerMessageId: "chatwoot-12345", phoneFrom: "51992544801", body: "Ya pagué por Yape" });
  });

  it("mensajes salientes, privados o sin texto -> null", () => {
    expect(parseChatwootWebhook({ ...INCOMING, message_type: "outgoing" })).toBeNull();
    expect(parseChatwootWebhook({ ...INCOMING, private: true })).toBeNull();
    expect(parseChatwootWebhook({ ...INCOMING, content: "  " })).toBeNull();
    expect(parseChatwootWebhook({ ...INCOMING, event: "conversation_updated" })).toBeNull();
  });

  it("acepta message_type numerico 0 (incoming de la API) y telefono solo en conversation.meta", () => {
    const m = parseChatwootWebhook({ ...INCOMING, message_type: 0, sender: {} });
    expect(m?.phoneFrom).toBe("51992544801");
  });

  it("sin telefono en ningun lado -> null", () => {
    expect(parseChatwootWebhook({ ...INCOMING, sender: {}, conversation: {} })).toBeNull();
  });
});

describe("persistInboundWhatsapp", () => {
  it("liga el mensaje al cliente por telefono y lo guarda como INBOUND", async () => {
    const row = await persistInboundWhatsapp({ providerMessageId: "wamid.1", phoneFrom: "51992544801", body: "hola" });
    expect(row).not.toBeNull();
    const data = prismaMock.whatsappMessage.create.mock.calls[0][0].data;
    expect(data.direction).toBe("INBOUND");
    expect(data.customerId).toBe("cust-1");
    expect(data.body).toBe("hola");
    expect(data.status).toBe("RECEIVED");
  });

  it("idempotente: reintento de Meta (mismo wamid) no duplica", async () => {
    prismaMock.whatsappMessage.findFirst.mockResolvedValue({ id: "ya-existe" });
    const row = await persistInboundWhatsapp({ providerMessageId: "wamid.1", phoneFrom: "51992544801", body: "hola" });
    expect(row).toBeNull();
    expect(prismaMock.whatsappMessage.create).not.toHaveBeenCalled();
  });

  it("numero sin cliente asociado -> descarta sin lanzar", async () => {
    prismaMock.customer.findFirst.mockResolvedValue(null);
    const row = await persistInboundWhatsapp({ providerMessageId: "wamid.5", phoneFrom: "51000000000", body: "hola" });
    expect(row).toBeNull();
  });
});

describe("integracion con timeline y bandera respondido", () => {
  it("mensajes INBOUND aparecen como whatsapp_in con el texto del cliente", () => {
    const events = mergeTimelineEvents({
      calls: [], attempts: [], promises: [], escalations: [], notes: [], statusHistory: [],
      whatsapp: [
        { id: "w1", createdAt: "2026-08-19T10:00:00Z", templateName: "INBOUND", direction: "INBOUND", body: "Ya pagué" },
        { id: "w2", createdAt: "2026-08-19T09:00:00Z", templateName: "POST_LLAMADA_PROMESA", direction: "OUTBOUND", status: "SENT" }
      ]
    });
    expect(events[0].type).toBe("whatsapp_in");
    expect(events[0].detail).toBe("Ya pagué");
    expect(events[1].type).toBe("whatsapp");
  });

  it("hasCustomerReplied consulta por direccion INBOUND", async () => {
    prismaMock.whatsappMessage.count.mockResolvedValue(2);
    expect(await hasCustomerReplied("cust-1")).toBe(true);
    expect(prismaMock.whatsappMessage.count.mock.calls[0][0].where.direction).toBe("INBOUND");
  });
});
