import { and, asc, count, desc, eq, ilike, inArray, isNotNull, isNull, max, or, type SQL, sql } from "drizzle-orm";
import type { Database } from "@/db/client";
import { books, type CopyStatus, copies, type GenreColor, genres, loans, type MetadataSource, students } from "@/db/schema";
import { unifyAuthors } from "@/lib/authors";
import { normalizeIsbn } from "@/lib/isbn";
import { type ParsedSeries, parseSeries, seriesKey } from "@/lib/series";
import { changedFields, type FieldSource, readSources } from "@/lib/provenance";
import { reconcileLibrary, resolveSeriesName } from "./reconcile";
import { renumberCopies } from "./copy-numbers";
import { inScope } from "./coteaching";
import { assertGenreOwned } from "./genres";
import { ConflictError, isUniqueViolation, NotFoundError } from "./errors";
import type { BookMetadata } from "./isbn-lookup";
import { assertNotInShelfLoan } from "./lending";

export type BookDetailsInput = {
  isbn13: string | null;
  title: string;
  subtitle: string | null;
  authors: string[];
  description: string | null;
  coverUrl: string | null;
  publisher: string | null;
  publishedYear: number | null;
  pageCount: number | null;
  readingLevel: string | null;
  tags: string[];
  location: string | null;
  notes: string | null;
  metadataSource: MetadataSource;
  /** The teacher's own genre, or null for none. Left out, a book's genre is left alone. */
  genreId?: string | null;
  /** Left out, a book's series is left alone. */
  series?: string | null;
  seriesNumber?: number | null;
};

export const MAX_TAGS = 12;

/** Trims, de-duplicates (case-insensitively), and caps tags, keeping the first spelling. */
export function normalizeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const tag = raw.replace(/\s+/g, " ").trim().slice(0, 30);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }
  return result.slice(0, MAX_TAGS);
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

async function requireBook(db: Database, teacherId: string, bookId: string, lock = false) {
  const query = db
    .select({ id: books.id, title: books.title })
    .from(books)
    .where(and(eq(books.id, bookId), eq(books.teacherId, teacherId)));
  const [book] = lock ? await query.for("update") : await query;
  if (!book) throw new NotFoundError("That book isn't in your library.");
  return book;
}

export async function createBook(
  db: Database,
  teacherId: string,
  input: BookDetailsInput,
  copyCount = 1,
): Promise<{ bookId: string; copyIds: string[] }> {
  await assertGenreOwned(db, teacherId, input.genreId ?? null);
  // A catalogue's "Clive Staples Lewis" joins the library's "C. S. Lewis" rather than starting a second spelling.
  const authors = unifyAuthors(input.authors, await libraryAuthorSpellings(db, teacherId));
  // Likewise a catalogue's "Chronicles of Narnia" takes the library's "The Chronicles of Narnia".
  const series = input.series ? await resolveSeriesName(db, teacherId, input.series) : input.series;
  try {
    return await db.transaction(async (tx) => {
      const [book] = await tx
        .insert(books)
        .values({ ...input, authors, series, teacherId, tags: normalizeTags(input.tags) })
        .returning({ id: books.id });
      const inserted = await tx
        .insert(copies)
        .values(Array.from({ length: Math.max(1, copyCount) }, (_, i) => ({ teacherId, bookId: book.id, copyNumber: i + 1 })))
        .returning({ id: copies.id });
      return { bookId: book.id, copyIds: inserted.map((copy) => copy.id) };
    });
  } catch (error) {
    if (isUniqueViolation(error, "books_teacher_isbn_unique")) {
      throw new ConflictError("A book with that ISBN is already in your library.");
    }
    throw error;
  }
}

/**
 * Every spelling of an author in a teacher's library, the most used first, so the spelling most
 * of their books already wear is the one a new book takes.
 */
export async function libraryAuthorSpellings(db: Database, teacherId: string): Promise<string[]> {
  const author = sql<string>`unnest(${books.authors})`.as("author");
  const listed = db.select({ author }).from(books).where(eq(books.teacherId, teacherId)).as("listed");
  const rows = await db
    .select({ author: listed.author, uses: count() })
    .from(listed)
    .groupBy(listed.author)
    .orderBy(desc(count()), asc(listed.author));
  return rows.map((row) => row.author);
}

export async function addCopies(
  db: Database,
  teacherId: string,
  bookId: string,
  howMany = 1,
): Promise<{ copyIds: string[]; totalCopies: number }> {
  return db.transaction(async (tx) => {
    await requireBook(tx, teacherId, bookId, true);
    const [{ highest }] = await tx.select({ highest: max(copies.copyNumber) }).from(copies).where(eq(copies.bookId, bookId));
    const start = (highest ?? 0) + 1;
    const inserted = await tx
      .insert(copies)
      .values(Array.from({ length: Math.max(1, howMany) }, (_, i) => ({ teacherId, bookId, copyNumber: start + i })))
      .returning({ id: copies.id });
    const [{ total }] = await tx
      .select({ total: count() })
      .from(copies)
      .where(and(eq(copies.bookId, bookId), eq(copies.status, "in_circulation")));
    return { copyIds: inserted.map((copy) => copy.id), totalCopies: total };
  });
}

