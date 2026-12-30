/**
 * What "Fix everything" may change, decided without a server so the review screen, the
 * apply step and the tests share one rule. Gemini and the catalogues only ever propose; this
 * is what keeps a confident wrong answer from turning a book into a different one.
 *
 * - A title or author list may be rewritten only into the same words or the same people.
 * - Every other field is only ever filled when it is blank. Nothing a teacher set is replaced.
 */
import type { TrackedField } from "./provenance";
import { looseSeriesKey, parseSeries } from "./series";

export type TidyBook = {
  id: string;
  isbn13: string | null;
  title: string;
  subtitle: string | null;
  authors: string[];
  description: string | null;
  coverUrl: string | null;
  publisher: string | null;
  publishedYear: number | null;
  pageCount: number | null;
  series: string | null;
  seriesNumber: number | null;
  readingLevel: string | null;
  tags: string[];
  genreId: string | null;
  /** Fields a teacher has set or cleared. Nothing here is filled or rewritten. */
  locked: TrackedField[];
};

/** The fields a tidy may fill when blank, beyond title, authors, series, genre and tags. */
export const FILLABLE = ["subtitle", "description", "coverUrl", "publisher", "publishedYear", "pageCount", "readingLevel"] as const;
export type Fillable = (typeof FILLABLE)[number];

/** A change to one book. Only the fields that would change are present. */
export type TidyPatch = {
  title?: string;
  authors?: string[];
  series?: { name: string; number: number | null };
  /** The sub-series a book wears now, when `series` is the larger series it belongs to (Megamorphs → Animorphs). */
  replacesSeries?: string;
  subtitle?: string;
  description?: string;
  /** A cover; empty to drop one that was no cover at all. */
  coverUrl?: string;
  /** The catalogue cover this one replaces. Only a cover still being shown that way is replaced. */
  replacesCover?: string;
  publisher?: string;
  publishedYear?: number;
  pageCount?: number;
  readingLevel?: string;
  tags?: string[];
  /** The name of one of the teacher's genres. */
  genre?: string;
};

/**
 * Where a suggested value came from, so the review can say so. "catalogue" is what a catalogue
 * records for the book's own ISBN, and is applied without asking. "search" is a catalogue
 * record found by title and author, which may be another printing, so it waits for a tick.
 */
export type TidySource = "catalogue" | "search" | "gemini";

/** A change a teacher is offered. */
export type TidySuggestion = {
  bookId: string;
  /** The book as it is now, for the review to show beside the change. */
  title: string;
  authors: string[];
  coverUrl: string | null;
  patch: TidyPatch;
  sources: Partial<Record<keyof TidyPatch, TidySource>>;
  /** False when anything in it is uncertain; those start unticked. */
  sure: boolean;
};

/** One book's answer from Gemini, before it is checked. */
export type GeminiAnswer = {
  title?: string | null;
  authors?: string[] | null;
  series?: string | null;
  seriesNumber?: number | null;
  /** For a book whose recorded series is part of a larger one the library already has: that larger series. */
  parentSeries?: string | null;
  description?: string | null;
  genre?: string | null;
  readingLevel?: string | null;
  tags?: string[] | null;
  sure?: boolean;
};

/** Catalogue details for the same book: by its ISBN, or a cover from a search by title and author. */
/**
 * One of the teacher's genres, chosen from a catalogue's subject headings ("Juvenile Fiction /
 * Fantasy & Magic"), for a book Gemini couldn't place. A rule applies only to a genre the teacher
 * has by a name that fits, so it works on their own list and never invents one. Null when the
 * headings say nothing clear, and a book is left with none rather than one a heading half-suggests.
 */
const GENRE_RULES: { genre: RegExp; subjects: RegExp }[] = [
  { genre: /graphic|comic/, subjects: /graphic novel|comic|manga/ },
  { genre: /poetry|poems|inspirational|devotion/, subjects: /poetry|poems|inspirational|christian life|religious|devotion/ },
  { genre: /horror|mystery/, subjects: /mystery|detective|horror|ghost|suspense|thriller|crime/ },
  { genre: /science fiction|sci-?fi/, subjects: /science fiction|space|extraterrestrial|time travel|dystopia/ },
  { genre: /fantasy/, subjects: /fantasy|magic|dragon|fairy|wizard|myth/ },
  { genre: /histor/, subjects: /historical|history|war|civil rights|colonial/ },
  { genre: /non-?fiction|biograph/, subjects: /nonfiction|non-fiction|biograph|science|nature|animals - |how to|reference/ },
  { genre: /realistic|contemporary/, subjects: /social issues|school|family|friendship|siblings|sports|humorous/ },
];

