const BIAS = 0x84;
const CLIP = 32635;

const encodeTable = new Uint8Array(65536);
const decodeTable = new Int16Array(256);

function linearToUlawSample(sample: number): number {
  let sign = (sample >> 8) & 0x80;
  if (sign) sample = -sample;
  if (sample > CLIP) sample = CLIP;
  sample += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function ulawToLinearSample(ulaw: number): number {
  ulaw = ~ulaw & 0xff;
  const sign = ulaw & 0x80;
  const exponent = (ulaw >> 4) & 0x07;
  const mantissa = ulaw & 0x0f;
  let sample = ((mantissa << 3) + BIAS) << exponent;
  sample -= BIAS;
  return sign ? -sample : sample;
}

for (let i = 0; i < 65536; i++) encodeTable[i] = linearToUlawSample((i << 16) >> 16);
for (let i = 0; i < 256; i++) decodeTable[i] = ulawToLinearSample(i);

export function pcm16ToUlaw(pcm: Buffer): Buffer {
  const out = Buffer.allocUnsafe(pcm.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = encodeTable[pcm.readUInt16LE(i << 1)];
  return out;
}

export function ulawToPcm16(ulaw: Buffer): Buffer {
  const out = Buffer.allocUnsafe(ulaw.length << 1);
  for (let i = 0; i < ulaw.length; i++) out.writeInt16LE(decodeTable[ulaw[i]], i << 1);
  return out;
}