export async function findBookByIsbn(db: Database, teacherId: string, isbn13: string) {
  // Counted with a join rather than a correlated subquery: drizzle renders column
  // references inside a `sql` template unqualified, so `copies.book_id = books.id`
  // came out as `book_id = id` and silently compared a copy against itself.
  const [book] = await db
    .select({
      id: books.id,
      title: books.title,
      authors: books.authors,
      coverUrl: books.coverUrl,
      totalCopies: count(copies.id),
    })
    .from(books)
    .leftJoin(copies, and(eq(copies.bookId, books.id), eq(copies.status, "in_circulation")))
    .where(and(eq(books.teacherId, teacherId), eq(books.isbn13, isbn13)))
    .groupBy(books.id)
    .limit(1);
  return book ?? null;
}

export type QuickAddResult = {
  outcome: "created" | "copy_added";
  bookId: string;
  copyId: string;
  title: string;
  authors: string[];
  coverUrl: string | null;
  totalCopies: number;
};

/** Rapid scan: adds a copy if the teacher owns the ISBN, otherwise creates the book from metadata. */
export async function quickAddByIsbn(
  db: Database,
  teacherId: string,
  isbn13: string,
  metadata: BookMetadata,
): Promise<QuickAddResult> {
  const existing = await findBookByIsbn(db, teacherId, isbn13);
  if (existing) {
    const { copyIds, totalCopies } = await addCopies(db, teacherId, existing.id);
    return { outcome: "copy_added", bookId: existing.id, copyId: copyIds[0], title: existing.title, authors: existing.authors, coverUrl: existing.coverUrl, totalCopies };
  }
  try {
    const { bookId, copyIds } = await createBook(db, teacherId, bookInputFromMetadata(metadata));
    return { outcome: "created", bookId, copyId: copyIds[0], title: metadata.title, authors: metadata.authors, coverUrl: metadata.coverUrl, totalCopies: 1 };
  } catch (error) {
    // Another scan of the same ISBN created the book first; count this one as a copy.
    if (error instanceof ConflictError) return quickAddByIsbn(db, teacherId, isbn13, metadata);
    throw error;
  }
}

export function bookInputFromMetadata(metadata: BookMetadata): BookDetailsInput {
  return {
    isbn13: metadata.isbn13,
    title: metadata.title,
    subtitle: metadata.subtitle,
    authors: metadata.authors,
    description: metadata.description,
    coverUrl: metadata.coverUrl,
    publisher: metadata.publisher,
    publishedYear: metadata.publishedYear,
    pageCount: metadata.pageCount,
    series: metadata.series ?? null,
    seriesNumber: metadata.seriesNumber ?? null,
    readingLevel: null,
    tags: [],
    location: null,
    notes: null,
    metadataSource: metadata.source,
  };
}

/** Undoes a rapid-scan add: removes the copy, and the book too if that was its only copy. */
export async function undoQuickAdd(db: Database, teacherId: string, copyId: string): Promise<"copy_removed" | "book_removed"> {
  return db.transaction(async (tx) => {
    const [copy] = await tx
      .select({ id: copies.id, bookId: copies.bookId })
      .from(copies)
      .where(and(eq(copies.id, copyId), eq(copies.teacherId, teacherId)))
      .for("update");
    if (!copy) throw new NotFoundError("That copy was already removed.");
    const [{ loanCount }] = await tx.select({ loanCount: count() }).from(loans).where(eq(loans.copyId, copyId));
    if (loanCount > 0) throw new ConflictError("That copy has already been checked out, so it can't be undone.");

    await tx.delete(copies).where(eq(copies.id, copyId));
    const [{ remaining }] = await tx.select({ remaining: count() }).from(copies).where(eq(copies.bookId, copy.bookId));
    if (remaining > 0) {
      await renumberCopies(tx, copy.bookId);
      return "copy_removed";
    }
    await tx.delete(books).where(and(eq(books.id, copy.bookId), eq(books.teacherId, teacherId)));
    return "book_removed";
  });
}

/**
 * A teacher's edit. Whatever it changes becomes the teacher's (`fieldSources`), so no automatic
 * pass fills, rewrites or respells it afterwards, and their spelling of a series or author is the
 * one the rest of the library settles on: renaming one book renames the series. The settle pass
 * runs at once when a series or authors changed, and is logged so it can be undone.
 */