export function genreFromSubjects(subjects: readonly string[], genreNames: readonly string[]): string | null {
  const text = subjects.join(" | ").toLowerCase();
  if (!text) return null;
  const nonfiction = /juvenile nonfiction|\bnonfiction\b/.test(text) && !/juvenile fiction/.test(text);
  for (const rule of GENRE_RULES) {
    const genre = genreNames.find((name) => rule.genre.test(name.toLowerCase()));
    if (!genre) continue;
    // A history of a war is nonfiction, not Historical Fiction, unless the headings call it fiction.
    if (/histor/.test(rule.genre.source) && nonfiction) continue;
    if (rule.subjects.test(text)) return genre;
  }
  return nonfiction ? (genreNames.find((name) => /non-?fiction|biograph/.test(name.toLowerCase())) ?? null) : null;
}

export type CatalogueFacts = Partial<Pick<TidyBook, Exclude<Fillable, "readingLevel"> | "authors">> & {
  /** The catalogue's subject headings for the edition. */
  categories?: string[];
  /** The series a catalogue records for the edition, with the book's place in it. */
  series?: { name: string; number: number | null };
  /** Fields that came from a title-and-author search rather than the book's own ISBN. */
  searched?: (Fillable | "authors" | "series")[];
  /**
   * The book's current cover is a stand-in, blank or soft picture. `coverUrl` above, if any, is the
   * better one found; with none, `drop` says the picture is no cover at all and should go.
   */
  weakCover?: { url: string; drop: boolean };
};

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^(the|a|an) /, "");

/**
 * The same title, written better: same words in the same order, with case, punctuation and a
 * leading "The" free to change. "Lion, the Witch And The Wardrobe" may become "The Lion, the
 * Witch and the Wardrobe"; it may never become "Prince Caspian".
 */
export function sameTitle(a: string, b: string): boolean {
  return words(a) !== "" && words(a) === words(b);
}

const surname = (name: string) => words(name).split(" ").at(-1) ?? "";

/**
 * The same people, named as their covers name them: as many authors, in the same order, each
 * with the same surname. "Clive Staples Lewis" may become "C. S. Lewis".
 */
export function sameAuthors(a: string[], b: string[]): boolean {
  return (
    a.length > 0 &&
    a.length === b.length &&
    a.every((name, index) => surname(name) !== "" && surname(name) === surname(b[index]))
  );
}

const COVER_HOSTS = ["covers.openlibrary.org", "books.google.com", "books.googleusercontent.com"];

/** A cover the app will show: https, from a catalogue it already loads covers from. */
export function acceptableCover(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && COVER_HOSTS.includes(parsed.hostname);
  } catch {
    return false;
  }
}

const clean = (text: string) => text.replace(/\s+/g, " ").trim();

const LIMITS = { subtitle: 500, description: 5000, coverUrl: 1000, publisher: 300, readingLevel: 40 } as const;

const MAX_SUGGESTED_TAGS = 5;

/** Short, distinct tags, the way the library's own are kept. */
function cleanTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    const tag = clean(raw).slice(0, 30);
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    result.push(tag);
  }
  return result.slice(0, MAX_SUGGESTED_TAGS);
}

function fillableValue(field: Fillable, value: unknown): string | number | null {
  if (field === "publishedYear") return typeof value === "number" && Number.isInteger(value) && value > 1000 && value < 3000 ? value : null;
  if (field === "pageCount") return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 100_000 ? value : null;
  if (typeof value !== "string") return null;
  const text = field === "description" ? value.trim() : clean(value);
  if (!text) return null;
  if (field === "coverUrl" && !acceptableCover(text)) return null;
  return text.slice(0, LIMITS[field]);
}

/**
 * Turns what the catalogues and Gemini said about one book into what a teacher is offered,
 * or null when nothing survives. The catalogue is preferred for any field both answered,
 * since it describes the printing on the shelf and Gemini only knows the work.
 */
