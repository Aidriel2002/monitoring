import { cacheClear, cacheGet, cacheSet } from "@/lib/cache";
import { diskDelete, diskGet, diskSet } from "@/lib/disk-cache";
import { getSupabaseServiceRole } from "@/lib/supabase";

/** Province labels do not change — cache essentially forever. */
const TTL_PROVINCE_MS = 365 * 24 * 60 * 60_000;
/** Failed lookups only — retry soon; never write these to disk. */
const TTL_NEGATIVE_MS = 10 * 60_000;
/**
 * A site-name geocode that answered 200-but-no-hit is usually a bad first
 * pass (typo rules, out-of-bbox rejection), not a permanently unplaceable
 * site — cache the miss for a week, not a year, so improved queries retry.
 */
const TTL_GEOCODE_MISS_MS = 7 * 24 * 60 * 60_000;

/**
 * Durable Supabase cache — survives Netlify's ephemeral / read-only
 * filesystem where the disk cache (.cache/) cannot persist across cold
 * starts. Only positive results are stored (negatives are transient).
 * Best-effort: every failure degrades silently to the external geocoder.
 */
/** Tracks keys recently verified absent in Supabase `geo_cache` (avoids per-item DB fallback). */
const DB_MISS_KEY_PREFIX = "geo:db-miss:";
const TTL_DB_MISS_MS = 10 * 60_000;

export function geoProvinceKey(latitude: number, longitude: number): string {
  return `geo:province:${latitude.toFixed(4)},${longitude.toFixed(4)}`;
}

export function geoSiteNameCacheKey(groupId: number): string {
  return `geo:site-name:${groupId}`;
}

/**
 * Batch-load many `geo_cache` keys in 1 (or a few) `.in("key", ...)` calls
 * instead of firing 100+ individual HTTP requests during a cold dashboard rebuild.
 */
export async function warmGeoCacheBatch(keys: string[]): Promise<void> {
  const unique = Array.from(new Set(keys)).filter((k) => {
    if (!k) return false;
    if (cacheGet(k) !== undefined) return false;
    if (diskGet(k) !== undefined) return false;
    if (cacheGet(`${DB_MISS_KEY_PREFIX}${k}`) !== undefined) return false;
    return true;
  });
  if (unique.length === 0) return;

  try {
    const sb = getSupabaseServiceRole();
    const CHUNK = 150;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const { data, error } = await sb
        .from("geo_cache")
        .select("key, value")
        .in("key", slice);
      if (error) continue;

      const found = new Set<string>();
      for (const row of data || []) {
        const k = String((row as { key?: unknown }).key || "");
        const val = (row as { value?: unknown }).value;
        if (!k || val === undefined || val === null) continue;
        found.add(k);
        cacheSet(k, val, TTL_PROVINCE_MS);
        diskSet(k, val);
      }
      for (const k of slice) {
        if (!found.has(k)) {
          cacheSet(`${DB_MISS_KEY_PREFIX}${k}`, true, TTL_DB_MISS_MS);
        }
      }
    }
  } catch {
    // non-fatal — individual callers degrade gracefully
  }
}

async function geoDbGet<T>(key: string): Promise<T | undefined> {
  if (cacheGet(`${DB_MISS_KEY_PREFIX}${key}`) !== undefined) {
    return undefined;
  }
  try {
    const sb = getSupabaseServiceRole();
    const { data, error } = await sb
      .from("geo_cache")
      .select("value")
      .eq("key", key)
      .maybeSingle();
    if (error || !data) {
      if (!error) {
        cacheSet(`${DB_MISS_KEY_PREFIX}${key}`, true, TTL_DB_MISS_MS);
      }
      return undefined;
    }
    return data.value as T;
  } catch {
    return undefined;
  }
}

function geoDbSet<T>(key: string, value: T): void {
  try {
    const sb = getSupabaseServiceRole();
    void Promise.resolve(
      sb.from("geo_cache").upsert({
        key,
        value,
        stored_at: new Date().toISOString(),
      })
    )
      .then(() => undefined)
      .catch(() => undefined);
  } catch {
    // env not ready / table missing — ignore, memory + disk still hold it
  }
}

/** Drop a bad cache entry from the durable layer (best-effort). */
function geoDbDelete(key: string): void {
  try {
    const sb = getSupabaseServiceRole();
    void Promise.resolve(sb.from("geo_cache").delete().eq("key", key))
      .then(() => undefined)
      .catch(() => undefined);
  } catch {
    // env not ready / table missing — ignore
  }
}

interface BigDataAdmin {
  name?: string;
  description?: string;
  isoCode?: string;
  adminLevel?: number;
}

interface BigDataCloudResponse {
  localityInfo?: { administrative?: BigDataAdmin[] };
  principalSubdivision?: string;
  principalSubdivisionCode?: string;
  countryName?: string;
}

/**
 * Extract Philippine province (or equivalent first-level area) from
 * BigDataCloud reverse-geocode response.
 *
 * BigDataCloud puts the province in localityInfo.administrative with
 * description "province of the Philippines" — not in the top-level
 * `province` field (which is often undefined for PH).
 */