export async function updateBookDetails(db: Database, teacherId: string, bookId: string, input: Partial<BookDetailsInput>) {
  const values = input.tags ? { ...input, tags: normalizeTags(input.tags) } : { ...input };
  if (input.genreId !== undefined) await assertGenreOwned(db, teacherId, input.genreId);
  const [current] = await db
    .select({ ...bookEditable, fieldSources: books.fieldSources })
    .from(books)
    .where(and(eq(books.id, bookId), eq(books.teacherId, teacherId)));
  if (!current) throw new NotFoundError("That book isn't in your library.");
  const changed = changedFields(current, values);
  const fieldSources: Record<string, string> = { ...current.fieldSources };
  for (const field of changed) fieldSources[field] = "teacher";
  try {
    await db
      .update(books)
      .set(changed.length > 0 ? { ...values, fieldSources } : values)
      .where(and(eq(books.id, bookId), eq(books.teacherId, teacherId)));
  } catch (error) {
    if (isUniqueViolation(error, "books_teacher_isbn_unique")) {
      throw new ConflictError("Another book in your library already has that ISBN.");
    }
    throw error;
  }
  if (changed.includes("series") || changed.includes("authors")) await reconcileLibrary(db, teacherId);
}

const bookEditable = {
  title: books.title,
  subtitle: books.subtitle,
  authors: books.authors,
  description: books.description,
  coverUrl: books.coverUrl,
  publisher: books.publisher,
  publishedYear: books.publishedYear,
  pageCount: books.pageCount,
  readingLevel: books.readingLevel,
  tags: books.tags,
  series: books.series,
  genreId: books.genreId,
};

export async function deleteBook(db: Database, teacherId: string, bookId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await requireBook(tx, teacherId, bookId, true);
    await assertNotInShelfLoan(tx, teacherId, { bookId });
    // Past checkouts don't stop a delete: each one keeps the title it went out under, so
    // students' reading history survives the book. One still out is a book in a student's
    // hands, though, and has to come back first.
    const [open] = await tx
      .select({ id: loans.id })
      .from(loans)
      .innerJoin(copies, eq(copies.id, loans.copyId))
      .where(and(eq(copies.bookId, bookId), isNull(loans.closedAt)))
      .limit(1);
    if (open) throw new ConflictError("A copy of this book is checked out. Check it in before deleting the book.");
    await tx.delete(books).where(and(eq(books.id, bookId), eq(books.teacherId, teacherId)));
  });
}

/** Offers a title to connected teachers, or holds it back. */
export async function setBookLendable(
  db: Database,
  teacherId: string,
  bookId: string,
  lendable: boolean,
): Promise<void> {
  await db.transaction(async (tx) => {
    await requireBook(tx, teacherId, bookId, true);
    if (!lendable) await assertNotInShelfLoan(tx, teacherId, { bookId });
    await tx
      .update(books)
      .set({ lendable })
      .where(and(eq(books.id, bookId), eq(books.teacherId, teacherId)));
  });
}

async function requireCopy(db: Database, teacherId: string, copyId: string) {
  const [copy] = await db
    .select({ id: copies.id, bookId: copies.bookId, status: copies.status })
    .from(copies)
    .where(and(eq(copies.id, copyId), eq(copies.teacherId, teacherId)))
    .for("update");
  if (!copy) throw new NotFoundError("That copy isn't in your library.");
  return copy;
}

export async function setCopyStatus(db: Database, teacherId: string, copyId: string, status: CopyStatus): Promise<void> {
  await db.transaction(async (tx) => {
    await requireCopy(tx, teacherId, copyId);
    await assertNotInShelfLoan(tx, teacherId, { copyId });
    if (status !== "in_circulation") {
      const [open] = await tx.select({ id: loans.id }).from(loans).where(and(eq(loans.copyId, copyId), isNull(loans.closedAt))).limit(1);
      if (open) throw new ConflictError("This copy is checked out. Check it in or mark it lost from Check in first.");
    }
    await tx.update(copies).set({ status }).where(eq(copies.id, copyId));
  });
}

export async function deleteCopy(db: Database, teacherId: string, copyId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const copy = await requireCopy(tx, teacherId, copyId);
    await assertNotInShelfLoan(tx, teacherId, { copyId });
    const [open] = await tx.select({ id: loans.id }).from(loans).where(and(eq(loans.copyId, copyId), isNull(loans.closedAt))).limit(1);
    if (open) throw new ConflictError("This copy is checked out. Check it in before deleting it.");
    const [{ copyCount }] = await tx.select({ copyCount: count() }).from(copies).where(eq(copies.bookId, copy.bookId));
    if (copyCount <= 1) throw new ConflictError("This is the book's only copy. Delete the book instead.");
    await tx.delete(copies).where(eq(copies.id, copyId));
    await renumberCopies(tx, copy.bookId);
  });
}

