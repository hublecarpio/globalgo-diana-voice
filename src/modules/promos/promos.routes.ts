// MODULO PROMOS — rutas. Plugin Fastify autocontenido.
//
// Se enchufa con UNA linea en app.ts (condicionada a PROMOS_ENABLED) y se
// desenchufa apagando esa variable. No toca ninguna ruta existente.
//
// Rutas PUBLICAS (el cliente las abre desde WhatsApp/SMS, sin credenciales):
//   GET  /p/:token          pagina del cupon + registro de la visita
//   POST /p/:token/beacon   datos del navegador (pantalla, zona horaria)
// Rutas de PANEL (exigen sesion; el gate global de la API ya las cubre):
//   GET  /promos/coupons        listado con aperturas
//   POST /promos/coupons        emitir cupon
//   GET  /promos/coupons/:id    detalle + todas las visitas
//   POST /promos/coupons/:id/redeem
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../../config/env.js";
import { HttpError } from "../../shared/errors/http-error.js";
import {
  attachClientMeta,
  couponIsUsable,
  findCouponByToken,
  getCouponDetail,
  issueCoupon,
  listCoupons,
  recordVisit,
  redeemCoupon
} from "./promos.service.js";

/** Escapa lo que se interpola en el HTML (el nombre viene de la BD). */
function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function money(amount: unknown, currency: string): string {
  const n = Number(amount ?? 0);
  const simbolo = currency === "PEN" ? "S/" : `${currency} `;
  return `${simbolo}${n.toLocaleString("es-PE", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function paginaCupon(opts: {
  titulo: string;
  monto: string;
  nombre: string | null;
  condicion: string;
  vence: string | null;
  usable: boolean;
  visitId: string | null;
  token: string;
}): string {
  // Pagina movil-primero: casi siempre se abre desde WhatsApp en el telefono.
  return `<!doctype html><html lang="es"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(opts.titulo)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
  background:linear-gradient(160deg,#0E5C4F,#0A3D35);color:#fff;padding:24px}
.card{background:#fff;color:#16262C;border-radius:18px;max-width:420px;width:100%;
  padding:30px 26px;box-shadow:0 18px 50px rgba(0,0,0,.28);text-align:center}
.eyebrow{font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:#0E8C86;font-weight:700;margin:0 0 10px}
h1{font-size:22px;margin:0 0 6px;line-height:1.25}
.monto{font-size:46px;font-weight:800;color:#0E5C4F;margin:14px 0 2px;letter-spacing:-.02em}
.cond{background:#F1F7F6;border-radius:12px;padding:14px 16px;font-size:14.5px;line-height:1.5;margin:18px 0;text-align:left}
.vence{font-size:13px;color:#7A8C91;margin:10px 0 0}
.no{background:#FDEDED;color:#9A2B2B;border-radius:12px;padding:14px;font-size:14.5px;margin:18px 0}
.pie{font-size:12px;color:#7A8C91;margin-top:22px;line-height:1.5}
</style></head><body>
<div class="card">
  <p class="eyebrow">Global Go</p>
  <h1>${esc(opts.titulo)}</h1>
  ${opts.nombre ? `<p style="margin:2px 0 0;color:#5C6E74">Para ${esc(opts.nombre)}</p>` : ""}
  ${opts.usable
    ? `<div class="monto">${esc(opts.monto)}</div>
       <div class="cond">${esc(opts.condicion)}</div>
       ${opts.vence ? `<p class="vence">Válido hasta el ${esc(opts.vence)}</p>` : ""}`
    : `<div class="no">Este beneficio ya no está disponible: fue usado o venció.</div>`}
  <p class="pie">Para hacerlo efectivo, comunícate con tu asesor de Global Go.<br>
  Al abrir este enlace registramos la fecha y el dispositivo desde el que se consultó.</p>
</div>
${opts.visitId ? `<script>
// Datos que solo conoce el navegador. Si falla, la pagina funciona igual.
try{
  fetch(${JSON.stringify(`/p/${opts.token}/beacon`)},{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({visitId:${JSON.stringify(opts.visitId)},
      screen:(screen.width+"x"+screen.height),viewport:(innerWidth+"x"+innerHeight),
      timezone:(Intl.DateTimeFormat().resolvedOptions().timeZone||null),
      platform:(navigator.platform||null),languages:(navigator.languages||[]).slice(0,3)})});
}catch(e){}
</script>` : ""}
</body></html>`;
}

export async function promoRoutes(app: FastifyInstance): Promise<void> {
  // ---- PUBLICO ----
  app.get("/p/:token", async (request: any, reply) => {
    const { token } = z.object({ token: z.string().min(8).max(64) }).parse(request.params);
    const coupon = await findCouponByToken(token);
    reply.header("cache-control", "no-store");
    if (!coupon) {
      // Mismo cuerpo para token inexistente: no confirma si un token existe.
      return reply.status(404).type("text/html; charset=utf-8").send(
        paginaCupon({ titulo: "Enlace no válido", monto: "", nombre: null, condicion: "", vence: null, usable: false, visitId: null, token })
      );
    }
    const visitId = await recordVisit({
      couponId: coupon.id,
      status: coupon.status,
      headers: request.headers ?? {},
      socketIp: request.ip
    });
    const usable = couponIsUsable(coupon);
    return reply.type("text/html; charset=utf-8").send(
      paginaCupon({
        titulo: usable ? "Tienes un beneficio disponible" : "Beneficio no disponible",
        monto: money(coupon.amount, coupon.currency),
        nombre: coupon.customerName,
        condicion: coupon.condition,
        vence: coupon.expiresAt ? coupon.expiresAt.toLocaleDateString("es-PE") : null,
        usable,
        visitId,
        token
      })
    );
  });

  app.post("/p/:token/beacon", async (request: any) => {
    const { token } = z.object({ token: z.string().min(8).max(64) }).parse(request.params);
    const body = z.object({ visitId: z.string().uuid() }).passthrough().parse(request.body ?? {});
    const coupon = await findCouponByToken(token);
    if (!coupon) throw new HttpError(404, "no encontrado");
    const { visitId, ...meta } = body as Record<string, unknown> & { visitId: string };
    await attachClientMeta(visitId, meta);
    return { ok: true };
  });

  // ---- PANEL (sesion exigida por el gate global) ----
  app.get("/promos/coupons", async (request: any) => {
    const query = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }).parse(request.query ?? {});
    return { coupons: await listCoupons(query.limit ?? 100) };
  });

  app.post("/promos/coupons", async (request: any) => {
    const body = z
      .object({
        customerId: z.string().uuid().optional(),
        customerName: z.string().trim().min(1).optional(),
        amount: z.coerce.number().positive(),
        currency: z.string().trim().length(3).optional(),
        condition: z.string().trim().min(5).max(400),
        expiresAt: z.string().datetime().optional()
      })
      .parse(request.body);
    const coupon = await issueCoupon({
      customerId: body.customerId ?? null,
      customerName: body.customerName ?? null,
      amount: body.amount,
      currency: body.currency,
      condition: body.condition,
      expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      createdBy: request.user?.sub ?? null
    });
    const base = (env.PROMOS_PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
    return { ...coupon, url: `${base}/p/${coupon.token}` };
  });

  app.get("/promos/coupons/:id", async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const coupon = await getCouponDetail(id);
    if (!coupon) throw new HttpError(404, "cupon no encontrado");
    return coupon;
  });

  app.post("/promos/coupons/:id/redeem", async (request: any) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const coupon = await getCouponDetail(id);
    if (!coupon) throw new HttpError(404, "cupon no encontrado");
    return redeemCoupon(id);
  });
}
