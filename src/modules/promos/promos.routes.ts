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
import { BRAND, CHISPA_DATA_URI, LOGO_DATA_URI } from "./assets/brand.js";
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
  // Pagina movil-primero (casi siempre se abre desde WhatsApp) y con la marca
  // de Global Go: logo oficial incrustado y los dos colores del isotipo.
  const chispa = CHISPA_DATA_URI
    ? `<img class="chispa" src="${CHISPA_DATA_URI}" alt="Chispa, de Global Go">`
    : "";
  return `<!doctype html><html lang="es"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="${BRAND.azul}">
<title>${esc(opts.titulo)} | Global Go</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
  background:linear-gradient(150deg,${BRAND.azul} 0%,${BRAND.azulOscuro} 55%,${BRAND.rojoOscuro} 100%);
  color:${BRAND.tinta};padding:22px}
.card{background:#fff;border-radius:20px;max-width:420px;width:100%;overflow:hidden;
  box-shadow:0 20px 55px rgba(0,0,0,.3)}
.cab{background:#fff;padding:24px 26px 0;text-align:center;position:relative}
.cab img.logo{width:74px;height:auto;display:block;margin:0 auto}
.marca{font-size:12px;letter-spacing:.2em;text-transform:uppercase;color:${BRAND.gris};font-weight:700;margin:10px 0 0}
.barra{height:5px;display:flex;margin-top:18px}
.barra i{flex:1}.barra i:first-child{background:${BRAND.azul}}.barra i:last-child{background:${BRAND.rojo}}
.cuerpo{padding:24px 26px 28px;text-align:center}
h1{font-size:21px;margin:0 0 4px;line-height:1.3;color:${BRAND.tinta}}
.para{margin:0;color:${BRAND.gris};font-size:14.5px}
.monto{font-size:52px;font-weight:800;color:${BRAND.azul};margin:16px 0 0;letter-spacing:-.03em;line-height:1}
.dcto{font-size:12.5px;letter-spacing:.14em;text-transform:uppercase;color:${BRAND.rojo};font-weight:700;margin:4px 0 0}
.cond{background:#F2F7FB;border-left:4px solid ${BRAND.azul};border-radius:0 12px 12px 0;
  padding:14px 16px;font-size:14.5px;line-height:1.55;margin:20px 0 0;text-align:left;color:#26383F}
.vence{font-size:13px;color:${BRAND.gris};margin:12px 0 0}
.no{background:#FDECEC;color:${BRAND.rojoOscuro};border-radius:12px;padding:15px;font-size:14.5px;margin:18px 0 0}
.chispa{width:104px;height:auto;display:block;margin:18px auto 0}
.pie{background:#F7F9FA;border-top:1px solid #E4EAEC;padding:16px 26px;
  font-size:12px;color:${BRAND.gris};line-height:1.55;text-align:center}
@media(max-width:380px){.monto{font-size:44px}h1{font-size:19px}}
</style></head><body>
<div class="card">
  <div class="cab">
    <img class="logo" src="${LOGO_DATA_URI}" alt="Global Go">
    <p class="marca">Global Go</p>
    <div class="barra"><i></i><i></i></div>
  </div>
  <div class="cuerpo">
    <h1>${esc(opts.titulo)}</h1>
    ${opts.nombre ? `<p class="para">Para ${esc(opts.nombre)}</p>` : ""}
    ${opts.usable
      ? `<div class="monto">${esc(opts.monto)}</div>
         <p class="dcto">de descuento</p>
         <div class="cond">${esc(opts.condicion)}</div>
         ${opts.vence ? `<p class="vence">Válido hasta el ${esc(opts.vence)}</p>` : ""}
         ${chispa}`
      : `<div class="no">Este beneficio ya no está disponible: fue usado o venció.</div>`}
  </div>
  <div class="pie">
    Para hacerlo efectivo, comunícate con tu asesor de Global Go.<br>
    Al abrir este enlace registramos la fecha y el dispositivo desde el que se consultó.
  </div>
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
