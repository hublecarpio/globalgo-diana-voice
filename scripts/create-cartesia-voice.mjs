import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

function loadDotEnv() {
  const path = resolve(".env");
  if (!existsSync(path)) return {};
  return Object.fromEntries(readFileSync(path, "utf8").split(/\r?\n/).flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return [];
    const separator = trimmed.indexOf("=");
    if (separator < 1) return [];
    return [[trimmed.slice(0, separator), trimmed.slice(separator + 1)]];
  }));
}

function parseArgs(argv) {
  const args = {
    name: "diana_peru",
    description: "Voz peruana natural para DIANA Global Go",
    language: "es",
    mode: "stability",
    enhance: "true",
    dryRun: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--dry-run") {
      args.dryRun = true;
      continue;
    }
    if (!token.startsWith("--")) continue;
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${token}`);
    args[token.slice(2).replaceAll("-", "_")] = value;
    index += 1;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.clip) throw new Error("--clip is required");
const clipPath = resolve(args.clip);
if (!existsSync(clipPath)) throw new Error(`Clip not found: ${clipPath}`);

console.log(JSON.stringify({
  clip: clipPath,
  name: args.name,
  language: args.language,
  mode: args.mode,
  enhance: args.enhance === "true"
}, null, 2));
if (args.dryRun) process.exit(0);

const fileEnv = loadDotEnv();
const apiKey = process.env.CARTESIA_API_KEY || fileEnv.CARTESIA_API_KEY;
if (!apiKey) throw new Error("CARTESIA_API_KEY is not configured");
const version = process.env.CARTESIA_VERSION || fileEnv.CARTESIA_VERSION || "2025-04-16";

const form = new FormData();
form.append("clip", new Blob([readFileSync(clipPath)], { type: "audio/wav" }), basename(clipPath));
form.append("name", args.name);
form.append("description", args.description);
form.append("language", args.language);
form.append("mode", args.mode);
form.append("enhance", args.enhance);

const response = await fetch("https://api.cartesia.ai/voices/clone", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${apiKey}`,
    "X-API-Key": apiKey,
    "Cartesia-Version": version
  },
  body: form
});
const body = await response.text();
let payload;
try {
  payload = JSON.parse(body);
} catch {
  payload = { raw: body };
}
if (!response.ok) throw new Error(`Cartesia clone failed (${response.status}): ${payload?.message ?? payload?.detail ?? body}`);
if (!payload.id) throw new Error(`Cartesia did not return a voice id: ${body}`);

console.log(`Voice created: ${payload.id}`);
console.log(`Set CARTESIA_TTS_VOICE_ID=${payload.id}`);