export type Availability = "all" | "available" | "out";
export type BookSort = "title" | "author" | "recent";

export type BookListFilters = {
  query?: string;
  availability?: Availability;
  tag?: string;
  readingLevel?: string;
  location?: string;
  /** A genre id, or "none" for books without one. */
  genre?: string;
  /** One series, by name, however its books spell it. Its books come in series order. */
  series?: string;
  /** "none" for books without a cover, so a teacher can photograph them. */
  cover?: "none";
  /** Only these books. Internal: the grouped library reads one page of books this way. */
  ids?: string[];
  sort?: BookSort;
  page?: number;
  pageSize?: number;
};

export type BookListItem = {
  id: string;
  title: string;
  subtitle: string | null;
  authors: string[];
  coverUrl: string | null;
  isbn13: string | null;
  readingLevel: string | null;
  tags: string[];
  location: string | null;
  genre: { name: string; color: GenreColor } | null;
  series: string | null;
  seriesNumber: number | null;
  /** Offered to connected teachers; the list marks the titles held back. */
  lendable: boolean;
  totalCopies: number;
  availableCopies: number;
};

// Titles sort without a leading "The", "A", or "An", as libraries shelve them.
const sortableTitle = sql`regexp_replace(lower(${books.title}), '^(the|a|an)\\s+', '')`;

// `seriesKey` from src/lib/series.ts, in SQL, so a series is one series however it's spelled.
const seriesKeySql = sql`regexp_replace(btrim(regexp_replace(regexp_replace(lower(${books.series}), '[’'']', '', 'g'), '[^a-z0-9]+', ' ', 'g')), '^(the|a|an) ', '')`;

/**
 * What the library's filters select, shared by the page of books and by "select all matching",
 * so a bulk action can never reach a book the teacher couldn't see in the list.
 */
function libraryQuery(db: Database, teacherId: string, filters: BookListFilters) {
  const copyCounts = db
    .select({
      bookId: copies.bookId,
      total: sql<number>`count(*) filter (where ${copies.status} = 'in_circulation')`.mapWith(Number).as("total"),
      available: sql<number>`count(*) filter (where ${copies.status} = 'in_circulation' and ${loans.id} is null)`
        .mapWith(Number)
        .as("available"),
    })
    .from(copies)
    .leftJoin(loans, and(eq(loans.copyId, copies.id), isNull(loans.closedAt)))
    .where(eq(copies.teacherId, teacherId))
    .groupBy(copies.bookId)
    .as("copy_counts");

  const conditions: SQL[] = [eq(books.teacherId, teacherId)];
  const query = filters.query?.trim();
  if (query) {
    const pattern = `%${escapeLike(query)}%`;
    const isbn = normalizeIsbn(query);
    conditions.push(
      or(
        ilike(books.title, pattern),
        ilike(books.subtitle, pattern),
        sql`array_to_string(${books.authors}, ' ') ilike ${pattern}`,
        sql`array_to_string(${books.tags}, ' ') ilike ${pattern}`,
        isbn ? eq(books.isbn13, isbn) : undefined,
      ) as SQL,
    );
  }
  if (filters.tag) conditions.push(sql`${filters.tag} = any(${books.tags})`);
  if (filters.readingLevel) conditions.push(eq(books.readingLevel, filters.readingLevel));
  if (filters.location) conditions.push(eq(books.location, filters.location));
  if (filters.genre === "none") conditions.push(isNull(books.genreId));
  else if (filters.genre && /^[0-9a-f-]{36}$/i.test(filters.genre)) conditions.push(eq(books.genreId, filters.genre));
  if (filters.cover === "none") conditions.push(sql`coalesce(btrim(${books.coverUrl}), '') = ''`);
  if (filters.ids) conditions.push(inArray(books.id, filters.ids.length ? filters.ids : ["00000000-0000-0000-0000-000000000000"]));
  if (filters.series?.trim()) conditions.push(sql`${seriesKeySql} = ${seriesKey(filters.series)}`);
  if (filters.availability === "available") conditions.push(sql`coalesce(${copyCounts.available}, 0) > 0`);
  if (filters.availability === "out") conditions.push(sql`coalesce(${copyCounts.total}, 0) > coalesce(${copyCounts.available}, 0)`);

  const where = and(...conditions);
  return { copyCounts, where };
}