function extractProvince(data: BigDataCloudResponse): string | null {
  const admin = data.localityInfo?.administrative || [];

  for (const a of admin) {
    const desc = (a.description || "").toLowerCase();
    if (desc.includes("province of the philippines") || desc === "province") {
      if (a.name) return a.name;
    }
  }

  for (const a of admin) {
    const m = (a.description || "").match(
      /capital of the province of ([A-Za-z\sÀ-ÿ'-]+)/i
    );
    if (m?.[1]) return m[1].trim();
  }

  const code = data.principalSubdivisionCode || "";
  const sub = data.principalSubdivision || "";
  if (code === "PH-00" || /national capital region|\bncr\b/i.test(sub)) {
    return "Metro Manila";
  }

  if (sub && !/\(region\b/i.test(sub) && !/metropolitan area/i.test(sub)) {
    return sub;
  }

  for (const a of admin) {
    const desc = (a.description || "").toLowerCase();
    if (desc.includes("province") && a.name) return a.name;
  }

  // Highly Urbanized Cities (HUCs) in Region X do not carry a "province of
  // the Philippines" entry in BigDataCloud — map them to their geographic
  // province so sites like OJT (Iligan) or CDO never fall back to Unknown.
  const cityNames = admin.map((a) => (a.name || "").toLowerCase());
  if (cityNames.some((n) => n === "iligan" || n === "iligan city")) {
    return "Lanao del Norte";
  }
  if (cityNames.some((n) => n === "cagayan de oro" || n === "cagayan de oro city")) {
    return "Misamis Oriental";
  }

  // Never fall back to country name — "Philippines" is not a province badge.
  return null;
}

function geoCacheKey(lat: number, lng: number): string {
  return `geo:province:${lat.toFixed(4)},${lng.toFixed(4)}`;
}

/**
 * Reverse-geocode site coordinates → province label.
 * Cached in memory + disk so restarts do not re-call the external API.
 * Returns null when coordinates are missing or lookup fails.
 */
export async function reverseGeocodeProvince(
  latitude: number | null | undefined,
  longitude: number | null | undefined
): Promise<string | null> {
  if (
    latitude == null ||
    longitude == null ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude)
  ) {
    return null;
  }

  const key = geoCacheKey(latitude, longitude);

  const mem = cacheGet<string | null>(key);
  if (mem !== undefined) return mem;

  const disk = diskGet<string | null>(key);
  if (disk !== undefined) {
    cacheSet(key, disk, TTL_PROVINCE_MS);
    // Backfill Supabase from a warm local disk cache so Netlify can read it.
    if (disk) geoDbSet(key, disk);
    return disk;
  }

  // Durable Supabase layer — survives Netlify cold starts where disk fails.
  const db = await geoDbGet<string>(key);
  if (db !== undefined) {
    cacheSet(key, db, TTL_PROVINCE_MS);
    diskSet(key, db);
    return db;
  }

  try {
    const url =
      `https://api.bigdatacloud.net/data/reverse-geocode-client` +
      `?latitude=${encodeURIComponent(String(latitude))}` +
      `&longitude=${encodeURIComponent(String(longitude))}` +
      `&localityLanguage=en`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`geocode HTTP ${res.status}`);
    const data = (await res.json()) as BigDataCloudResponse;
    const province = extractProvince(data);
    if (province) {
      cacheSet(key, province, TTL_PROVINCE_MS);
      diskSet(key, province);
      geoDbSet(key, province);
      return province;
    }
    // HTTP OK but no province field — retry later; never disk-cache null.
    cacheSet(key, null, TTL_NEGATIVE_MS);
    return null;
  } catch {
    // Negative-cache briefly so a down geocoder does not hammer on every poll.
    cacheSet(key, null, TTL_NEGATIVE_MS);
    return null;
  }
}

interface SiteGeo {
  latitude: number;
  longitude: number;
}

/** Rough Philippines bounding box — reject foreign Nominatim hits. */
function inPh(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= 4 &&
    lat <= 22 &&
    lng >= 116 &&
    lng <= 127
  );
}

/**
 * Plausible site coordinates: finite and inside the Philippines.
 * Rejects bogus values Ruijie occasionally serves — (0,0), swapped
 * lat/lng (lng ≈ 124 lands outside the box) — so they fall through to
 * a better source instead of pinning the site in the ocean.
 */
export function isValidSiteGeo(
  latitude: number | null | undefined,
  longitude: number | null | undefined
): boolean {
  return (
    latitude != null && longitude != null && inPh(latitude, longitude)
  );
}

/**
 * Build place-name search queries from a Ruijie site label.
 * Strips org/facility noise, keeps a province hint from the prefix, and
 * prefers municipality tokens so Nominatim hits on query #1 when possible.
 */
