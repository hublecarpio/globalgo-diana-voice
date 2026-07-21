import { z } from "zod";
import { env } from "../../config/env.js";

const nullableText = z.string().nullable().optional();

const sourceRowSchema = z.object({
  code: z.string().min(1),
  subscription_id: z.union([z.string(), z.number()]),
  subscription_email: nullableText,
  subscription_phone: nullableText,
  main_phone: nullableText,
  phone_2: nullableText,
  phone_3: nullableText,
  phone_4: nullableText,
  mora_count: z.union([z.string(), z.number()]),
  total_debt: z.union([z.string(), z.number()]),
  max_payment_date: nullableText
}).passthrough();

const sourceEnvelopeSchema = z.array(z.object({
  success: z.boolean(),
  count: z.coerce.number().int().nonnegative(),
  filters: z.object({
    min: z.coerce.number(),
    max: z.coerce.number()
  }).optional(),
  generated_at: z.string().optional(),
  data: z.array(sourceRowSchema)
})).min(1);

type SourceEnvelope = z.infer<typeof sourceEnvelopeSchema>;

export type ExternalPortfolioRow = {
  id: string;
  code: string;
  subscriptionId: string;
  email: string | null;
  phonePrimary: string | null;
  phones: string[];
  overdueInstallments: number;
  totalDebt: number;
  maxPaymentDate: string | null;
  delinquencyStage: number;
};

type CachedPortfolio = {
  key: string;
  expiresAt: number;
  fetchedAt: string;
  generatedAt: string | null;
  sourceCount: number;
  rows: ExternalPortfolioRow[];
};

let cache: CachedPortfolio | null = null;

function cleanText(value?: string | null) {
  const text = value?.trim();
  return text ? text : null;
}

function uniquePhones(values: Array<string | null | undefined>) {
  return [...new Set(values.map(cleanText).filter((value): value is string => Boolean(value)))];
}

export function delinquencyStageFor(overdueInstallments: number) {
  if (overdueInstallments <= 12) return 1;
  if (overdueInstallments <= 24) return 2;
  if (overdueInstallments <= 39) return 3;
  return 4;
}

function money(value: string | number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 100) / 100;
}

export function normalizeExternalPortfolio(payload: unknown): {
  generatedAt: string | null;
  sourceCount: number;
  rows: ExternalPortfolioRow[];
} {
  const envelope: SourceEnvelope = sourceEnvelopeSchema.parse(payload);
  const source = envelope[0];
  if (!source.success) throw new Error("La fuente n8n respondio sin exito");

  const rows = source.data.map((row) => {
    const phones = uniquePhones([row.main_phone, row.subscription_phone, row.phone_2, row.phone_3, row.phone_4]);
    const overdueInstallments = Math.max(0, Math.trunc(Number(row.mora_count) || 0));
    const subscriptionId = String(row.subscription_id);
    return {
      id: subscriptionId,
      code: row.code.trim(),
      subscriptionId,
      email: cleanText(row.subscription_email),
      phonePrimary: phones[0] ?? null,
      phones,
      overdueInstallments,
      totalDebt: money(row.total_debt),
      maxPaymentDate: cleanText(row.max_payment_date),
      delinquencyStage: delinquencyStageFor(overdueInstallments)
    };
  });

  return {
    generatedAt: source.generated_at ?? null,
    sourceCount: source.count,
    rows
  };
}

async function loadPortfolio(min: number, max: number, refresh: boolean) {
  if (!env.N8N_PORTFOLIO_URL) throw new Error("N8N_PORTFOLIO_URL no configurada");
  const key = `${min}:${max}`;
  const now = Date.now();
  if (!refresh && cache?.key === key && cache.expiresAt > now) return { ...cache, cached: true };

  const sourceUrl = new URL(env.N8N_PORTFOLIO_URL);
  sourceUrl.searchParams.set("min", String(min));
  sourceUrl.searchParams.set("max", String(max));
  const response = await fetch(sourceUrl, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(env.N8N_PORTFOLIO_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`La fuente n8n respondio HTTP ${response.status}`);

  const normalized = normalizeExternalPortfolio(await response.json());
  cache = {
    key,
    expiresAt: now + env.N8N_PORTFOLIO_CACHE_TTL_MS,
    fetchedAt: new Date().toISOString(),
    generatedAt: normalized.generatedAt,
    sourceCount: normalized.sourceCount,
    rows: normalized.rows
  };
  return { ...cache, cached: false };
}

export function resetExternalPortfolioCache() {
  cache = null;
}

export async function queryExternalPortfolio(input: {
  min: number;
  max: number;
  page: number;
  pageSize: number;
  search?: string;
  stage?: number;
  refresh?: boolean;
}) {
  const source = await loadPortfolio(input.min, input.max, Boolean(input.refresh));
  const search = input.search?.trim().toLowerCase();
  const filtered = source.rows.filter((row) => {
    if (input.stage && row.delinquencyStage !== input.stage) return false;
    if (!search) return true;
    return [row.code, row.subscriptionId, row.email, ...row.phones]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(search));
  });

  const totalDebt = filtered.reduce((sum, row) => sum + row.totalDebt, 0);
  const totalOverdue = filtered.reduce((sum, row) => sum + row.overdueInstallments, 0);
  const byStage = [1, 2, 3, 4].map((stage) => ({
    stage,
    count: filtered.filter((row) => row.delinquencyStage === stage).length
  }));
  const totalPages = Math.max(1, Math.ceil(filtered.length / input.pageSize));
  const page = Math.min(input.page, totalPages);
  const offset = (page - 1) * input.pageSize;

  return {
    items: filtered.slice(offset, offset + input.pageSize),
    pagination: {
      page,
      pageSize: input.pageSize,
      totalItems: filtered.length,
      totalPages
    },
    summary: {
      sourceRecords: source.sourceCount,
      filteredRecords: filtered.length,
      totalDebt: money(totalDebt),
      averageDebt: filtered.length ? money(totalDebt / filtered.length) : 0,
      averageOverdueInstallments: filtered.length ? Math.round((totalOverdue / filtered.length) * 10) / 10 : 0,
      withAlternativePhones: filtered.filter((row) => row.phones.length > 1).length,
      byStage
    },
    source: {
      provider: "n8n",
      generatedAt: source.generatedAt,
      fetchedAt: source.fetchedAt,
      cached: source.cached,
      filters: { min: input.min, max: input.max }
    }
  };
}
