import { jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/** Normalized book metadata returned by an ISBN lookup. Public data only. */
export type CachedBookMetadata = {
  isbn13: string;
  title: string;
  subtitle: string | null;
  authors: string[];
  description: string | null;
  coverUrl: string | null;
  /** A cover of the same work that may be another printing, used only when this edition has none worth showing. */
  fallbackCoverUrl?: string | null;
  /** The catalogue's own subject headings, which say what kind of book it is. */
  categories?: string[];
  publisher: string | null;
  publishedYear: number | null;
  pageCount: number | null;
  /** Open Library's series, when it has one. Absent from answers cached before series were read. */
  series?: string | null;
  seriesNumber?: number | null;
  source: "openlibrary" | "google_books";
};

/** Shared across teachers: it holds only public book metadata, never teacher data. */
export const isbnLookupCache = pgTable("isbn_lookup_cache", {
  isbn13: text("isbn13").primaryKey(),
  /** Null records a lookup that found nothing. */
  payload: jsonb("payload").$type<CachedBookMetadata | null>(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
});