const FACILITY_NOISE =
  /\b(HALL|HOSPITAL|HOSP|HOS|COLLEGE|SCHOOL|PARK|SHC|RHU|CAPITOL|PROV|PROVINCIAL|MUN|MUNICIPAL|CITY|BRGY|BARANGAY|PUBLIC|PRIVATE|CENTER|CENTRE|TERMINAL|MARKET|MKT|COVERED|COURT|GYM|STADIUM|FALLS|SPRING|POOL|RUINS|CHURCH|WING|BUILDING|BLDG|ADMIN|LIBRARY|TRAINING|TESDA|AIRPORT|ARRIVAL|DEPARTURE|PAROLA|ISLAND|PORT|VIEW|DECK|DIAGNOSTIC|MEDICAL|MED|HEALTH|HEALT|UNIT|SITE|NODE|DATA|STO|NIÑO|NINO|COLD|SUPER|BUSINESS|RURAL|GENERAL|GEN|OLD|NEW|WHITE|SUNKEN|ARDENT|FREEDOM|OWAKAN|AQUINO|NINOY|CONVENTION|PLAZA|HOTEL|ANNEX|TRADE|TRIBAL|SCH|NHS|CES|CS|ES|IS|HS|IBT|DTC)\b/gi;

const PROVINCE_HINTS: Array<{
  re: RegExp;
  /** Query suffix (omit for bbox-only validation). */
  province?: string;
  /** Optional region suffix for bbox-only hints. */
  region?: string;
  bbox: [number, number, number, number];
}> = [
  // rough PH province boxes: [minLat, minLng, maxLat, maxLng]
  // Match after normalizing `_` → space (underscore is a word char, so \b fails on FOO_BAR).
  { re: /^BUKIDNON\b/i, province: "Bukidnon", bbox: [7.3, 123.8, 8.8, 125.7] },
  {
    re: /\bMIS\s*(OCC|OC)\b/i,
    province: "Misamis Occidental",
    bbox: [7.9, 123.3, 8.8, 124.5],
  },
  {
    re: /\bMIS\s*OR\b/i,
    province: "Misamis Oriental",
    bbox: [8.1, 124.2, 9.2, 125.3],
  },
  // PFIAPSC sites are Camiguin provincial projects.
  { re: /^PFIAPSC\b/i, province: "Camiguin", bbox: [9.0, 124.4, 9.4, 125.1] },
  // PICS / DICT shared sites span Region X (Northern Mindanao).
  {
    re: /^(DICT|PICS)[\s_-]*(PICS|MUN[\s_-]*B)\b/i,
    bbox: [7.3, 123.3, 9.5, 125.6],
    region: "Northern Mindanao",
  },
  {
    re: /^DICT[\s_-]*PHASE/i,
    bbox: [7.3, 123.5, 9.5, 125.5],
    /** Query scope for ambiguous tokens (Magsaysay, etc.). */
    region: "Northern Mindanao",
  },
  // Poona Piagapo (Lanao del Norte). The bare token "Poona" fuzzy-matches
  // "Poon-a-Bayabao" in Lanao del Sur (~25 km off) — tight municipal bbox
  // rejects it; verified centroid 8.1329, 124.1178.
  {
    re: /\bPOONA\b/i,
    province: "Lanao del Norte",
    bbox: [7.95, 123.9, 8.35, 124.45],
  },
];

/**
 * Deterministic Region 10 (Northern Mindanao) province lookup by site name
 * (and optional coordinates). Resolves shared sites whose Ruijie API denies
 * group geo, HUCs like Iligan/CDO, and sites waiting on Nominatim rate limits.
 */