export function screenSuggestion(
  book: TidyBook,
  {
    catalogue = {},
    gemini = {},
    knownSeries = [],
    genres = [],
    readingLevels = false,
  }: { catalogue?: CatalogueFacts; gemini?: GeminiAnswer; knownSeries?: string[]; genres?: string[]; readingLevels?: boolean },
): TidySuggestion | null {
  const patch: TidyPatch = {};
  const sources: TidySuggestion["sources"] = {};

  const locked = new Set<string>(book.locked);
  const loose = (name: string) => looseSeriesKey(name);
  const title = gemini.title && !locked.has("title") ? clean(gemini.title).slice(0, 500) : "";
  if (title && title !== book.title && sameTitle(book.title, title)) {
    patch.title = title;
    sources.title = "gemini";
  }

  const authors = (gemini.authors ?? []).map(clean).filter(Boolean).slice(0, 10);
  const listed = (catalogue.authors ?? []).map(clean).filter(Boolean).slice(0, 10);
  if (locked.has("authors")) {
    // The teacher's authors, as they left them.
  } else if (book.authors.length === 0 && listed.length) {
    // A book catalogued without its authors gets the catalogue's for that ISBN, or else Gemini's.
    patch.authors = listed.map((name) => name.slice(0, 200));
    sources.authors = catalogue.searched?.includes("authors") ? "search" : "catalogue";
  } else if (authors.length && authors.join("|") !== book.authors.join("|") && (book.authors.length === 0 || sameAuthors(book.authors, authors))) {
    patch.authors = authors.map((name) => name.slice(0, 200));
    sources.authors = "gemini";
  }

  if (!book.series && !locked.has("series")) {
    // A catalogue's series statement is the record of this edition and is preferred over Gemini's
    // recollection of the work; either way it takes the library's own spelling of that series.
    const named = (name: string) => knownSeries.find((known) => looseSeriesKey(known) === looseSeriesKey(name)) ?? name;
    const valid = (number: number | null) => (number !== null && number >= 0 && number <= 9999 ? number : null);
    const recorded = catalogue.series ? parseSeries(catalogue.series.name) : null;
    if (catalogue.series && recorded) {
      patch.series = { name: named(recorded.name), number: valid(catalogue.series.number ?? recorded.number) };
      sources.series = catalogue.searched?.includes("series") ? "search" : "catalogue";
    } else if (gemini.series) {
      const parsed = parseSeries(gemini.series);
      if (parsed) {
        const given = typeof gemini.seriesNumber === "number" && Number.isFinite(gemini.seriesNumber) ? gemini.seriesNumber : null;
        patch.series = { name: named(parsed.name), number: valid(given ?? parsed.number) };
        sources.series = "gemini";
      }
    }
  }

  const weak = catalogue.weakCover;
  if (weak && book.coverUrl === weak.url && !locked.has("coverUrl") && acceptableCover(weak.url)) {
    const better = catalogue.coverUrl && catalogue.coverUrl !== weak.url ? fillableValue("coverUrl", catalogue.coverUrl) : null;
    if (better !== null) {
      patch.coverUrl = String(better);
      sources.coverUrl = catalogue.searched?.includes("coverUrl") ? "search" : "catalogue";
      patch.replacesCover = weak.url;
    } else if (weak.drop) {
      // A stand-in picture is worse than the title tile, which at least says what the book is.
      patch.coverUrl = "";
      sources.coverUrl = "catalogue";
      patch.replacesCover = weak.url;
    }
  }

  if (book.series && !locked.has("series") && gemini.parentSeries) {
    // A sub-series ("Megamorphs") belongs on the shelf with the series it is part of ("Animorphs"), but
    // only a series the library already has, and always as a suggestion: it replaces a name that is set.
    const parent = knownSeries.find((known) => loose(known) === loose(gemini.parentSeries!));
    if (parent && loose(parent) !== loose(book.series)) {
      const given = typeof gemini.seriesNumber === "number" && Number.isFinite(gemini.seriesNumber) ? gemini.seriesNumber : null;
      patch.series = { name: parent, number: given !== null && given >= 0 && given <= 9999 ? given : null };
      patch.replacesSeries = book.series;
      sources.series = "gemini";
    }
  }

  for (const field of FILLABLE) {
    if ((book[field] !== null && book[field] !== "") || locked.has(field)) continue;
    // Nothing in a catalogue says a reading level; and a level is only asked for when the teacher tracks them.
    const fromCatalogue = field === "readingLevel" ? null : fillableValue(field, catalogue[field]);
    const geminiValue = field === "description" ? gemini.description : field === "readingLevel" && readingLevels ? gemini.readingLevel : null;
    const fromGemini = geminiValue === null || geminiValue === undefined ? null : fillableValue(field, geminiValue);
    const value = fromCatalogue ?? fromGemini;
    if (value === null) continue;
    (patch as Record<string, unknown>)[field] = value;
    sources[field] = fromCatalogue !== null ? (catalogue.searched?.includes(field) ? "search" : "catalogue") : "gemini";
  }

  if (!book.genreId && gemini.genre && !locked.has("genreId")) {
    const wanted = clean(gemini.genre).toLowerCase();
    const genre = genres.find((name) => name.toLowerCase() === wanted);
    if (genre) {
      patch.genre = genre;
      sources.genre = "gemini";
    }
  }
  if (!book.genreId && !patch.genre && !locked.has("genreId") && catalogue.categories?.length) {
    // Gemini couldn't place it; what the catalogue files it under still can. Offered, never applied unasked.
    const genre = genreFromSubjects(catalogue.categories, genres);
    if (genre) {
      patch.genre = genre;
      sources.genre = "search";
    }
  }

  if (book.tags.length === 0 && !locked.has("tags")) {
    const tags = cleanTags(gemini.tags);
    if (tags.length) {
      patch.tags = tags;
      sources.tags = "gemini";
    }
  }

  if (Object.keys(patch).length === 0) return null;
  // Catalogue facts are the record of this book; anything of Gemini's is only as sure as it said.
  const usesGemini = Object.values(sources).includes("gemini");
  return {
    bookId: book.id,
    title: book.title,
    authors: book.authors,
    coverUrl: book.coverUrl,
    patch,
    sources,
    sure: !usesGemini || gemini.sure === true,
  };
}

