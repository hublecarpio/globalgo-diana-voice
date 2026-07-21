import net from "node:net";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

type MockAmiState = {
  server?: net.Server;
  started: boolean;
  host: string;
  port: number;
  originates: number;
};

export const mockAmiState: MockAmiState = {
  started: false,
  host: env.ASTERISK_AMI_HOST,
  port: env.ASTERISK_AMI_PORT,
  originates: 0
};

function parseAction(raw: string) {
  const action: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    action[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim();
  }
  return action;
}

function amiResponse(lines: Record<string, string>) {
  return `${Object.entries(lines).map(([key, value]) => `${key}: ${value}`).join("\r\n")}\r\n\r\n`;
}

export async function startMockAmiServer() {
  if (env.ASTERISK_AMI_MODE !== "mock" || mockAmiState.started) return mockAmiState;

  const server = net.createServer((socket) => {
    socket.write("Asterisk Call Manager/5.0.0\r\n");
    let buffer = "";

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const messages = buffer.split(/\r\n\r\n|\n\n/);
      buffer = messages.pop() ?? "";

      for (const message of messages.filter(Boolean)) {
        const action = parseAction(message);
        const actionName = action.action?.toLowerCase();
        if (actionName === "login") {
          socket.write(amiResponse({ Response: "Success", Message: "Authentication accepted", ActionID: action.actionid ?? "" }));
          continue;
        }
        if (actionName === "originate") {
          mockAmiState.originates += 1;
          logger.info({
            channel: action.channel,
            application: action.application,
            data: action.data,
            callerId: action.callerid
          }, "Mock AMI accepted originate");
          socket.write(amiResponse({ Response: "Success", Message: "Originate successfully queued", ActionID: action.actionid ?? "" }));
          continue;
        }
        if (actionName === "logoff") {
          socket.write(amiResponse({ Response: "Goodbye", Message: "Thanks for all the fish", ActionID: action.actionid ?? "" }));
          socket.end();
          continue;
        }
        socket.write(amiResponse({ Response: "Success", Message: "Mock AMI action accepted", ActionID: action.actionid ?? "" }));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(env.ASTERISK_AMI_PORT, env.ASTERISK_AMI_HOST, resolve);
  });

  mockAmiState.server = server;
  mockAmiState.started = true;
  logger.info({ host: env.ASTERISK_AMI_HOST, port: env.ASTERISK_AMI_PORT }, "Mock Asterisk AMI listening");
  return mockAmiState;
}