export function inferRegion10Province(
  name: string,
  latitude?: number | null,
  longitude?: number | null
): string | null {
  const s = name.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().toUpperCase();

  // 1. Explicit province prefixes / tokens
  if (/^BUKIDNON\b/.test(s)) return "Bukidnon";
  if (/^(PFIAPSC|CAMIGUIN)\b|\bCAMIGUIN\b/.test(s)) return "Camiguin";
  if (/\bMIS\s*OR\b|\bMISAMIS\s+ORIENTAL\b/.test(s)) return "Misamis Oriental";
  if (/\bMIS\s*(OCC|OC)\b|\bMISAMIS\s+OCCIDENTAL\b/.test(s)) {
    return "Misamis Occidental";
  }
  if (/\bLANAO\s+DEL\s+NORTE\b/.test(s)) return "Lanao del Norte";

  // 2. Prefix-disambiguated names (municipalities that exist in 2+ Region X provinces)
  if (/^(DICT|PICS)\s+PICS\s+(TAGOLOAN|MAGSAYSAY|KAUSWAGAN)\b/.test(s)) {
    return "Lanao del Norte";
  }
  if (/^DICT\s+PHASE\s*\d+\s+KAUSWAGAN\b/.test(s)) return "Lanao del Norte";
  if (/^PICS\s+MUN\s+B\s+KAUSWAGAN\b/.test(s)) return "Misamis Oriental";
  if (/^DICT\s+PHASE\s*\d+\s+(TAGOLOAN|MAGSAYSAY)\b/.test(s)) {
    return "Misamis Oriental";
  }

  // 3. Unique Region X municipalities, cities, barangays, and known public sites
  if (
    /\b(GUINSILIBAN|MAHINOG|TUPSAN|MAMBAJAO|YUMBING|LAWIGAN|BURA|CATARMAN|SAGAY)\b/.test(
      s
    )
  ) {
    return "Camiguin";
  }

  if (
    /\b(MAIGO|TUBOD|MARANDING|LALA|BALO\s*I|BALOI|LINAMON|MCC|TEOFILA|KAPATAGAN|BACOLOD|BAROY|KOLAMBUGAN|MATUNGAO|MUNAI|NUNUNGAN|PANTAORAGAT|PANTAO\s+RAGAT|PANTAR|POONA|SALVADOR|SAPAD|SND|SULTAN\s+NAGA\s+DIMAPORO|TANKAL|TANGCAL|ACELO|ACERO|EFEMHS|ICNHS|TOMAS\s+CABILI|SUAREZ|FISHERIES|PALAO|MARIA\s+CRISTINA|ILIGAN)\b/.test(
      s
    )
  ) {
    return "Lanao del Norte";
  }

  if (
    /\b(TALAKAG|ALAE|MANOLO\s+FORTICH|LIBONA|CASISANG|VALENCIA|MINDANAO\s+TRIBAL|DON\s+CARLOS|MARAMAG|CMU|SUMILAO|ANAHAWON|MALAYBALAY|BAUNGON|CABANGLASAN|DAMULOG|DANGCAGAN|IMPASUG|KADINGILAN|KALILANGAN|KIBAWE|KITAOTAO|LANTAPAN|MALITBOG|PANGANTUCAN|QUEZON|SAN\s+FERNANDO)\b/.test(
      s
    )
  ) {
    return "Bukidnon";
  }

  if (
    /\b(MALORO|TANGUB|CLARIN|TUDELA|SINACABAN|PANAON|ALORAN|SIBUGON|CALAMBA|OZAMIS|OZAMIZ|LAO\s*MCGH|OROQUIETA|OROQUITA|BALIANGAO|BONIFACIO|CONCEPCION|DON\s+VIC|DON\s+VICTORIANO|JIMENEZ|LOPEZ\s+JAENA|PLARIDEL|SAPANG\s+DALAGA)\b/.test(
      s
    )
  ) {
    return "Misamis Occidental";
  }

  if (
    /\b(WEST\s+CITY|BULUA|PEDRO\s*O|BALULANG|MACANHAN|UPPER\s+CARMEN|BAYABAS|BONBON|SAN\s+JUAN|MAGALLANES|PALAEZ|PELAEZ|GINGOOG|MANUEL\s+LUGOD|RESTITUTO|BRGY\s*18|ALUBIJID|OPOL|EL\s*SAL|EL\s+SALVADOR|KALABAYLABAY|TAGOLOAN|ST\.?\s*PAUL|CDO|CAMP\s+EVA|CAGAYAN\s+DE\s+ORO|NATUMOLAN|MOHON|VILLANUEVA|IMELDA|JASAAN|LUZ\s*BANZON|JAMPASON|SALAY|SUGBONGCOGON|BALINGOAN|TALISAYAN|TAGBOCBOC|CABUBUHAN|CABANTIAN|BALINGASAG|BINUANGAN|CLAVERIA|GITAGUM|INITAO|KINOGUITAN|LAGONGLONG|LAGUINDINGAN|LIBERTAD|LUGAIT|MANTICAO|MEDINA|NAAWAN)\b/.test(
      s
    )
  ) {
    return "Misamis Oriental";
  }

  // 4. Coordinate-based HUC fallback inside Region X (e.g. "OJT" in Iligan City)
  if (
    latitude != null &&
    longitude != null &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude)
  ) {
    if (latitude >= 8.15 && latitude <= 8.32 && longitude >= 124.15 && longitude <= 124.35) {
      return "Lanao del Norte";
    }
    if (latitude >= 8.38 && latitude <= 8.56 && longitude >= 124.55 && longitude <= 124.75) {
      return "Misamis Oriental";
    }
  }

  return null;
}