/**
 * The part of a chosen patch that still holds against the book as it is now, when it is
 * applied: someone may have edited the book since the suggestion was made, and a tampered
 * request must not get past the rules either. Empty when nothing still applies.
 */
export function stillApplies(book: TidyBook, patch: TidyPatch): TidyPatch {
  const kept: TidyPatch = {};
  const locked = new Set<string>(book.locked);
  if (patch.title && !locked.has("title") && sameTitle(book.title, patch.title)) kept.title = clean(patch.title).slice(0, 500);
  if (patch.authors && !locked.has("authors") && (book.authors.length === 0 || sameAuthors(book.authors, patch.authors))) {
    const authors = patch.authors.map((name) => clean(name).slice(0, 200)).filter(Boolean).slice(0, 10);
    if (authors.length) kept.authors = authors;
  }
  if (patch.series && (!book.series || patch.replacesSeries === book.series) && !locked.has("series")) {
    const name = clean(patch.series.name).slice(0, 120);
    const number = patch.series.number;
    if (name) kept.series = { name, number: number !== null && number >= 0 && number <= 9999 ? number : null };
    if (name && book.series) kept.replacesSeries = book.series;
  }
  if (patch.replacesCover && patch.coverUrl !== undefined && book.coverUrl === patch.replacesCover && !locked.has("coverUrl") && acceptableCover(book.coverUrl)) {
    if (patch.coverUrl === "") kept.coverUrl = "";
    else if (acceptableCover(patch.coverUrl)) kept.coverUrl = patch.coverUrl.slice(0, LIMITS.coverUrl);
    if (kept.coverUrl !== undefined) kept.replacesCover = book.coverUrl;
  }
  for (const field of FILLABLE) {
    if (patch[field] === undefined || locked.has(field) || (book[field] !== null && book[field] !== "")) continue;
    const value = fillableValue(field, patch[field]);
    if (value !== null) (kept as Record<string, unknown>)[field] = value;
  }
  if (patch.tags && book.tags.length === 0 && !locked.has("tags")) {
    const tags = cleanTags(patch.tags);
    if (tags.length) kept.tags = tags;
  }
  if (patch.genre && !book.genreId && !locked.has("genreId")) {
    const genre = clean(patch.genre).slice(0, 60);
    if (genre) kept.genre = genre;
  }
  return kept;
}

/**
 * Splits a suggestion into what is applied without asking and what waits for a tick. Facts a
 * catalogue records for the book's own ISBN are the record of that printing, so they go in;
 * everything Gemini said, and anything found by searching, is only ever offered. Null for the
 * review when nothing is left to ask about.
 */
export function splitAutomatic(suggestion: TidySuggestion): { automatic: TidyPatch; review: TidySuggestion | null } {
  const automatic: Record<string, unknown> = {};
  const review: Record<string, unknown> = {};
  const reviewSources: Record<string, TidySource> = {};
  for (const [field, value] of Object.entries(suggestion.patch)) {
    if (field === "replacesCover" || field === "replacesSeries") continue;
    const source = suggestion.sources[field as keyof TidyPatch];
    if (source === "catalogue") automatic[field] = value;
    else {
      review[field] = value;
      if (source) reviewSources[field] = source;
    }
  }
  // The cover it replaces travels with the cover, to whichever side that landed on.
  if (suggestion.patch.replacesSeries && "series" in review) review.replacesSeries = suggestion.patch.replacesSeries;
  if (suggestion.patch.replacesSeries && "series" in automatic) automatic.replacesSeries = suggestion.patch.replacesSeries;
  if (suggestion.patch.replacesCover) {
    if ("coverUrl" in automatic) automatic.replacesCover = suggestion.patch.replacesCover;
    if ("coverUrl" in review) review.replacesCover = suggestion.patch.replacesCover;
  }
  if (Object.keys(review).length === 0) return { automatic: automatic as TidyPatch, review: null };
  return {
    automatic: automatic as TidyPatch,
    review: { ...suggestion, patch: review as TidyPatch, sources: reviewSources },
  };
}
