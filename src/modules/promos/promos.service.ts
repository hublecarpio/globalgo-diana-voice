// MODULO PROMOS — aislado y desmontable.
//
// Emite cupones nominales con un enlace publico; al abrirlo se registra la
// visita con los datos que el navegador expone (IP, dispositivo, idioma...).
//
// AISLAMIENTO: este modulo NO importa nada de cobranzas ni de voz. Su unica
// dependencia del resto del sistema son prisma y logger. La relacion con el
// cliente es una referencia blanda (customerId sin FK), asi que apagar el
// modulo (PROMOS_ENABLED=false) o borrar la carpeta no rompe nada.
import { randomBytes } from "node:crypto";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";

/** Token de URL: 16 bytes en base64url. No adivinable y corto para WhatsApp. */
export function generatePromoToken(): string {
  return randomBytes(16).toString("base64url");
}

/**
 * IP real del visitante. Detras de Traefik/nginx la IP del socket es la del
 * proxy, asi que manda el primer valor de x-forwarded-for.
 */
export function clientIpFrom(headers: Record<string, unknown>, socketIp?: string): string | null {
  const fwd = headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0].trim();
  const real = headers["x-real-ip"];
  if (typeof real === "string" && real.trim()) return real.trim();
  return socketIp ?? null;
}

export type DeviceInfo = { deviceType: string; os: string; browser: string };

/**
 * Lectura del user-agent. Deliberadamente simple: cubre los casos reales de
 * un enlace abierto desde WhatsApp en Peru (Android/iPhone y escritorio) sin
 * anadir una dependencia externa que habria que mantener.
 */
export function parseUserAgent(ua: string | undefined | null): DeviceInfo {
  const s = (ua ?? "").toLowerCase();
  if (!s) return { deviceType: "desconocido", os: "desconocido", browser: "desconocido" };

  const os = s.includes("android") ? "Android"
    : /iphone|ipad|ipod/.test(s) ? "iOS"
    : s.includes("windows") ? "Windows"
    : s.includes("mac os") ? "macOS"
    : s.includes("linux") ? "Linux"
    : "desconocido";

  const deviceType = s.includes("ipad") || (s.includes("android") && !s.includes("mobile")) ? "tablet"
    : /mobile|iphone|android|ipod/.test(s) ? "movil"
    : "escritorio";

  // Orden importante: los navegadores derivados mienten incluyendo "chrome"
  // o "safari" en su UA, asi que se comprueban primero los mas especificos.
  const browser = s.includes("fban") || s.includes("fbav") ? "Facebook"
    : s.includes("instagram") ? "Instagram"
    : s.includes("wv)") || s.includes("webview") ? "WebView (app)"
    : s.includes("edg/") ? "Edge"
    : s.includes("opr/") || s.includes("opera") ? "Opera"
    : s.includes("firefox") ? "Firefox"
    : s.includes("chrome") || s.includes("crios") ? "Chrome"
    : s.includes("safari") ? "Safari"
    : "desconocido";

  return { deviceType, os, browser };
}

/** ¿El cupon sigue siendo utilizable? (no vencido y no canjeado) */
export function couponIsUsable(coupon: { status: string; expiresAt?: Date | null }, now = new Date()): boolean {
  if (coupon.status === "redeemed") return false;
  if (coupon.expiresAt && coupon.expiresAt.getTime() < now.getTime()) return false;
  return true;
}

export interface IssueCouponInput {
  customerId?: string | null;
  customerName?: string | null;
  amount: number;
  currency?: string;
  condition: string;
  expiresAt?: Date | null;
  createdBy?: string | null;
}

/** Emite un cupon y devuelve la fila con su token. */
export async function issueCoupon(input: IssueCouponInput) {
  return prisma.promoCoupon.create({
    data: {
      token: generatePromoToken(),
      customerId: input.customerId ?? null,
      customerName: input.customerName?.trim() || null,
      amount: String(input.amount),
      currency: input.currency?.trim() || "PEN",
      condition: input.condition.trim(),
      expiresAt: input.expiresAt ?? null,
      createdBy: input.createdBy ?? null
    }
  });
}