const REGION10_PLACE_COORDS: Array<{ re: RegExp; latitude: number; longitude: number }> = [
  // Camiguin
  { re: /\b(MAMBAJAO|YUMBING|TUPSAN)\b/, latitude: 9.2506, longitude: 124.7219 },
  { re: /\b(CATARMAN|LAWIGAN|BURA)\b/, latitude: 9.1264, longitude: 124.6756 },
  { re: /\bGUINSILIBAN\b/, latitude: 9.0975, longitude: 124.7850 },
  { re: /\bMAHINOG\b/, latitude: 9.1547, longitude: 124.7878 },
  { re: /\bSAGAY\b/, latitude: 9.1044, longitude: 124.7272 },
  // Lanao del Norte & Iligan City
  { re: /\b(ILIGAN|ICNHS|EFEMHS|ACELO|ACERO|TOMAS\s+CABILI|SUAREZ|FISHERIES|PALAO|MARIA\s+CRISTINA)\b/, latitude: 8.2280, longitude: 124.2452 },
  { re: /\b(TUBOD|MCC|TEOFILA)\b/, latitude: 8.0539, longitude: 123.7908 },
  { re: /\b(MARANDING|LALA)\b/, latitude: 7.9717, longitude: 123.7517 },
  { re: /\bBALO\s*I\b|\bBALOI\b/, latitude: 8.1172, longitude: 124.2156 },
  { re: /\bLINAMON\b/, latitude: 8.1856, longitude: 124.1628 },
  { re: /\bKAPATAGAN\b/, latitude: 7.9014, longitude: 123.7717 },
  { re: /\bMAIGO\b/, latitude: 8.1586, longitude: 123.9561 },
  { re: /\bBACOLOD\b/, latitude: 8.1825, longitude: 124.0275 },
  { re: /\bBAROY\b/, latitude: 8.0211, longitude: 123.7889 },
  { re: /\bKOLAMBUGAN\b/, latitude: 8.1167, longitude: 123.9000 },
  { re: /\bMATUNGAO\b/, latitude: 8.1286, longitude: 124.1561 },
  { re: /\bMUNAI\b/, latitude: 7.9917, longitude: 124.0417 },
  { re: /\bNUNUNGAN\b/, latitude: 7.8139, longitude: 123.9556 },
  { re: /\bPANTAORAGAT\b|\bPANTAO\s+RAGAT\b/, latitude: 8.0231, longitude: 124.1753 },
  { re: /\bPANTAR\b/, latitude: 8.0558, longitude: 124.2450 },
  { re: /\bPOONA\b/, latitude: 8.1329, longitude: 124.1178 },
  { re: /\bSALVADOR\b/, latitude: 7.9014, longitude: 123.8542 },
  { re: /\bSAPAD\b/, latitude: 7.8458, longitude: 123.8365 },
  { re: /\b(SND|SULTAN\s+NAGA\s+DIMAPORO)\b/, latitude: 7.7949, longitude: 123.7187 },
  { re: /\b(TANKAL|TANGCAL)\b/, latitude: 7.9347, longitude: 124.0108 },
  { re: /^(DICT|PICS)\s+PICS\s+TAGOLOAN\b/, latitude: 8.1167, longitude: 124.2833 },
  { re: /^(DICT|PICS)\s+PICS\s+MAGSAYSAY\b/, latitude: 8.0408, longitude: 123.9306 },
  { re: /^(DICT|PICS)\s+PICS\s+KAUSWAGAN\b|^DICT\s+PHASE\s*\d+\s+KAUSWAGAN\b/, latitude: 8.1917, longitude: 124.0889 },
  // Misamis Oriental & Cagayan de Oro & Gingoog
  { re: /\b(GINGOOG|SAN\s+JUAN|MAGALLANES|PALAEZ|PELAEZ|MANUEL\s+LUGOD|RESTITUTO|BRGY\s*18)\b/, latitude: 8.8210, longitude: 125.1003 },
  { re: /\b(CDO|CAMP\s+EVA|CAGAYAN\s+DE\s+ORO|WEST\s+CITY|BULUA|PEDRO\s*O|BALULANG|MACANHAN|UPPER\s+CARMEN|BAYABAS|BONBON|PICS\s+MUN\s+B\s+KAUSWAGAN)\b/, latitude: 8.4542, longitude: 124.6319 },
  { re: /\b(EL\s*SAL|EL\s+SALVADOR|KALABAYLABAY)\b/, latitude: 8.5628, longitude: 124.5228 },
  { re: /\bALUBIJID\b/, latitude: 8.5692, longitude: 124.4744 },
  { re: /\bOPOL\b/, latitude: 8.5231, longitude: 124.5722 },
  { re: /\b(TAGOLOAN|NATUMOLAN|MOHON|ST\.?\s*PAUL)\b/, latitude: 8.5389, longitude: 124.7528 },
  { re: /\b(VILLANUEVA|IMELDA)\b/, latitude: 8.5872, longitude: 124.7753 },
  { re: /\b(JASAAN|LUZ\s*BANZON|JAMPASON)\b/, latitude: 8.6531, longitude: 124.7564 },
  { re: /\bSALAY\b/, latitude: 8.8597, longitude: 124.7911 },
  { re: /\bSUGBONGCOGON\b/, latitude: 8.9486, longitude: 124.7875 },
  { re: /\bBALINGOAN\b/, latitude: 8.9994, longitude: 124.8469 },
  { re: /\b(TALISAYAN|TAGBOCBOC)\b/, latitude: 9.0006, longitude: 124.8819 },
  { re: /\b(MAGSAYSAY|CABUBUHAN|CABANTIAN)\b/, latitude: 9.0197, longitude: 125.1844 },
  // Bukidnon
  { re: /\b(MALAYBALAY|CASISANG)\b/, latitude: 8.1575, longitude: 125.1278 },
  { re: /\bVALENCIA\b/, latitude: 7.9064, longitude: 125.0942 },
  { re: /\b(MARAMAG|CMU|ANAHAWON|MINDANAO\s+TRIBAL)\b/, latitude: 7.7636, longitude: 125.0056 },
  { re: /\b(MANOLO\s+FORTICH|ALAE)\b/, latitude: 8.3683, longitude: 124.8650 },
  { re: /\bDON\s+CARLOS\b/, latitude: 7.6808, longitude: 124.9964 },
  { re: /\bTALAKAG\b/, latitude: 8.2347, longitude: 124.6022 },
  { re: /\bLIBONA\b/, latitude: 8.3372, longitude: 124.7375 },
  { re: /\bSUMILAO\b/, latitude: 8.2886, longitude: 124.9483 },
  // Misamis Occidental
  { re: /\b(OZAMIS|OZAMIZ|LAO\s*MCGH)\b/, latitude: 8.1483, longitude: 123.8406 },
  { re: /\b(OROQUIETA|OROQUITA)\b/, latitude: 8.4856, longitude: 123.8047 },
  { re: /\b(TANGUB|MALORO)\b/, latitude: 8.0628, longitude: 123.7497 },
  { re: /\bALORAN\b/, latitude: 8.4167, longitude: 123.8167 },
  { re: /\bCALAMBA\b/, latitude: 8.5567, longitude: 123.6431 },
  { re: /\bCLARIN\b/, latitude: 8.2039, longitude: 123.8586 },
  { re: /\b(LOPEZ\s+JAENA|SIBUGON)\b/, latitude: 8.5500, longitude: 123.7667 },
  { re: /\bPANAON\b/, latitude: 8.3611, longitude: 123.8431 },
  { re: /\bSINACABAN\b/, latitude: 8.2833, longitude: 123.8333 },
  { re: /\bTUDELA\b/, latitude: 8.2439, longitude: 123.8453 },
];