export async function listBooks(db: Database, teacherId: string, filters: BookListFilters = {}) {
  const pageSize = Math.min(Math.max(filters.pageSize ?? 48, 1), 200);
  const page = Math.max(filters.page ?? 1, 1);

  const { copyCounts, where } = libraryQuery(db, teacherId, filters);
  const orderBy = filters.series?.trim()
    ? [sql`${books.seriesNumber} asc nulls last`, asc(sortableTitle)]
    : filters.sort === "recent"
      ? [desc(books.createdAt), asc(sortableTitle)]
      : filters.sort === "author"
        ? // By the first author's last name.
          [asc(sql`lower(regexp_replace(coalesce(${books.authors}[1], ''), '^.*\\s', ''))`), asc(sortableTitle)]
        : [asc(sortableTitle)];

  const [[{ total }], rows] = await Promise.all([
    db.select({ total: count() }).from(books).leftJoin(copyCounts, eq(copyCounts.bookId, books.id)).where(where),
    db
      .select({
        id: books.id,
        title: books.title,
        subtitle: books.subtitle,
        authors: books.authors,
        coverUrl: books.coverUrl,
        isbn13: books.isbn13,
        readingLevel: books.readingLevel,
        tags: books.tags,
        location: books.location,
        genreName: genres.name,
        genreColor: genres.color,
        series: books.series,
        seriesNumber: books.seriesNumber,
        lendable: books.lendable,
        totalCopies: sql<number>`coalesce(${copyCounts.total}, 0)`.mapWith(Number),
        availableCopies: sql<number>`coalesce(${copyCounts.available}, 0)`.mapWith(Number),
      })
      .from(books)
      .leftJoin(copyCounts, eq(copyCounts.bookId, books.id))
      .leftJoin(genres, and(eq(genres.id, books.genreId), eq(genres.teacherId, books.teacherId)))
      .where(where)
      .orderBy(...orderBy)
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  ]);

  const items: BookListItem[] = rows.map(({ genreName, genreColor, ...row }) => ({
    ...row,
    genre: genreName && genreColor ? { name: genreName, color: genreColor } : null,
  }));
  return { items, total, page, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
}

/** A series shown as one stack: its first book stands for it. */
export type SeriesStack = {
  name: string;
  /** How many of its books the filters matched. */
  count: number;
  bookIds: string[];
  /** The lowest-numbered matching book, whose cover and author the stack shows. */
  first: BookListItem;
  totalCopies: number;
  availableCopies: number;
  /** The genre every matching book shares, or null when they differ or have none. */
  genre: { name: string; color: GenreColor } | null;
};

export type LibraryEntry = { kind: "book"; book: BookListItem } | { kind: "series"; series: SeriesStack };

const shelvedTitle = (title: string) => title.toLowerCase().replace(/^(the|a|an)\s+/, "");
const leadSurname = (authors: string[]) => (authors[0] ?? "").toLowerCase().replace(/^.*\s/, "");

/**
 * The library page: like `listBooks`, but each series with two or more matching books is one
 * stack, and pages count stacks. A stack sorts by its series name, or by the lead author of
 * its first book (The 39 Clues goes under Riordan, however many authors it had), or by its
 * newest book. A search, or a single series, isn't grouped: those are looking for books.
 *
 * Grouping happens here rather than in SQL because a series is recognised by `seriesKey`,
 * which forgives the differences between catalogues' spellings of it. Only the few columns
 * grouping needs are read for every matching book; full rows are read for one page.
 */
export async function listLibrary(
  db: Database,
  teacherId: string,
  filters: BookListFilters & { group?: boolean } = {},
): Promise<{ entries: LibraryEntry[]; total: number; books: number; page: number; pageCount: number }> {
  if (!filters.group || filters.query?.trim() || filters.series?.trim()) {
    const result = await listBooks(db, teacherId, filters);
    return { ...result, entries: result.items.map((book) => ({ kind: "book", book })), books: result.total };
  }

  const pageSize = Math.min(Math.max(filters.pageSize ?? 48, 1), 200);
  const { copyCounts, where } = libraryQuery(db, teacherId, filters);
  const rows = await db
    .select({
      id: books.id,
      title: books.title,
      authors: books.authors,
      series: books.series,
      seriesNumber: books.seriesNumber,
      createdAt: books.createdAt,
    })
    .from(books)
    .leftJoin(copyCounts, eq(copyCounts.bookId, books.id))
    .where(where);

  const bySeries = new Map<string, typeof rows>();
  const groups: (typeof rows)[] = [];
  for (const row of rows) {
    const key = row.series ? seriesKey(row.series) : "";
    if (!key) {
      groups.push([row]);
      continue;
    }
    const group = bySeries.get(key);
    if (group) group.push(row);
    else {
      const created = [row];
      bySeries.set(key, created);
      groups.push(created);
    }
  }
  for (const group of groups) {
    group.sort(
      (a, b) =>
        (a.seriesNumber ?? Number.POSITIVE_INFINITY) - (b.seriesNumber ?? Number.POSITIVE_INFINITY) ||
        shelvedTitle(a.title).localeCompare(shelvedTitle(b.title)),
    );
  }

  const nameOf = (group: typeof rows) => (group.length > 1 ? group[0].series! : group[0].title);
  const newest = (group: typeof rows) => Math.max(...group.map((row) => row.createdAt.getTime()));
  const byTitle = (a: typeof rows, b: typeof rows) => shelvedTitle(nameOf(a)).localeCompare(shelvedTitle(nameOf(b)));
  groups.sort(
    filters.sort === "recent"
      ? (a, b) => newest(b) - newest(a) || byTitle(a, b)
      : filters.sort === "author"
        ? (a, b) => leadSurname(a[0].authors).localeCompare(leadSurname(b[0].authors)) || byTitle(a, b)
        : byTitle,
  );

  const total = groups.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(filters.page ?? 1, 1), pageCount);
  const shown = groups.slice((page - 1) * pageSize, page * pageSize);
  const ids = shown.flatMap((group) => group.map((row) => row.id));
  const full = ids.length
    ? await listBooks(db, teacherId, { ...filters, ids, page: 1, pageSize: ids.length })
    : { items: [] as BookListItem[] };
  const byId = new Map(full.items.map((book) => [book.id, book]));

  const entries: LibraryEntry[] = shown.flatMap((group): LibraryEntry[] => {
    const items = group.map((row) => byId.get(row.id)).filter((book): book is BookListItem => Boolean(book));
    if (items.length === 0) return [];
    if (items.length === 1) return [{ kind: "book", book: items[0] }];
    const [first] = items;
    const sharedGenre = items.every((book) => book.genre && first.genre && book.genre.name === first.genre.name) ? first.genre : null;
    return [
      {
        kind: "series",
        series: {
          name: first.series ?? group[0].series!,
          count: items.length,
          bookIds: items.map((book) => book.id),
          first,
          totalCopies: items.reduce((sum, book) => sum + book.totalCopies, 0),
          availableCopies: items.reduce((sum, book) => sum + book.availableCopies, 0),
          genre: sharedGenre,
        },
      },
    ];
  });
  return { entries, total, books: rows.length, page, pageCount };
}