/** Cupon por token (o null). */
export async function findCouponByToken(token: string) {
  return prisma.promoCoupon.findUnique({ where: { token } });
}

/**
 * Registra una apertura del enlace. Best-effort: si falla el registro NUNCA se
 * le niega el cupon al cliente (la pagina es lo que el cliente vino a ver).
 * Marca firstViewedAt/status la primera vez.
 */
export async function recordVisit(input: {
  couponId: string;
  status: string;
  headers: Record<string, unknown>;
  socketIp?: string;
}): Promise<string | null> {
  try {
    const ua = typeof input.headers["user-agent"] === "string" ? (input.headers["user-agent"] as string) : null;
    const device = parseUserAgent(ua);
    const visit = await prisma.promoVisit.create({
      data: {
        couponId: input.couponId,
        ipAddress: clientIpFrom(input.headers, input.socketIp),
        userAgent: ua?.slice(0, 500) ?? null,
        referrer: typeof input.headers["referer"] === "string" ? (input.headers["referer"] as string).slice(0, 500) : null,
        language: typeof input.headers["accept-language"] === "string" ? (input.headers["accept-language"] as string).slice(0, 120) : null,
        deviceType: device.deviceType,
        os: device.os,
        browser: device.browser
      }
    });
    // Primera apertura: sella el instante y pasa de "issued" a "viewed".
    if (input.status === "issued") {
      await prisma.promoCoupon
        .update({ where: { id: input.couponId }, data: { status: "viewed", firstViewedAt: new Date() } })
        .catch(() => undefined);
    }
    return visit.id;
  } catch (error) {
    logger.error({ error: (error as Error)?.message, couponId: input.couponId }, "promos: no se pudo registrar la visita");
    return null;
  }
}

/** Datos que envia el navegador tras cargar la pagina (pantalla, zona horaria). */
export async function attachClientMeta(visitId: string, meta: Record<string, unknown>): Promise<void> {
  try {
    await prisma.promoVisit.update({ where: { id: visitId }, data: { clientMeta: meta as object } });
  } catch (error) {
    logger.warn({ error: (error as Error)?.message, visitId }, "promos: no se pudo adjuntar clientMeta");
  }
}

/** Cupones con su recuento de aperturas, para el panel. */
export async function listCoupons(limit = 100) {
  const coupons = await prisma.promoCoupon.findMany({
    orderBy: { createdAt: "desc" },
    take: Math.min(limit, 500),
    include: { visits: { orderBy: { createdAt: "desc" }, take: 1 } }
  });
  const counts = await prisma.promoVisit.groupBy({ by: ["couponId"], _count: { _all: true } }).catch(() => []);
  const byCoupon = new Map((counts as any[]).map((c) => [c.couponId, c._count?._all ?? 0]));
  return coupons.map((c) => ({
    id: c.id,
    token: c.token,
    customerId: c.customerId,
    customerName: c.customerName,
    amount: c.amount,
    currency: c.currency,
    condition: c.condition,
    status: c.status,
    expiresAt: c.expiresAt,
    firstViewedAt: c.firstViewedAt,
    redeemedAt: c.redeemedAt,
    createdAt: c.createdAt,
    visitCount: byCoupon.get(c.id) ?? 0,
    lastVisit: c.visits[0] ?? null
  }));
}

/** Detalle de un cupon con TODAS sus visitas (quien lo abrio, desde donde). */
export async function getCouponDetail(id: string) {
  return prisma.promoCoupon.findUnique({
    where: { id },
    include: { visits: { orderBy: { createdAt: "desc" }, take: 200 } }
  });
}

/** Marca el cupon como canjeado (lo hace un humano al confirmar el pago). */
export async function redeemCoupon(id: string) {
  return prisma.promoCoupon.update({ where: { id }, data: { status: "redeemed", redeemedAt: new Date() } });
}