const REGION10_PROVINCE_CENTROIDS: Record<string, { latitude: number; longitude: number }> = {
  Bukidnon: { latitude: 8.0515, longitude: 125.0938 },
  Camiguin: { latitude: 9.1732, longitude: 124.7299 },
  "Lanao del Norte": { latitude: 8.0405, longitude: 124.0176 },
  "Misamis Occidental": { latitude: 8.3375, longitude: 123.7495 },
  "Misamis Oriental": { latitude: 8.5046, longitude: 124.6220 },
};

/**
 * Instant Region 10 municipality/province coordinates for sites whose Ruijie
 * API lacks lat/lng and whose Nominatim lookup hasn't finished yet.
 */
export function fallbackRegion10Coords(siteName: string): SiteGeo | null {
  const s = siteName.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().toUpperCase();
  for (const entry of REGION10_PLACE_COORDS) {
    if (entry.re.test(s)) {
      return { latitude: entry.latitude, longitude: entry.longitude };
    }
  }
  const prov = inferRegion10Province(siteName);
  if (prov && REGION10_PROVINCE_CENTROIDS[prov]) {
    return REGION10_PROVINCE_CENTROIDS[prov];
  }
  return null;
}

const PROVINCE_BBOXES: Record<string, [number, number, number, number]> = {
  Camiguin: [9.0, 124.5, 9.35, 124.9],
  Bukidnon: [7.3, 124.4, 8.7, 125.5],
  "Lanao del Norte": [7.6, 123.6, 8.45, 124.4],
  "Misamis Occidental": [7.95, 123.4, 8.75, 123.95],
  "Misamis Oriental": [8.25, 124.2, 9.1, 125.25],
};

export function isValidGeoForSite(
  siteName: string,
  latitude: number | null | undefined,
  longitude: number | null | undefined
): boolean {
  if (!isValidSiteGeo(latitude, longitude)) return false;
  const lat = latitude as number;
  const lng = longitude as number;
  const inferred = inferRegion10Province(siteName);
  if (inferred && PROVINCE_BBOXES[inferred]) {
    if (!inBbox(lat, lng, PROVINCE_BBOXES[inferred])) return false;
  }
  const hint = provinceHintFor(siteName);
  if (hint && !inBbox(lat, lng, hint.bbox)) return false;
  return true;
}

export function provinceHintFor(name: string): {
  province?: string;
  region?: string;
  bbox: [number, number, number, number];
} | null {
  const normalized = name.replace(/_/g, " ");
  for (const h of PROVINCE_HINTS) {
    if (h.re.test(normalized)) {
      return { province: h.province, region: h.region, bbox: h.bbox };
    }
  }
  return null;
}

function inBbox(
  lat: number,
  lng: number,
  bbox: [number, number, number, number]
): boolean {
  return lat >= bbox[0] && lng >= bbox[1] && lat <= bbox[2] && lng <= bbox[3];
}

