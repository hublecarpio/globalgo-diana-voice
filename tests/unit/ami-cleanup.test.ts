import net from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Hallazgo R-1: originateAsteriskCall (y connectAmi) deben cerrar SIEMPRE el
// socket AMI, tambien cuando la respuesta al Originate no llega (timeout/error).
// Antes, el Logoff+end estaban fuera de un finally: un fallo tras el connect
// dejaba el socket abierto (fuga de descriptores). Aqui se levanta un AMI FALSO
// local y se observa el cierre del socket cliente en ambos caminos.
//
// Fase 2A: la config de entorno usa vi.stubEnv + vi.unstubAllEnvs (afterAll) para
// no filtrar variables a otros archivos (no depende de isolate:true).

type FakeMode = "reply" | "reject-originate";

let server: net.Server;
let serverConns: net.Socket[] = [];
let fakeMode: FakeMode = "reply";
let ami: typeof import("../../src/modules/asterisk/ami.client.js");

beforeAll(async () => {
  vi.stubEnv("ASTERISK_AMI_MODE", "real"); // camino real (no mock) para ejercer el socket
  server = net.createServer((socket) => {
    serverConns.push(socket);
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (/Action:\s*Login/i.test(text)) {
        socket.write("Response: Success\r\nMessage: Authentication accepted\r\n\r\n");
        return;
      }
      if (/Action:\s*Originate/i.test(text)) {
        if (fakeMode === "reply") {
          socket.write("Response: Success\r\nMessage: Originate successfully queued\r\n\r\n");
        } else {
          // Asterisk rechaza el Originate: originate lanza DENTRO del try, y el
          // finally (closeAmiSocket) debe cerrar el socket igual.
          socket.write("Response: Error\r\nMessage: Originate failed\r\n\r\n");
        }
      }
      // Logoff y otras acciones: se ignoran.
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  vi.stubEnv("ASTERISK_AMI_HOST", "127.0.0.1");
  vi.stubEnv("ASTERISK_AMI_PORT", String(port));
  vi.stubEnv("ASTERISK_ORIGINATE_MODE", "local");
  ami = await import("../../src/modules/asterisk/ami.client.js");
});

afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
});

/** Espera a que el socket servidor de la ultima conexion se cierre (o falla por timeout). */
function waitClose(sock: net.Socket, ms = 2_000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (sock.destroyed) return resolve();
    const t = setTimeout(() => reject(new Error("el socket AMI no se cerro")), ms);
    sock.once("close", () => { clearTimeout(t); resolve(); });
  });
}

describe("closeAmiSocket (hallazgo R-1)", () => {
  it("destruye un socket vivo y es idempotente", async () => {
    const client = net.createConnection({ host: "127.0.0.1", port: (server.address() as net.AddressInfo).port });
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    expect(client.destroyed).toBe(false);
    ami.closeAmiSocket(client);
    expect(client.destroyed).toBe(true);
    // Segunda invocacion: no lanza (socket ya destruido).
    expect(() => ami.closeAmiSocket(client)).not.toThrow();
  });
});

describe("originateAsteriskCall cierra el socket (hallazgo R-1)", () => {
  it("camino exitoso: resuelve y cierra el socket AMI", async () => {
    fakeMode = "reply";
    serverConns = [];
    const result = await ami.originateAsteriskCall({ phoneNumber: "999888777", sessionId: "sess-ok", timeoutMs: 500 });
    expect(result.response?.toLowerCase()).toBe("success");
    const conn = serverConns.at(-1)!;
    await waitClose(conn); // el cliente hizo Logoff + destroy
    expect(conn.destroyed).toBe(true);
  });

  it("camino con Originate rechazado: lanza y cierra el socket AMI (sin fuga)", async () => {
    fakeMode = "reject-originate";
    serverConns = [];
    await expect(
      ami.originateAsteriskCall({ phoneNumber: "999888777", sessionId: "sess-err", timeoutMs: 500 })
    ).rejects.toThrow();
    const conn = serverConns.at(-1)!;
    await waitClose(conn);
    expect(conn.destroyed).toBe(true);
  });
});
