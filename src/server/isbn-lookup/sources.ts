import { APP_NAME } from "@/lib/brand";
import { type ParsedSeries, parseSeries } from "@/lib/series";
import type { CachedBookMetadata } from "@/db/schema/isbn-cache";

export type BookMetadata = CachedBookMetadata;
export type Fetch = typeof fetch;

const TIMEOUT_MS = 5000;

/** Thrown when a source can't be reached, so the result isn't cached as "not found". */
export class LookupUnavailableError extends Error {}

function userAgent() {
  const contact = process.env.OPENLIBRARY_CONTACT;
  return `${APP_NAME.replace(/\s+/g, "")}/0.1${contact ? ` (${contact})` : ""}`;
}

async function getJson(fetchFn: Fetch, url: string): Promise<unknown | null> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      headers: { Accept: "application/json", "User-Agent": userAgent() },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (error) {
    throw new LookupUnavailableError(`Request failed: ${(error as Error).message}`);
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new LookupUnavailableError(`HTTP ${response.status} from ${new URL(url).host}`);
  return response.json();
}

function text(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (value && typeof value === "object" && "value" in value && typeof value.value === "string") {
    return value.value.trim() || null;
  }
  return null;
}

function year(value: unknown): number | null {
  if (typeof value === "number" && value > 1000 && value < 3000) return value;
  const match = typeof value === "string" ? value.match(/\b(1[5-9]\d\d|20\d\d)\b/) : null;
  return match ? Number(match[1]) : null;
}

/** A few of a record's subject headings, as plain words. */
function subjectNames(subjects: unknown): string[] {
  if (!Array.isArray(subjects)) return [];
  return subjects
    .map((subject) => (typeof subject === "string" ? subject : text((subject as { name?: unknown })?.name)))
    .filter((name): name is string => Boolean(name))
    .slice(0, 8);
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

type OpenLibraryEdition = {
  title?: string;
  subtitle?: string;
  authors?: { key: string }[];
  publishers?: string[];
  publish_date?: string;
  number_of_pages?: number;
  covers?: number[];
  description?: string | { value: string };
  /** Catalogue series statements, such as "The 39 clues ; bk. 1". */
  series?: string[];
  subjects?: (string | { name?: string })[];
};

type OpenLibrarySearch = {
  docs?: {
    title?: string;
    subtitle?: string;
    author_name?: string[];
    cover_i?: number;
    first_publish_year?: number;
    number_of_pages_median?: number;
    publisher?: string[];
  }[];
};

export async function fetchOpenLibrary(isbn13: string, fetchFn: Fetch = fetch): Promise<BookMetadata | null> {
  const fields = "key,title,subtitle,author_name,cover_i,first_publish_year,number_of_pages_median,publisher";
  const [edition, search] = (await Promise.all([
    getJson(fetchFn, `https://openlibrary.org/isbn/${isbn13}.json`),
    getJson(fetchFn, `https://openlibrary.org/search.json?isbn=${isbn13}&fields=${fields}&limit=1`),
  ])) as [OpenLibraryEdition | null, OpenLibrarySearch | null];

  const doc = search?.docs?.[0];
  const title = text(edition?.title) ?? text(doc?.title);
  if (!title) return null;

  let authors = (doc?.author_name ?? []).map((name) => name.trim()).filter(Boolean);
  if (authors.length === 0 && edition?.authors?.length) {
    const records = await Promise.all(
      edition.authors.slice(0, 3).map((author) => getJson(fetchFn, `https://openlibrary.org${author.key}.json`).catch(() => null)),
    );
    authors = records.map((record) => text((record as { name?: string } | null)?.name)).filter((name): name is string => Boolean(name));
  }

  // The edition's own cover. The search record's is the work's, whichever printing a librarian
  // chose for it, and showed a Spanish Thief Lord on an English book, so it is only a fallback.
  const coverId = edition?.covers?.find((id) => id > 0);
  const workCoverId = doc?.cover_i && doc.cover_i !== coverId ? doc.cover_i : null;
  const series = (edition?.series ?? []).map((statement) => parseSeries(statement)).find(Boolean) ?? null;
  return {
    isbn13,
    title,
    subtitle: text(edition?.subtitle) ?? text(doc?.subtitle),
    authors: authors.slice(0, 5),
    description: text(edition?.description),
    coverUrl: coverId ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg` : null,
    fallbackCoverUrl: workCoverId ? `https://covers.openlibrary.org/b/id/${workCoverId}-L.jpg` : null,
    categories: subjectNames(edition?.subjects),
    publisher: text(edition?.publishers?.[0]) ?? text(doc?.publisher?.[0]),
    // Edition dates are more reliable than the work's "first published" year.
    publishedYear: year(edition?.publish_date) ?? year(doc?.first_publish_year),
    pageCount: positiveInt(edition?.number_of_pages) ?? positiveInt(doc?.number_of_pages_median),
    series: series?.name ?? null,
    seriesNumber: series?.number ?? null,
    source: "openlibrary",
  };
}

/**
 * Only the series from an edition record, for finding series for books catalogued before
 * they were read. Null when the record has none; throws LookupUnavailableError when Open
 * Library can't be reached, so a book isn't taken to have no series because of an outage.
 */
export async function fetchOpenLibrarySeries(isbn13: string, fetchFn: Fetch = fetch): Promise<ParsedSeries | null> {
  const edition = (await getJson(fetchFn, `https://openlibrary.org/isbn/${isbn13}.json`)) as OpenLibraryEdition | null;
  return (edition?.series ?? []).map((statement) => parseSeries(statement)).find(Boolean) ?? null;
}

type GoogleBooksResponse = {
  items?: {
    volumeInfo?: {
      title?: string;
      subtitle?: string;
      authors?: string[];
      description?: string;
      publisher?: string;
      publishedDate?: string;
      pageCount?: number;
      categories?: string[];
      imageLinks?: { thumbnail?: string; smallThumbnail?: string };
    };
  }[];
};

export async function fetchGoogleBooks(isbn13: string, apiKey: string, fetchFn: Fetch = fetch): Promise<BookMetadata | null> {
  const data = (await getJson(
    fetchFn,
    `https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn13}&key=${encodeURIComponent(apiKey)}`,
  )) as GoogleBooksResponse | null;
  const info = data?.items?.[0]?.volumeInfo;
  const title = text(info?.title);
  if (!info || !title) return null;

  const thumbnail = info.imageLinks?.thumbnail ?? info.imageLinks?.smallThumbnail;
  return {
    isbn13,
    title,
    subtitle: text(info.subtitle),
    authors: (info.authors ?? []).slice(0, 5),
    description: text(info.description),
    coverUrl: thumbnail ? thumbnail.replace(/^http:/, "https:").replace("&edge=curl", "") : null,
    publisher: text(info.publisher),
    publishedYear: year(info.publishedDate),
    pageCount: positiveInt(info.pageCount),
    categories: subjectNames(info.categories),
    source: "google_books",
  };
}