export function siteNameQueries(name: string): string[] {
  const hint = provinceHintFor(name);
  const inferredProv = inferRegion10Province(name);
  let s = name
    .replace(/_/g, " ")
    // Common label typos / abbreviations in shared DICT / PICS sites.
    .replace(/\bOROQUITA\b/gi, "Oroquieta")
    .replace(/\bOZAMIS\b/gi, "Ozamiz")
    .replace(/\bS\.?\s*M\.?\s*LAO\b/gi, "Sagay")
    .replace(/\bMCGH\b/gi, "Memorial Hospital")
    .replace(/\bCDO\b/gi, "Cagayan de Oro")
    .replace(/\bEL\s*SAL\b/gi, "El Salvador")
    .replace(/\bS\.\s*PAUL\b/gi, "Saint Paul")
    .replace(/\bJAMPASON\s*\.?\s*ES\b/gi, "Jampason")
    .replace(/\bSND\b/gi, "Sultan Naga Dimaporo")
    .replace(/\bTANKAL\b/gi, "Tangcal")
    .replace(/\bPANTAORAGAT\b/gi, "Pantao Ragat")
    .replace(/\bPOONA\b/gi, "Poona Piagapo")
    .replace(/\bMARANDING\b/gi, "Lala")
    .replace(/\bMCC\b/gi, "Tubod")
    .replace(/\bTEOFILA\b[\s\S]*$/i, "Tubod")
    .replace(/\b(EFEMHS|ICNHS|ACELO|TOMAS\s+CABILI|SUAREZ|FISHERIES|PALAO|MARIA\s+CRISTINA)\b/gi, "Iligan City")
    .replace(/\b(WEST\s+CITY|PEDRO\s*O\.?\s*NR|UPPER\s+CARMEN|MACANHAN|BALULANG|BULUA|BAYABAS|BONBON)\b/gi, "Cagayan de Oro")
    .replace(/\b(SAN\s+JUAN|MAGALLANES|DOÑA\s*J\.?\s*PALAEZ|DON\s+MANUEL\s+LUGOD|DON\s+RESTITUTO|BRGY\s*18|IBT)\b/gi, "Gingoog")
    .replace(/\bMINDANAO\s+TRIBAL\b/gi, "Maramag")
    .replace(/\bCMU\b/gi, "Maramag")
    .replace(/\bALAE\b/gi, "Manolo Fortich")
    .replace(/\bCASISANG\b/gi, "Malaybalay")
    .replace(/\bANAHAWON\b/gi, "Maramag")
    .replace(/\bSIBUGON\b/gi, "Lopez Jaena")
    .replace(/\bMALORO\b/gi, "Tangub")
    .replace(/\bYUMBING|TUPSAN\b/gi, "Mambajao")
    .replace(/\bLAWIGAN[\s-]*BURA\b/gi, "Catarman");

  // Drop org / phase / province-prefix tokens — keep the place core.
  s = s
    .replace(/\bDICT\b/gi, " ")
    .replace(/\bPHASE\s*\d+\b/gi, " ")
    .replace(/\bPFIAPSC\b/gi, " ")
    .replace(/\bBUKIDNON\b/gi, " ")
    .replace(/\bMIS\s*(OCC|OC|OR)\b/gi, " ")
    .replace(/\bPICS\b/gi, " ")
    .replace(/\bMUN\s*B\b/gi, " ")
    .replace(/\bB\b/gi, " ")
    .replace(/\bUSTP\b/gi, " ")
    .replace(/\bPOL\b[\s\S]*$/i, " ")
    .replace(/\bCOLL\b[\s\S]*$/i, " ")
    .replace(/\bT\.?C\.?\b/gi, " ")
    .replace(/\bDON\s*VIC\b/gi, "Don Victoriano")
    .replace(/\bDIS\b/gi, " ")
    .replace(/\b\.ES\b/gi, " ")
    .replace(/\.$/, "")
    .replace(FACILITY_NOISE, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Tokens that are never a place (facility fragments, org leftovers).
  const JUNK = new Set([
    "puv","st","paul","saint","the","of","and","new","old","ii","iii",
    "floor","wing","phase","phase3","camp","eva","imelda",
    "mohon","tcd","jampason","es","vic","don","b","nr","o","j","c","q",
  ]);
  let tokens = s
    .split(" ")
    .map((t) => t.replace(/[^\p{L}\p{N}.'-]+/gu, ""))
    .filter((t) => t.length > 1 && !/^\d+$/.test(t) && !JUNK.has(t.toLowerCase()));

  // Prefer the leading municipality token when it looks like a place
  // (e.g. OZAMIS_S.M LAO → Ozamiz first, not "Sagay Memorial Hospital").
  const leadingPlace = /^(Ozamiz|Cagayan de Oro|El Salvador|Tagoloan|Villanueva|Jasaan|Magsaysay|Mambajao|Oroquieta|Plaridel|Tudela|Concepcion|Jimenez|Aloran|Calamba|Don Victoriano|Yumbing|Sagay|Balingasag|Gingoog|Iligan City|Tubod|Maramag|Malaybalay|Manolo Fortich|Lopez Jaena|Tangub|Catarman)/i;
  const lead = tokens.find((t) => leadingPlace.test(t));
  if (lead) tokens = [lead, ...tokens.filter((t) => t !== lead)];

  const scope =
    inferredProv || hint?.province || hint?.region;

  if (tokens.length === 0) {
    if (scope) return [`${scope}, Philippines`];
    return [];
  }

  const out: string[] = [];
  const push = (phrase: string) => {
    const base = phrase.trim();
    if (!base) return;
    if (scope) {
      const scoped = `${base}, ${scope}, Philippines`;
      if (!out.includes(scoped)) out.push(scoped);
    }
    const q = `${base}, Philippines`;
    if (!out.includes(q)) out.push(q);
  };

  // Municipality / place first, then trailing windows.
  if (tokens.length > 1) push(tokens.join(" "));
  for (const len of [2, 3]) {
    if (tokens.length >= len) push(tokens.slice(-len).join(" "));
  }
  push(tokens[0]);
  push(tokens[tokens.length - 1]);

  // Province/region centroid early enough to fit in the 4-attempt budget.
  if (scope) {
    const q = `${scope}, Philippines`;
    if (!out.includes(q)) out.push(q);
    const idx = out.indexOf(q);
    if (idx > 3) {
      out.splice(idx, 1);
      out.splice(3, 0, q);
    }
  }

  return out.slice(0, 4);
}

/** Hard cap on Nominatim retries per site (each costs ≥1s rate-limit wait). */
const GEOCODE_MAX_ATTEMPTS = 4;
const GEOCODE_MIN_INTERVAL_MS = 1000;
const GEOCODE_FETCH_TIMEOUT_MS = 4000;
/** Stop trying this site after this long — leave uncached so next sync can retry. */
const GEOCODE_SITE_BUDGET_MS = 6000;

/**
 * Forward-geocode a site label when Ruijie has no coords (shared from an
 * external tenant we cannot read). Cached per groupId.
 */
export async function geocodeSiteName(
  siteName: string,
  groupId: number
): Promise<SiteGeo | null> {
  const key = `geo:site-name:${groupId}`;

  // Cached coordinates were trusted blindly for up to a year — an older
  // query pass ("underscore era") wrote out-of-bbox hits that then fed the
  // wrong province to every offline site. Re-validate each hit against the
  // PH box, province bbox, and name hint's bbox and purge anything invalid.
  const invalidHit = (v: SiteGeo | null): v is SiteGeo =>
    v != null && !isValidGeoForSite(siteName, v.latitude, v.longitude);

  const mem = cacheGet<SiteGeo | null>(key);
  if (mem !== undefined) {
    if (!invalidHit(mem)) return mem;
    cacheClear(key);
    diskDelete(key);
    geoDbDelete(key);
  } else {
    const disk = diskGet<SiteGeo | null>(key);
    if (disk !== undefined) {
      // A null on disk/db was written by the old "permanent-negative" code
      // (disk has no TTL, so it would block retries forever) — purge it and
      // re-geocode, same as scripts/warm-geocode.mjs does offline.
      if (disk !== null && !invalidHit(disk)) {
        cacheSet(key, disk, TTL_PROVINCE_MS);
        // Backfill Supabase from a warm local disk cache so Netlify can read it.
        geoDbSet(key, disk);
        return disk;
      }
      diskDelete(key);
      geoDbDelete(key);
    } else {
      // Durable Supabase layer — survives Netlify cold starts where disk fails.
      const db = await geoDbGet<SiteGeo>(key);
      if (db !== undefined) {
        if (db !== null && !invalidHit(db)) {
          cacheSet(key, db, TTL_PROVINCE_MS);
          diskSet(key, db);
          return db;
        }
        geoDbDelete(key);
      }
    }
  }

  const started = Date.now();
  let okResponses = 0;
  try {
    const queries = siteNameQueries(siteName).slice(0, GEOCODE_MAX_ATTEMPTS);
    for (let i = 0; i < queries.length; i++) {
      if (Date.now() - started > GEOCODE_SITE_BUDGET_MS) break;
      if (i > 0) {
        // Nominatim usage policy: max 1 request/second.
        await new Promise((r) => setTimeout(r, GEOCODE_MIN_INTERVAL_MS));
      }
      if (Date.now() - started > GEOCODE_SITE_BUDGET_MS) break;
      const url =
        `https://nominatim.openstreetmap.org/search` +
        `?format=jsonv2&limit=1&countrycodes=ph&q=${encodeURIComponent(queries[i])}`;
      const res = await fetch(url, {
        headers: { "User-Agent": "monitoring-app/1.0 (site geocode)" },
        signal: AbortSignal.timeout(GEOCODE_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        // 403/429/etc — transient; short negative-cache, do not touch disk.
        cacheSet(key, null, TTL_NEGATIVE_MS);
        return null;
      }
      okResponses++;
      const rows = (await res.json()) as Array<{ lat: string; lon: string }>;
      const hit = rows[0];
      if (!hit) continue;
      const latitude = Number(hit.lat);
      const longitude = Number(hit.lon);
      if (!isValidGeoForSite(siteName, latitude, longitude)) continue;
      // Known province prefix — reject far-away Nominatim collisions
      // (e.g. "Old Church Ruins" matching Batangas instead of Camiguin).
      const result: SiteGeo = { latitude, longitude };
      cacheSet(key, result, TTL_PROVINCE_MS);
      diskSet(key, result);
      geoDbSet(key, result);
      return result;
    }

    // Budget cut the pass short — leave uncached so the next sync retries.
    if (Date.now() - started > GEOCODE_SITE_BUDGET_MS) {
      return null;
    }

    // Every completed query was HTTP 200 with no PH hit — the place name did
    // not resolve under the rules as they stand. Cache the miss for a week in
    // memory ONLY (disk/Supabase nulls never expire and would make this
    // permanent again) so a later pass with improved queries can retry.
    if (okResponses > 0) {
      cacheSet(key, null, TTL_GEOCODE_MISS_MS);
      return null;
    }

    // No successful responses (network-only failures) — retry next sync.
    cacheSet(key, null, TTL_NEGATIVE_MS);
    return null;
  } catch {
    // Transient network/timeout — short negative-cache only (retry next sync).
    cacheSet(key, null, TTL_NEGATIVE_MS);
    return null;
  }
}