/**
 * Gives a book a series it doesn't have yet, from a hint such as the series printed on its
 * spine. A series the teacher (or a catalogue) already set is never replaced. Printed series
 * are often in capitals, so they're tidied, and one the library already knows by another
 * spelling takes that spelling, so a shelf photo can't split a series in two.
 */
export async function fillSeries(db: Database, teacherId: string, bookId: string, hint: string | null | undefined): Promise<void> {
  const raw = hint?.replace(/\s+/g, " ").trim();
  if (!raw) return;
  const parsed = parseSeries(raw === raw.toUpperCase() ? raw.toLowerCase() : raw);
  if (parsed) await setSeriesIfMissing(db, teacherId, bookId, parsed, "gemini");
}

/**
 * The one place a series is filled in for a book that has none, whoever found it (a catalogue,
 * Gemini reading a spine or a title, a shelf photo). It settles the name to the library's own
 * spelling, never replaces a series, leaves alone a series a teacher set or deliberately
 * cleared (`field_sources`), and records who said it. Returns what was set, or null.
 */
export async function setSeriesIfMissing(
  db: Database,
  teacherId: string,
  bookId: string,
  series: ParsedSeries,
  source: Exclude<FieldSource, "teacher"> = "catalogue",
): Promise<ParsedSeries | null> {
  const [book] = await db
    .select({ fieldSources: books.fieldSources })
    .from(books)
    .where(and(eq(books.id, bookId), eq(books.teacherId, teacherId), isNull(books.series)));
  if (!book) return null;
  const sources = readSources(book.fieldSources);
  if (sources.series === "teacher") return null;
  const name = await resolveSeriesName(db, teacherId, series.name);
  const updated = await db
    .update(books)
    .set({ series: name, seriesNumber: series.number, fieldSources: { ...sources, series: source } })
    .where(and(eq(books.id, bookId), eq(books.teacherId, teacherId), isNull(books.series)))
    .returning({ id: books.id });
  return updated.length > 0 ? { name, number: series.number } : null;
}

/**
 * Moves a book from the sub-series it wears to the larger series it belongs to, only while it
 * still wears that one and a teacher hasn't set it. The one place a series already set is replaced,
 * and only ever reached from a suggestion a teacher ticked.
 */
