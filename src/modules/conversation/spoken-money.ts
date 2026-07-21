const smallNumbers = [
  "cero",
  "uno",
  "dos",
  "tres",
  "cuatro",
  "cinco",
  "seis",
  "siete",
  "ocho",
  "nueve",
  "diez",
  "once",
  "doce",
  "trece",
  "catorce",
  "quince",
  "dieciseis",
  "diecisiete",
  "dieciocho",
  "diecinueve",
  "veinte",
  "veintiuno",
  "veintidos",
  "veintitres",
  "veinticuatro",
  "veinticinco",
  "veintiseis",
  "veintisiete",
  "veintiocho",
  "veintinueve"
];

const tens: Record<number, string> = {
  30: "treinta",
  40: "cuarenta",
  50: "cincuenta",
  60: "sesenta",
  70: "setenta",
  80: "ochenta",
  90: "noventa"
};

const hundreds: Record<number, string> = {
  100: "cien",
  200: "doscientos",
  300: "trescientos",
  400: "cuatrocientos",
  500: "quinientos",
  600: "seiscientos",
  700: "setecientos",
  800: "ochocientos",
  900: "novecientos"
};

function apocopateBeforeNoun(text: string) {
  return text
    .replace(/uno$/u, "un")
    .replace(/veintiuno$/u, "veintiun")
    .replace(/ y uno$/u, " y un");
}

export function numberToSpanishWords(value: number): string {
  const number = Math.trunc(Math.abs(value));
  if (number < 30) return smallNumbers[number] ?? String(number);
  if (number < 100) {
    const ten = Math.floor(number / 10) * 10;
    const unit = number % 10;
    return unit ? `${tens[ten]} y ${smallNumbers[unit]}` : tens[ten];
  }
  if (number < 1000) {
    const hundred = Math.floor(number / 100) * 100;
    const rest = number % 100;
    if (number === 100) return "cien";
    const prefix = hundred === 100 ? "ciento" : hundreds[hundred];
    return rest ? `${prefix} ${numberToSpanishWords(rest)}` : prefix;
  }
  if (number < 1_000_000) {
    const thousands = Math.floor(number / 1000);
    const rest = number % 1000;
    const prefix = thousands === 1 ? "mil" : `${apocopateBeforeNoun(numberToSpanishWords(thousands))} mil`;
    return rest ? `${prefix} ${numberToSpanishWords(rest)}` : prefix;
  }
  const millions = Math.floor(number / 1_000_000);
  const rest = number % 1_000_000;
  const prefix = millions === 1 ? "un millon" : `${apocopateBeforeNoun(numberToSpanishWords(millions))} millones`;
  return rest ? `${prefix} ${numberToSpanishWords(rest)}` : prefix;
}

export function spokenCount(value: string | number | null | undefined, fallback = 1) {
  const number = Number(value ?? fallback) || fallback;
  return numberToSpanishWords(number);
}

export function spokenSoles(value: string | number | null | undefined, fallback = 0) {
  const numeric = Number(String(value ?? fallback).replace(/,/g, "")) || fallback;
  const soles = Math.trunc(Math.abs(numeric));
  const cents = Math.round((Math.abs(numeric) - soles) * 100);
  const solText = `${apocopateBeforeNoun(numberToSpanishWords(soles))} ${soles === 1 ? "sol" : "soles"}`;
  if (!cents) return solText;
  return `${solText} con ${apocopateBeforeNoun(numberToSpanishWords(cents))} centimos`;
}

export function replaceSpokenMoney(text: string) {
  return text
    .replace(/S\/\s*([0-9][0-9.,]*)/g, (_match, amount) => spokenSoles(amount))
    .replace(/\b([0-9]+(?:[.,][0-9]{1,2})?)\s+soles\b/gi, (_match, amount) => spokenSoles(amount))
    .replace(/\b([0-9]+)\s+cuotas\b/gi, (_match, count) => `${spokenCount(count)} cuotas`);
}
