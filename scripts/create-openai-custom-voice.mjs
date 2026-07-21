import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";

const allowedExtensions = new Map([
  [".mp3", "audio/mpeg"],
  [".mpeg", "audio/mpeg"],
  [".wav", "audio/x-wav"],
  [".ogg", "audio/ogg"],
  [".aac", "audio/aac"],
  [".flac", "audio/flac"],
  [".webm", "audio/webm"],
  [".mp4", "video/mp4"]
]);

function parseArgs(argv) {
  const args = {
    language: "es",
    name: "diana_peru",
    dryRun: false
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }
    if (arg === "--dry-run") {
      args.dryRun = true;
      continue;
    }
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2).replaceAll("-", "_");
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
    args[key] = value;
    index += 1;
  }

  return args;
}

function usage() {
  return `Usage:
  npm run voice:create -- --name diana_peru --consent .\\audio\\consent.wav --sample .\\audio\\sample.wav

Options:
  --name <name>           Voice name in OpenAI. Default: diana_peru
  --language <code>       Consent language. Default: es
  --consent <path>        Consent recording file, max 30 seconds
  --sample <path>         Voice sample file, max 30 seconds
  --consent-id <id>       Reuse an existing consent id instead of uploading consent
  --dry-run               Validate inputs without calling OpenAI

Spanish consent phrase to record exactly:
  Soy el propietario de esta voz y doy mi consentimiento para que OpenAI la utilice para crear un modelo de voz sintética.
`;
}

function requireOpenAiKey() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is not set in the environment.");
  return apiKey;
}

function loadAudioFile(pathValue, label) {
  if (!pathValue) throw new Error(`${label} path is required.`);
  const filePath = resolve(pathValue);
  if (!existsSync(filePath)) throw new Error(`${label} file not found: ${filePath}`);

  const extension = extname(filePath).toLowerCase();
  const contentType = allowedExtensions.get(extension);
  if (!contentType) {
    throw new Error(`${label} must be one of: ${[...allowedExtensions.keys()].join(", ")}`);
  }

  const stats = statSync(filePath);
  if (stats.size === 0) throw new Error(`${label} file is empty: ${filePath}`);
  if (stats.size > 25 * 1024 * 1024) {
    console.warn(`${label} is larger than 25 MB. OpenAI requires a short sample; keep it <= 30 seconds.`);
  }

  return {
    filePath,
    filename: basename(filePath),
    contentType,
    bytes: readFileSync(filePath)
  };
}

function appendFile(form, fieldName, file) {
  form.append(fieldName, new Blob([file.bytes], { type: file.contentType }), file.filename);
}

async function postMultipart(path, form, apiKey) {
  const response = await fetch(`https://api.openai.com${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form
  });

  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { raw: text };
  }

  if (!response.ok) {
    const message = payload?.error?.message ?? payload?.message ?? text ?? response.statusText;
    throw new Error(`OpenAI ${path} failed (${response.status}): ${message}`);
  }
  return payload;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    console.log(usage());
    return;
  }

  const sample = loadAudioFile(args.sample, "sample");
  const consent = args.consent_id ? null : loadAudioFile(args.consent, "consent");

  console.log("Custom voice input:");
  console.log(JSON.stringify({
    name: args.name,
    language: args.language,
    sample: { path: sample.filePath, type: sample.contentType, bytes: sample.bytes.length },
    consent: args.consent_id
      ? { id: args.consent_id }
      : { path: consent.filePath, type: consent.contentType, bytes: consent.bytes.length }
  }, null, 2));

  if (args.dryRun) {
    console.log("Dry run OK. No OpenAI request was sent.");
    return;
  }

  const apiKey = requireOpenAiKey();
  let consentId = args.consent_id;

  if (!consentId) {
    const consentForm = new FormData();
    consentForm.append("name", `${args.name}_consent`);
    consentForm.append("language", args.language);
    appendFile(consentForm, "recording", consent);
    const consentResult = await postMultipart("/v1/audio/voice_consents", consentForm, apiKey);
    consentId = consentResult.id;
    if (!consentId) throw new Error(`OpenAI did not return a consent id: ${JSON.stringify(consentResult)}`);
    console.log(`Consent created: ${consentId}`);
  }

  const voiceForm = new FormData();
  voiceForm.append("name", args.name);
  voiceForm.append("consent", consentId);
  appendFile(voiceForm, "audio_sample", sample);

  const voiceResult = await postMultipart("/v1/audio/voices", voiceForm, apiKey);
  const voiceId = voiceResult.id;
  if (!voiceId) throw new Error(`OpenAI did not return a voice id: ${JSON.stringify(voiceResult)}`);

  console.log(`Voice created: ${voiceId}`);
  console.log(`Set OPENAI_REALTIME_VOICE_ID=${voiceId}`);
}

main().catch((error) => {
  console.error(error.message);
  console.error("");
  console.error(usage());
  process.exit(1);
});