export async function moveToParentSeries(
  db: Database,
  teacherId: string,
  bookId: string,
  from: string,
  series: ParsedSeries,
  source: Exclude<FieldSource, "teacher"> = "gemini",
): Promise<ParsedSeries | null> {
  const [book] = await db
    .select({ fieldSources: books.fieldSources })
    .from(books)
    .where(and(eq(books.id, bookId), eq(books.teacherId, teacherId), eq(books.series, from)));
  if (!book) return null;
  const sources = readSources(book.fieldSources);
  if (sources.series === "teacher") return null;
  const name = await resolveSeriesName(db, teacherId, series.name);
  const updated = await db
    .update(books)
    .set({ series: name, seriesNumber: series.number, fieldSources: { ...sources, series: source } })
    .where(and(eq(books.id, bookId), eq(books.teacherId, teacherId), eq(books.series, from)))
    .returning({ id: books.id });
  return updated.length > 0 ? { name, number: series.number } : null;
}

export async function catalogSummary(db: Database, teacherId: string) {
  const [[titles], [copyTotals], tagRows, levelRows, locationRows, seriesRows] = await Promise.all([
    db.select({ count: count() }).from(books).where(eq(books.teacherId, teacherId)),
    db
      .select({ count: count() })
      .from(copies)
      .where(and(eq(copies.teacherId, teacherId), eq(copies.status, "in_circulation"))),
    db
      .selectDistinct({ tag: sql<string>`unnest(${books.tags})`.as("tag") })
      .from(books)
      .where(eq(books.teacherId, teacherId))
      .orderBy(sql`1`),
    db
      .selectDistinct({ value: books.readingLevel })
      .from(books)
      .where(and(eq(books.teacherId, teacherId), isNotNull(books.readingLevel)))
      .orderBy(books.readingLevel),
    db
      .selectDistinct({ value: books.location })
      .from(books)
      .where(and(eq(books.teacherId, teacherId), isNotNull(books.location)))
      .orderBy(books.location),
    db
      .selectDistinct({ value: books.series })
      .from(books)
      .where(and(eq(books.teacherId, teacherId), isNotNull(books.series)))
      .orderBy(books.series),
  ]);
  return {
    titles: titles.count,
    copies: copyTotals.count,
    tags: tagRows.map((row) => row.tag),
    readingLevels: levelRows.map((row) => row.value as string),
    locations: locationRows.map((row) => row.value as string),
    series: seriesRows.map((row) => row.value as string),
  };
}

/** Everything the edit form shows about one title, without its copies or history. */
export async function getBookForEdit(db: Database, teacherId: string, bookId: string) {
  const [book] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, bookId), eq(books.teacherId, teacherId)));
  if (!book) throw new NotFoundError("That book isn't in your library.");
  return book;
}

/**
 * A book, its copies and its checkout history. With `classIds` (a co-teacher's shared
 * classes), a copy out to a student in any other class still shows as checked out, since
 * it isn't on the shelf, but without the student: `borrowerHidden` is set and the name,
 * link and loan are dropped. History lists only the shared classes' students.
 */
export async function getBookDetail(db: Database, teacherId: string, bookId: string, classIds: readonly string[] | null = null) {
  const [book] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, bookId), eq(books.teacherId, teacherId)));
  if (!book) throw new NotFoundError("That book isn't in your library.");

  const [copyRows, history] = await Promise.all([
    db
      .select({
        id: copies.id,
        copyNumber: copies.copyNumber,
        status: copies.status,
        conditionNote: copies.conditionNote,
        loanId: loans.id,
        studentId: students.id,
        studentFirstName: students.firstName,
        studentLastName: students.lastName,
        studentClassId: students.classId,
        checkedOutAt: loans.checkedOutAt,
        dueOn: loans.dueOn,
      })
      .from(copies)
      .leftJoin(loans, and(eq(loans.copyId, copies.id), isNull(loans.closedAt)))
      .leftJoin(students, eq(students.id, loans.studentId))
      .where(and(eq(copies.bookId, bookId), eq(copies.teacherId, teacherId)))
      .orderBy(copies.copyNumber),
    db
      .select({
        loanId: loans.id,
        // Null when that copy has since been deleted; the checkout still belongs to the book.
        copyNumber: copies.copyNumber,
        studentId: students.id,
        studentFirstName: students.firstName,
        studentLastName: students.lastName,
        checkedOutAt: loans.checkedOutAt,
        dueOn: loans.dueOn,
        closedAt: loans.closedAt,
        closeReason: loans.closeReason,
      })
      .from(loans)
      .leftJoin(copies, eq(copies.id, loans.copyId))
      .innerJoin(students, eq(students.id, loans.studentId))
      .where(and(eq(loans.bookId, bookId), eq(loans.teacherId, teacherId), inScope(students.classId, classIds)))
      .orderBy(desc(loans.checkedOutAt))
      .limit(50),
  ]);

  const visible = (classId: string | null) => classIds == null || (classId !== null && classIds.includes(classId));
  const copiesSeen = copyRows.map(({ studentClassId, ...copy }) =>
    copy.loanId && !visible(studentClassId)
      ? { ...copy, loanId: null, studentId: null, studentFirstName: null, studentLastName: null, borrowerHidden: true }
      : { ...copy, borrowerHidden: false },
  );
  const [genre] = book.genreId
    ? await db.select({ name: genres.name, color: genres.color }).from(genres).where(eq(genres.id, book.genreId))
    : [];
  return { book, genre: genre ?? null, copies: copiesSeen, history };
}

