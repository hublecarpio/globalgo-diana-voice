import { describe, expect, it } from "vitest";

import {
  clientIpFrom,
  couponIsUsable,
  generatePromoToken,
  parseUserAgent
} from "../../src/modules/promos/promos.service.js";

describe("token del enlace", () => {
  it("es url-safe, no adivinable y distinto cada vez", () => {
    const a = generatePromoToken();
    const b = generatePromoToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{20,}$/); // sin +, / ni = : viaja limpio en WhatsApp
  });
});

describe("IP real del visitante", () => {
  it("detras de proxy usa el PRIMER valor de x-forwarded-for", () => {
    expect(clientIpFrom({ "x-forwarded-for": "190.12.1.5, 10.0.0.7, 172.18.0.1" }, "10.0.0.7")).toBe("190.12.1.5");
  });
  it("acepta x-real-ip como alternativa", () => {
    expect(clientIpFrom({ "x-real-ip": "200.4.8.9" }, "10.0.0.7")).toBe("200.4.8.9");
  });
  it("sin cabeceras de proxy cae a la IP del socket", () => {
    expect(clientIpFrom({}, "181.65.2.3")).toBe("181.65.2.3");
    expect(clientIpFrom({})).toBeNull();
  });
});

describe("lectura del user-agent", () => {
  it("Android desde Chrome movil", () => {
    const d = parseUserAgent("Mozilla/5.0 (Linux; Android 13; SM-A martin) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36");
    expect(d).toEqual({ deviceType: "movil", os: "Android", browser: "Chrome" });
  });

  it("iPhone con Safari", () => {
    const d = parseUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1 Version/17.0 Mobile/15E148 Safari/604.1");
    expect(d).toMatchObject({ deviceType: "movil", os: "iOS", browser: "Safari" });
  });

  it("el navegador embebido de una app se distingue de Chrome", () => {
    // Caso real: el enlace abierto DENTRO de WhatsApp/Facebook, no en el navegador.
    const wv = parseUserAgent("Mozilla/5.0 (Linux; Android 12; wv) AppleWebKit/537.36 Chrome/119.0 Mobile Safari/537.36");
    expect(wv.browser).toBe("WebView (app)");
    const fb = parseUserAgent("Mozilla/5.0 (iPhone) AppleWebKit/605.1 [FBAN/FBIOS;FBAV/450.0]");
    expect(fb.browser).toBe("Facebook");
  });

  it("escritorio Windows y user-agent vacio", () => {
    expect(parseUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/120.0 Safari/537.36"))
      .toMatchObject({ deviceType: "escritorio", os: "Windows" });
    expect(parseUserAgent(undefined)).toEqual({ deviceType: "desconocido", os: "desconocido", browser: "desconocido" });
  });
});

describe("vigencia del cupon", () => {
  const ahora = new Date("2026-10-01T12:00:00Z");

  it("emitido y sin vencer -> usable", () => {
    expect(couponIsUsable({ status: "issued", expiresAt: new Date("2026-10-31") }, ahora)).toBe(true);
  });
  it("ya canjeado -> no usable (no se puede usar dos veces)", () => {
    expect(couponIsUsable({ status: "redeemed", expiresAt: new Date("2026-10-31") }, ahora)).toBe(false);
  });
  it("vencido -> no usable", () => {
    expect(couponIsUsable({ status: "issued", expiresAt: new Date("2026-09-30") }, ahora)).toBe(false);
  });
  it("sin fecha de vencimiento -> usable", () => {
    expect(couponIsUsable({ status: "viewed", expiresAt: null }, ahora)).toBe(true);
  });
});
