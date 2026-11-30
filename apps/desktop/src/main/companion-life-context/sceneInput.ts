import { z } from 'zod';

const kinds = ['weather-observation', 'weather-forecast', 'weather-estimate', 'public-observance', 'public-event'] as const;
type ContextKind = typeof kinds[number];

const stableId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/);
const timezoneName = z.string().max(80).regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/);
const instant = z.number().int().min(-8.64e15).max(8.64e15);
const citySchema = z.strictObject({ id: stableId, timezone: timezoneName });
const sourceSchema = z.strictObject({
  id: stableId,
  version: stableId,
  sampledAt: instant,
  validUntil: instant,
});
const contextRecordSchema = z.strictObject({
  kind: z.enum(kinds),
  id: stableId,
  cityId: stableId,
  timezone: timezoneName,
  localDate: z.iso.date(),
  startsAt: instant,
  endsAt: instant,
  summary: z.string().max(200).regex(/^[^\u0000-\u001f\u007f]+$/u).trim().min(1),
  source: sourceSchema,
});

type ContextRecord = z.infer<typeof contextRecordSchema>;
type Source = Readonly<ContextRecord['source']>;
type SourcedContext<Kind extends ContextKind> = Readonly<Omit<ContextRecord, 'kind' | 'source'> & {
  kind: Kind;
  source: Source;
}>;
type WeatherKind = Extract<ContextKind, `weather-${string}`>;
type PublicKind = Extract<ContextKind, `public-${string}`>;

export interface ApprovedLifeSource {
  readonly id: string;
  readonly version: string;
  readonly kinds: readonly ContextKind[];
}

/** City and source approvals come from the host's role settings, never model or user-location input. */
export interface LifeContextInput {
  readonly city: Readonly<z.infer<typeof citySchema>>;
  readonly capturedAt: number;
  /** An explicit instant within a planned slot. Defaults to the capture instant. */
  readonly targetAt?: number;
  readonly approvedSources?: readonly ApprovedLifeSource[];
  readonly records?: readonly unknown[];
}

/** Public information for composing a fictional scene. It is not a report of the character's actions. */
export interface CompanionLifeContextSnapshot {
  readonly kind: 'fictional-life-input';
  readonly city: LifeContextInput['city'];
  readonly localDate: string;
  readonly capturedAt: number;
  readonly targetAt: number;
  readonly weather?: SourcedContext<WeatherKind>;
  readonly publicItems: readonly SourcedContext<PublicKind>[];
}

const MAX_INPUT_RECORDS = 64;
const MAX_PUBLIC_ITEMS = 4;

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left === right ? 0 : 1;
}

function readLocalDate(timezone: string, at: number): string | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      calendar: 'iso8601', timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(at);
    const [year, month, day] = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value);
    const date = `${year}-${month}-${day}`;
    return z.iso.date().safeParse(date).success ? date : undefined;
  } catch {
    return;
  }
}

function freezeRecord<Kind extends ContextKind>(
  record: ContextRecord, kind: Kind,
): SourcedContext<Kind> {
  return Object.freeze({ ...record, kind, source: Object.freeze(record.source) });
}

/** Only parse and select caller-supplied records. Missing sources produce no synthetic context. */
export function selectCompanionLifeContext(input: LifeContextInput): CompanionLifeContextSnapshot | undefined {
  const { capturedAt, targetAt = capturedAt, approvedSources, records } = input;
  const city = citySchema.safeParse(input.city);
  if (!city.success || !instant.safeParse(capturedAt).success || !instant.safeParse(targetAt).success
    || !approvedSources?.length || !records?.length || records.length > MAX_INPUT_RECORDS) return;

  const localDate = readLocalDate(city.data.timezone, targetAt);
  if (!localDate) return;

  const valid: ContextRecord[] = [];
  for (const raw of records) {
    const parsed = contextRecordSchema.safeParse(raw);
    if (!parsed.success) continue;
    const record = parsed.data;
    const { source } = record;
    if (record.cityId !== city.data.id || record.timezone !== city.data.timezone || record.localDate !== localDate
      || record.startsAt > targetAt || record.endsAt <= targetAt
      || source.sampledAt > capturedAt || source.validUntil <= Math.max(capturedAt, targetAt)
      || (record.kind === 'weather-observation' && source.sampledAt > targetAt)) continue;
    if (!approvedSources.some(approval => approval.id === source.id
      && approval.version === source.version && approval.kinds.includes(record.kind))) continue;
    valid.push(record);
  }

  valid.sort((left, right) =>
    kinds.indexOf(left.kind) - kinds.indexOf(right.kind)
    || right.source.sampledAt - left.source.sampledAt
    || compareKeys(left.id, right.id)
    || compareKeys(left.source.id, right.source.id));
  let weather: CompanionLifeContextSnapshot['weather'];
  const publicItems: SourcedContext<PublicKind>[] = [];
  const publicIds = new Set<string>();
  for (const record of valid) {
    const { kind, id } = record;
    if (kind === 'public-observance' || kind === 'public-event') {
      const key = `${kind}:${id}`;
      if (publicItems.length >= MAX_PUBLIC_ITEMS || publicIds.has(key)) continue;
      publicItems.push(freezeRecord(record, kind));
      publicIds.add(key);
    } else {
      weather ??= freezeRecord(record, kind);
    }
  }
  if (!weather && !publicItems.length) return;
  return Object.freeze({
    kind: 'fictional-life-input',
    city: Object.freeze(city.data),
    localDate,
    capturedAt,
    targetAt,
    ...(weather ? { weather } : {}),
    publicItems: Object.freeze(publicItems),
  });
}
