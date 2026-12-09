import snapshot from "../data/countries.registry.json";

export interface CountryRecord {
  code: string;
  name: string;
  iso3: string;
  aliases: string[];
  organizationId: string;
  legacyNumericId: string;
  ccLane: string;
  active: boolean;
}

const COUNTRIES: CountryRecord[] = snapshot.countries.map((row) => ({
  code: String(row.code || "").toUpperCase(),
  name: String(row.name || ""),
  iso3: String(row.iso3 || "").toUpperCase(),
  aliases: (row.aliases || []).map((alias) => String(alias).toUpperCase()),
  organizationId: String(row.organizationId || ""),
  legacyNumericId: String(row.legacyNumericId || ""),
  ccLane: String(row.ccLane || "").toUpperCase(),
  active: row.active !== false,
}));

const INDEX = new Map<string, CountryRecord>();
for (const row of COUNTRIES) {
  for (const key of [row.code, row.iso3, row.name, row.organizationId, ...row.aliases]) {
    const norm = key.trim().toUpperCase();
    if (norm) INDEX.set(norm, row);
  }
}

export function countryRecords(): CountryRecord[] {
  return COUNTRIES.filter((row) => row.active);
}

export function resolveCountry(raw: string | null | undefined): string {
  const key = String(raw || "").trim().toUpperCase();
  if (!key) return "";
  return INDEX.get(key)?.code || "";
}

export function sameCountry(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = resolveCountry(a);
  const right = resolveCountry(b);
  return Boolean(left && right && left === right);
}

export function ccLane(raw: string | null | undefined): string {
  const key = String(raw || "").trim().toUpperCase();
  return INDEX.get(key)?.ccLane || "";
}