export type BookDetail = Awaited<ReturnType<typeof getBookDetail>>;

export type BookIdentity = {
  id: string;
  title: string;
  authors: string[];
  isbn13: string | null;
  copies: number;
};

/**
 * Just enough of the catalogue to recognise a book the teacher already has. Shelf scans
 * match against this so a second printing of an owned title adds a copy instead of a
 * duplicate row. Deliberately lean: a classroom library is hundreds of books, not millions.
 */
export async function listBookIdentities(db: Database, teacherId: string): Promise<BookIdentity[]> {
  return db
    .select({
      id: books.id,
      title: books.title,
      authors: books.authors,
      isbn13: books.isbn13,
      copies: count(copies.id),
    })
    .from(books)
    .leftJoin(copies, and(eq(copies.bookId, books.id), eq(copies.status, "in_circulation")))
    .where(eq(books.teacherId, teacherId))
    .groupBy(books.id);
}

/** The most books one bulk action will touch: a whole classroom library, with room to spare. */
export const MAX_BULK_BOOKS = 1000;

/** The ids of every book the library's filters select, for "select all matching". */
export async function listBookIds(db: Database, teacherId: string, filters: BookListFilters): Promise<string[]> {
  const { copyCounts, where } = libraryQuery(db, teacherId, filters);
  const rows = await db
    .select({ id: books.id })
    .from(books)
    .leftJoin(copyCounts, eq(copyCounts.bookId, books.id))
    .where(where)
    .limit(MAX_BULK_BOOKS);
  return rows.map((row) => row.id);
}

export type BulkBookPatch = { genreId?: string | null; location?: string | null; readingLevel?: string | null };

/**
 * Sets the same shelving detail on many books in one statement. Only the teacher's own books
 * are touched, however the ids were chosen, and a genre must be theirs too.
 */
export async function bulkUpdateBooks(db: Database, teacherId: string, bookIds: string[], patch: BulkBookPatch): Promise<number> {
  const ids = [...new Set(bookIds)].slice(0, MAX_BULK_BOOKS);
  if (ids.length === 0 || Object.keys(patch).length === 0) return 0;
  if (patch.genreId !== undefined) await assertGenreOwned(db, teacherId, patch.genreId);
  // A bulk genre or level is the teacher's own call, so it is theirs against later automation too.
  const owned = JSON.stringify(Object.fromEntries(Object.keys(patch).filter((key) => key === "genreId" || key === "readingLevel").map((key) => [key, "teacher"])));
  const updated = await db
    .update(books)
    .set({ ...patch, fieldSources: sql`${books.fieldSources} || ${owned}::jsonb` })
    .where(and(eq(books.teacherId, teacherId), inArray(books.id, ids)))
    .returning({ id: books.id });
  return updated.length;
}

/** What a bulk action did, and each book it left alone with the reason, as a teacher reads it. */
export type BulkOutcome = { done: number; skipped: { title: string; reason: string }[] };

/**
 * Runs a per-book action over many books, so every rule that guards one book (checked out, away
 * on loan to another teacher) guards each of them. A book that refuses is reported, not fatal.
 */
async function eachBook(
  db: Database,
  teacherId: string,
  bookIds: string[],
  action: (bookId: string) => Promise<void>,
): Promise<BulkOutcome> {
  const ids = [...new Set(bookIds)].slice(0, MAX_BULK_BOOKS);
  if (ids.length === 0) return { done: 0, skipped: [] };
  const titles = new Map(
    (await db.select({ id: books.id, title: books.title }).from(books).where(and(eq(books.teacherId, teacherId), inArray(books.id, ids)))).map(
      (row) => [row.id, row.title],
    ),
  );
  const outcome: BulkOutcome = { done: 0, skipped: [] };
  for (const bookId of ids) {
    if (!titles.has(bookId)) continue;
    try {
      await action(bookId);
      outcome.done += 1;
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      outcome.skipped.push({ title: titles.get(bookId)!, reason: error.message });
    }
  }
  return outcome;
}

export function bulkSetLendable(db: Database, teacherId: string, bookIds: string[], lendable: boolean): Promise<BulkOutcome> {
  return eachBook(db, teacherId, bookIds, (bookId) => setBookLendable(db, teacherId, bookId, lendable));
}

export function bulkDeleteBooks(db: Database, teacherId: string, bookIds: string[]): Promise<BulkOutcome> {
  return eachBook(db, teacherId, bookIds, (bookId) => deleteBook(db, teacherId, bookId));
}
