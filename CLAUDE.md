@AGENTS.md

# Tolle Lege

"Tolle lege" (take and read). Multi-teacher web app for cataloging a classroom library, managing class rosters, and checking books out to students. Next.js 16 (App Router, Server Actions) + React 19, Drizzle ORM on Postgres (PGlite locally, Neon on Vercel), Better Auth (email/password + Google), and a custom Material 3 Expressive design system built on React Aria Components.

Books get into the catalog four ways: a camera or USB barcode scan, a typed ISBN, a photo of a whole shelf, or by hand.

## Commands

- `npm run dev` — http://localhost:3000. Local data lives in `.data/pglite` and is migrated automatically on startup.
- `npm run dev:phone` — serves over HTTPS on the machine's LAN address, for testing the camera on a phone. Camera APIs need a secure context, so a phone loading a plain `http://` LAN address can't open the camera at all; the failure looks like a permissions problem but isn't one.
- `npm run typecheck` · `npm run lint` · `npm test` (Vitest unit + integration on in-memory PGlite) · `npm run test:e2e` (Playwright)
- `npm run db:generate -- --name <change>` — write a SQL migration after editing `src/db/schema/*`
- `npm run db:migrate` — apply migrations to PGlite, or to `DATABASE_URL` when set. PGlite is single-process: stop the dev server first.
- `npm run db:seed` · `npm run db:reset` — demo data (sign in as demo@tollelege.test / take-and-read; stop the dev server first) · delete and recreate the local database

## Environment

`.env.example` documents every variable. Only `BETTER_AUTH_SECRET` is required locally. Each optional key turns a feature on, and the app degrades cleanly without it rather than erroring:

- `GOOGLE_BOOKS_API_KEY` — adds Google Books as a second metadata source. Without it, only Open Library is asked.
- `GEMINI_API_KEY` — enables "Photograph a shelf". Without it the feature reports itself unavailable.
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` — Google sign-in. `RESEND_API_KEY` — password-reset email.

A misspelled variable name looks exactly like an unset one, so check the spelling before assuming a key is wrong.

Every value is also set in the Vercel project, so a fresh checkout doesn't need them hunted down again:

```
npx vercel link && npx vercel env pull .env.local
```

**Then check two of them before running the app.** `DATABASE_URL` points at the production Neon database, and the app uses Postgres whenever it is set — leaving it in means `npm run dev`, `db:migrate` and `db:seed` all operate on live teacher data. Blank it, and the app falls back to local PGlite. `BETTER_AUTH_URL` must be `http://localhost:3000` locally, not the production domain, or sign-in redirects leave the machine.

## Shipping

`main` is protected: both CI checks (`Types, lint, tests` and `End-to-end`) must pass before anything lands, and the rule applies to admins. Work goes through a pull request; a direct push to `main` is rejected. Merging deploys to production, and `vercel-build` runs `db:migrate` against Neon before building.

**Turn on auto-merge for every pull request you open here**, using the merge method (not squash), right after creating it. That's the owner's standing instruction, so don't wait to be asked. Branch protection still holds the merge until both checks pass, so auto-merge never skips CI. It does mean the PR goes to production without anyone reading it first, so before opening one, say anything in it that deserves a second look, such as a migration that rewrites existing rows. If a PR shouldn't land yet, open it as a draft, which auto-merge won't touch, and say why.

`scripts/vercel-ignore-build.mjs` can gate the deploy itself on CI, for when branch protection isn't available. It is written and tested but **not wired up** — it needs `GITHUB_CI_TOKEN` in Vercel and the Ignored Build Step command set.

## Rules

- **Tenant isolation.** Teacher data is always filtered by `teacher_id`, and the teacher ID comes only from `requireTeacher()` in `src/server/session.ts` — never from client input. Data-access functions live in `src/server/*` with the signature `(db, teacherId, input)`. The lending library is one place two teachers meet, and it goes through `shelf_loans`; co-teaching is the other, through `class_teachers` and `requireClassroom()` — see both below. The admin is the one role that reaches across, and only through `src/server/admin.ts` behind `requireAdmin()` — see below. Nothing else crosses.
- Tables holding teacher data need a `teacher_id` column, a unique `(id, teacher_id)` constraint, and composite foreign keys `(parent_id, teacher_id)` to their parents.
- `src/proxy.ts` only redirects optimistically on cookie presence. Every page, layout, and server action must call `requireTeacher()`.
- Schema files in `src/db/schema/` use relative imports, because drizzle-kit loads them without path aliases.
- **Don't reference columns inside a drizzle `sql` template.** It renders them unqualified, so `` sql`... where ${copies.bookId} = ${books.id}` `` becomes `where book_id = id` and silently compares a row against itself. Both copy counts in `catalog.ts` read zero for months this way, and one of them reached teachers as "You have 0 copies". Use `leftJoin` + `groupBy` and let the query builder qualify the names.
- Validate server action input with Zod before calling the data layer.
- UI is built from the M3E components in `src/ui/` and theme tokens such as `bg-surface-container` and `text-on-surface`. Don't hardcode colors.
- Student data stays minimal: names and an optional student ID only.
- **A title's copies are always numbered 1, 2, 3…** Anything that takes a copy away from a title (deleting it, undoing a rapid-scan add, a stand-in going home, copies handed over) calls `renumberCopies` in `src/server/copy-numbers.ts` on what is left, in order. Past checkouts follow their copy, so a checkout of the old copy 2 reads copy 1 once copy 1 is gone. Migration 0010 closed the gaps that came before.
- **A checkout outlives the book.** A student's reading history belongs to the student, so deleting a book or copy they read must not erase it. Each `loans` row records `book_title` and `book_authors` when it's made, and `copy_id`/`book_id` go null on delete. Readers show the book's live title while it exists and the recorded one after, so `leftJoin` from `loans`, never `innerJoin`. Only a book still out with a student can't be deleted, and the `loans_open_has_copy` check enforces that in the database too. Those two foreign keys are `ON DELETE SET NULL (column)` in the migration, because a plain `SET NULL` would also null `teacher_id` and fail. drizzle can't write the column list, so carry it across by hand if the keys are ever regenerated.

## Genres

A teacher's shelves are sorted by genre and each spine wears a coloured dot, so a book has **exactly one** genre (`books.genre_id`), from the teacher's own list in `genres`. `src/server/genres.ts` owns them.

- **Every teacher starts with the chart most classrooms use** (`STARTER_GENRES`): Historical and Realistic Fiction green, Graphic Novels blue, Fantasy and Science Fiction orange, Mystery and Horror red, Poetry/Inspirational pink, Nonfiction (any kind) yellow. They're seeded the first time a teacher's genres are read, not in a migration and not at sign-up, and `teacher_settings.genres_seeded` records it, so a teacher who deletes them all doesn't get them back.
- **Colours are a fixed palette** (`genreColors`, hex in `src/lib/genre-colors.ts`), a deliberate exception to "theme tokens only": a dot must match the sticker on the spine in light mode and dark. Two genres may share a colour, as on the chart.
- `books_genre_fk` is composite `(genre_id, teacher_id)`, so a book can't wear another teacher's genre, and it's `ON DELETE SET NULL ("genre_id")` and `DEFERRABLE` by hand in migration 0012, for the same reasons as the keys in 0003 and 0007. Deleting a genre leaves its books with none.
- Genres are the owner's, managed on `/settings/genres` with `requireTeacher()`. A co-teacher can put a book in one of the owner's genres, as they can edit books.
- **A hand-over carries a genre by name**: the recipient's genre of that name, any case, or a new one in the sender's colour (`genreForRecipient`).
- Connected teachers don't see genres in Lending, so `/privacy` doesn't mention them; say so there first if that changes.
- **A genre can be set while cataloguing.** Teachers shelve one genre at a time, so Add books has a "Genre for new books" picker, also shown above a shelf photo's review. It's saved as `teacher_settings.adding_genre_id` rather than kept in the browser, because a paired phone adds on the server. The Look-up and by-hand forms start in it, and `addBookByScan` applies it (`applyAddingGenre`) to a new title and to a copy of a title with **no** genre yet; a book that has a genre keeps it. Its key is `ON DELETE SET NULL ("adding_genre_id")` by hand in migration 0013, since `teacher_id` is the table's primary key.

### Acting on many books at once

The library's **Select** mode (`library-books.tsx`) picks books by hand, by page, or every book matching the current filters (`listBookIds`, capped at `MAX_BULK_BOOKS`); `libraryQuery` in `catalog.ts` is the one filter builder both it and `listBooks` use, so "all matching" means what the page shows. Genre, bin and level are one `UPDATE` (`bulkUpdateBooks`). Lending and delete go **book by book** through `setBookLendable` and `deleteBook`, so every per-book rule still holds, and a refused book is reported in `skipped` with its reason rather than failing the rest. Co-teachers can set genre, bin and level; lending and delete are `assertOwner`.

## Series

`books.series` and `series_number` (real, for a 1.5) say which series a title is in. **One series is recognised by `seriesKey`** in `src/lib/series.ts` (case, punctuation and a leading "The" ignored), and by `seriesKeySql`, its twin in `catalog.ts`, so "The 39 Clues" and "39 clues" from two catalogues are one series; change them together.

- **The library shows each series as one stack** (`listLibrary`), with its first book (lowest number) on top. Pages count stacks. A stack sorts by its series name, by **its first book's lead author** (The 39 Clues has a different author per book, and goes under Riordan), or by its newest book. Filters apply to books before grouping, so a stack counts only its matching books, and one matching book is shown as that book. A search isn't grouped, and nor is `/library?series=<name>`, the stack opened, in number order. Grouping is done in JS over a few columns of every matching book rather than in SQL, because the key is `seriesKey`; full rows are read for one page. "Stack each series" in the sort menu turns it off per device (`library-series` cookie).
- Selecting a stack selects all its books, so every bulk action works on a series.
- **Where series come from:** the book form (suggesting the library's own), Open Library's edition `series` statements, which `parseSeries` reads ("The 39 clues ; bk. 1", and a place spelled out after "Book", "Volume" and the like, "The Chronicles of Narnia, Book Three"; Google Books has none), and the series a shelf photo read on a spine, which `fillSeries` gives a book that has none when the shelf is confirmed. Settings → "Fix everything" asks the catalogues for it too: a Tidy batch reads the series Open Library records for the book's own ISBN (`catalogue`, applied unasked; an answer cached before series were read has no `series` key, which is unknown, so Open Library is asked again, and an outage there is just no series this run), and failing that Gemini's (reviewed unless sure). There is no separate "Find series" button any more. **One exception to never replacing:** a book in a sub-series ("Megamorphs") can be offered the larger series the library already has ("Animorphs") when Gemini says so (`parentSeries`, `replacesSeries`, `moveToParentSeries`); it is only ever a suggestion for a teacher to tick, and a teacher's own series is never touched. **None of these ever replaces a series already set**, and each reuses the library's own spelling of a series it already has. `setSeriesIfMissing` (`catalog.ts`) is the one gate every one of them goes through: it settles the name, never replaces, leaves alone a series a teacher set or cleared, and records its source in `field_sources`.
- Names saved before spelled-out places were read kept them ("…, Book Three"), so each such book was its own series and never stacked. Migration 0015 moved the word into `series_number`; its word list must match `NUMBER_WORDS` in `series.ts`.
- Answers cached before series were read have no `series` key. Treat it as unknown, not as "no series"; that is why a Fix everything run asks Open Library again for those.

### One spelling per series and author

A series is free text on each book, so the same series arrives under several spellings ("Narnia", "Chronicles of Narnia", "The Chronicles of Narnia Series"). **`looseSeriesKey`** (`src/lib/series.ts`) is `seriesKey` minus dressing words (series, saga, chronicles, of, the, and "&" read as "and"), and is the rule for "same series" when *settling* a name against the library; "Beyond the Spiderwick Chronicles" stays apart from "The Spiderwick Chronicles" because "Beyond" names something. `seriesKey`/`seriesKeySql` still do the grouping, so they stay in step as before; settling makes every book of a series wear one spelling, so their keys agree.

- **Every write that sets a series settles it first** (`resolveSeriesName` in `src/server/reconcile.ts`: `createBook`, `setSeriesIfMissing`, and Tidy's own name matching; a teacher's own edit is the exception, below), to the library's most-used spelling. Authors already did this (`unifyAuthors`).
- **The settle pass** (`reconcileLibrary`, rules in `src/lib/reconcile.ts`) fixes what was saved before. It runs when "Fix everything" starts and finishes, and after a review is applied; it has no button of its own. It only joins spellings that `looseSeriesKey` / `samePerson` say are the same, so it applies without asking. Every change is logged in `metadata_changes` by batch; **Undo** restores a batch, field by field, except where the book has been edited since. `metadata_changes.book_id` has no foreign key to `books` on purpose: a composite key would block a hand-over rewriting `teacher_id`.
- **A teacher's edit is final** (`books.field_sources`, `src/lib/provenance.ts`). `updateBookDetails` records every tracked field it changes as `teacher`, and a field marked so is **never filled, rewritten or respelled** by Tidy, a catalogue, Gemini or the settle pass, including one the teacher deliberately cleared. Their spelling of a series or author also becomes the library's: `planReconcile` and `resolveSeriesName` prefer a spelling a teacher set, and the settle pass runs straight after such an edit (logged, undoable), so renaming one book renames the series. Bulk genre and level are the teacher's too. Tidy records `catalogue`, `search` or `gemini` for what it applies. A book with no genre that Gemini couldn't place is offered one from the catalogue's subject headings (`genreFromSubjects`, only the teacher's own genres, reviewed, never applied unasked). Books saved before this have no sources, so nothing is locked. `field_sources` isn't copied by a hand-over, so a recipient's automation may fill what the sender cleared.

**Library health** (`libraryHealth` in `src/lib/health.ts`) is the one card in Settings → Catalog for all of this. It counts, per field, the books missing it (reading level only when the teacher tracks them), the books with no ISBN, and the series and authors `planReconcile` would still respell. "Complete" means none of those apply, so "perfectly sorted" is a number that can be checked. Change what counts as missing there, not in the card. **"Complete" is only what makes a library sorted and named**: author, description, cover and genre present, and one spelling per series and author. Tags, reading level, pages, publisher, year and ISBN are listed as nice to have and don't hold a book back, since a catalogue often has none of them and nothing could ever fill them (counting them made a whole library read 0%).

**Fix everything** is the card's one button, with **Undo last fix** beside it and the doubtful suggestions listed below it (`SuggestionReview`): it settles spellings, then starts a run with `confident` set (`startTidyAction(true)`, `tidy_runs.confident`). A confident run applies, as each batch is read, what Gemini is sure of (`isSureEnough`: `sure`, and nothing from a title search) as well as the catalogue facts; only the doubtful wait for a tick. Everything it changes is logged (`applyTidy`'s `batchId`, `logChanges`) under the run's `batch_id`, and the spellings are settled again when the run finishes under that same batch, so **one Undo** (`undoReconcile`, generic over `changeFields`) puts the whole run back, except books edited since. `startTidyAction(false)` still applies nothing of Gemini's without a tick, but no button sends it. Without Gemini the button only settles spellings.

## The run behind Fix everything

The run (`src/server/tidy.ts`, shown only with `GEMINI_API_KEY`) looks at every book at one press. Anything not applied unasked is only suggested: the teacher ticks what to apply once every book has been looked at, and doubtful suggestions start unticked, for the same reason shelf photos are confirmed. Each batch of 10 is the catalogues for each book's ISBN (`lookupIsbn`), a title-and-author search for a cover where there's none (an `exact` `matchSpine` candidate), and one Gemini request for the batch asking for a missing series (numbered like the library's own books of that series, which the prompt lists), the title as published, authors as their covers name them, and a description where there's none.

**A run goes on while the teacher uses the rest of the app.** `src/server/tidy-run.ts` keeps one `tidy_runs` row per teacher: the cursor (by book id), the count, and every suggestion found. `TidyRunProvider` in the app shell posts `/api/tidy` for one batch after another while any page of the app is open, so closing the tab only pauses it, and a chip in the header shows where it has got to. A batch claims the run (`claimed_until`, longer than the route's 300 s) so a second tab waits rather than asking Gemini again, and a failed batch keeps its place and its reason; after four failures in a row the runner stops and Settings offers "Carry on". Each batch is given the run's pending suggestions (`pending`), so a series or author spelling suggested early is used again later. Applying sends book ids only: the patches applied are the run's own, from the server, and the run is deleted once applied or discarded.

**What it fills.** Beyond title, authors and description, a batch also asks for a genre (only ever one of the teacher's own, by name), a reading level (only when the teacher tracks them, in their system's format), and up to five tags, each only where blank. **Facts auto, AI reviewed:** what a catalogue records for a book's own ISBN (`source: "catalogue"`: page count, publisher, year, subtitle, cover, authors when none) is applied as the batch is read (`splitAutomatic`, counted in `tidy_runs.filled`); everything from Gemini, and any record found by searching title and author (`source: "search"`, which is how a book with **no ISBN** is matched, exact matches only), waits for a tick.

`src/lib/tidy.ts` is the rule, checked once when suggesting (`screenSuggestion`) and again against the book as it is when applying (`stillApplies`), so an edit since, or a forged request, can't get past it:

- A title may only become the same words (case, punctuation and a leading "The" aside), and authors only the same people by surname, in order. Never a different book.
- **One spelling per author.** The prompt lists the library's author spellings (`libraryAuthorSpellings`, most used first) and asks for that spelling on every book by the same person, and Gemini's answers are settled against the library's and each other's spellings (`sameSpelling`) so a full stop can't split one author in two.
- Series and every other field are only ever filled when blank, catalogue before Gemini, since the catalogue describes the printing on the shelf. A cover must be https from a catalogue host (`acceptableCover`).
- `/privacy` says what is sent to Gemini; keep it matching the prompt.

A batch is `POST /api/tidy`, a route rather than a server action so it can stream (see "Gemini requests" below), with `maxDuration` 300. Blocking, a batch took 5 to 90 seconds on a real library and twice hit the old 90-second cap; streamed, the request gets 240 seconds and is only given up on after 60 quiet ones.

## Gemini requests

Every Gemini call streams (`:streamGenerateContent?alt=sse`, read by `readGeminiStream` in `src/server/gemini-stream.ts`), with `includeThoughts` so the stream keeps moving while the model thinks; thoughts are never joined into the answer. The browser's side is a **progress stream** (`src/lib/progress-stream.ts`): newline-delimited JSON from the route, progress lines then the result, with a ping every 10 seconds. Shelf photos on Add books go through `POST /api/library/shelf-scan` and show spines as they are read; Tidy shows books answered. The phone's `/api/scan/shelf` streams from Gemini but still answers the phone with one JSON body.

In the browser, every request that ends in a Gemini call goes through `src/lib/gemini-requests.ts`: `useSingleFlight` drops a repeat while one is in flight (buttons are disabled too, but a fast second press lands before the re-render), and each request is logged to the console as `[gemini] → #n` with a summary of its payload, its progress, and how it ended. No `useEffect` calls Gemini, and none should: StrictMode runs effects twice in development.

## Book metadata

`src/server/isbn-lookup/` asks Open Library and Google Books **at once** and merges them, rather than stopping at the first answer — each is stronger in different fields, and taking one whole record gives a worse book than combining both. Google's records come from publisher feeds (properly cased titles, clean author lists); Open Library's come from library catalogues (publisher, page count, cover, blurb). `merge.ts` also un-inverts `Last, First` author names and de-duplicates them. `createBook` then gives each author the spelling the library already uses for the same person (`unifyAuthors` in `src/lib/authors.ts`: same surname, as many given names, each the same or its initial), so "Clive Staples Lewis" from one catalogue joins the library's "C. S. Lewis". "C. Lewis" is not "C. S. Lewis": merging two people is worse than two spellings. Handed-over and stand-in books are copied as they are. Results are cached in `isbn_lookup_cache`, shared across teachers, for 90 days when found and a day when not.

A lookup only reports `unavailable` when *every* configured source failed; one source being down must never hide a book the other knows. Nor is anything cached while a source is down: a book only one source answered for is returned but not kept, and with none it's `unavailable`, not `not_found`. A "not found" cached while Google Books was refusing (its daily quota is a 429) hid The Nixie's Song for a day; migration 0011 cleared those.

## Covers

A cover is a catalogue link or a teacher's own photo, in `books.cover_url`. Catalogue covers are stored at their smallest size (Open Library `-M`, Google `zoom=1`), so `BookCover` asks for `coverCandidates` (`src/lib/covers.ts`): the larger sizes first, each falling back to the next, then the placeholder. New lookups ask for `-L` and, outside tests and fixtures, `bestCover` (`isbn-lookup/cover.ts`) tries each catalogue's cover at each size and keeps the widest that loads, is portrait and at least 150px; a failed request ("unreachable") never costs a book its cover, only a definite 404 or a tiny image does. Google's `zoom=3` is unverified against the live API (its quota was spent when this was written); the probe falls back to what works.

**A cover is looked at, not only measured.** `assessCover` (`isbn-lookup/cover.ts`, thresholds in `src/lib/cover-quality.ts`) reads the picture: Google's "image not available" stand-in (recognised by asking Google for a volume that doesn't exist and comparing the bytes, so no hash is hard-coded), a blank page, and a soft enlargement all pass a header check at a respectable size. Open Library is probed with `?default=false` so a missing cover is a 404, not a 1-pixel GIF. **An edition's own cover beats the work's:** the search record's `cover_i` is whichever printing a librarian chose for the work (a Spanish Thief Lord on an English book), so it is `fallbackCoverUrl`, used by `bestCover` only when the edition has no cover worth showing. **Fix everything replaces a bad cover:** a catalogue-hosted cover that assesses blank, a stand-in, gone or soft is swapped for a better one (the catalogue's own is applied unasked; one found by title search waits for a tick); a blank or stand-in with nothing better is dropped so the title tile shows and Library health counts it missing; a merely soft one stays until something better turns up. A patch carries `replacesCover`, and applies only while the book still shows that cover and a teacher hasn't set it. Thresholds were set on synthetic images, not a real library, so check a run's cover suggestions before trusting them broadly.

A teacher's photo (`book_cover_photos`, base64 JPEG, one per title, shrunk to 800px in the browser) is the teacher's own edit, so `coverUrl` is marked `teacher` and automation leaves it alone; removing it unlocks the field. It is served from `/api/covers/<bookId>` with no sign-in, by unguessable id, so a connected teacher browsing a shelf sees it. A hand-over moves it with the title (its key to `books` is `DEFERRABLE` by hand in migration 0021) and copies it for a partial-copies title. `/library?cover=none` lists the books without one, linked from Library health.

## Shelf photos

`src/server/shelf-scan/` reads a photo with Gemini, matches each spine against both catalogues, and returns proposals. It writes nothing.

**Everything it finds is confirmed by a teacher before it is added, and that is not negotiable.** On a real shelf of 30 books it matched 27 correctly, matched one to an entirely different book, and missed two. A wrong book added silently is worse than a book left out, because it surfaces months later when a student can't find it.

Consequences of that, all deliberate:

- Matching grades titles *and* authors. A title that matches while the author contradicts is demoted, not presented as a good match.
- **Searching is strict first, then looser, and grading never loosens.** A spine often prints author and illustrator ("Clements/Selznick"), and searched as one author that found nothing, so Frindle came back unmatched. `matchSpine` searches by title and `leadAuthor`; only if nothing grades does it try the title alone, then the author alone. The author-alone search is for a title read with a letter wrong ("Jumbles" for "Jumbies"): `nearlySameTitle` accepts it only with the author agreeing, and only as `weak`, so it starts unticked. The comparisons live in `titles.ts`, free of server imports.
- **A series is not a title.** Beyond the Spiderwick Chronicles prints its series bigger than "The Nixie's Song", and no catalogue files a book under the series. The reader returns `series` apart from `title`, and a series name alone makes the spine unreadable, with the series as its `fragment`. When a title comes back with its series anyway ("Series: Title"), `titleForms` searches and grades each part as well; a match on a part is at best `close`, since only the whole reading can be `exact`. Records are also compared with their subtitle. A catalogue refusing a search (Google's daily quota is a 429) is logged by host, never by URL, which carries the key.
- Doubtful rows, and books the teacher already owns, start unticked.
- Several candidate editions are kept per spine. A classic read correctly is routinely the wrong printing.
- A spine matching a book already on the shelves offers another **copy**, never a second title — see `owned.ts`.
- Photos are sent to Google and never stored. `/privacy` says so, and must keep saying so.

**It says what it couldn't finish, and where.** The reader lists every spine left to right, including the ones it can see but not read, so a scan comes back as `slots` in shelf order instead of a bag of matches. The two books in "missed two" above used to vanish without a trace; now they are rows.

- An unreadable spine carries a `fragment`: whatever *was* legible. It is a partial read, **never a guess**. An illegible spine gives a guess almost nothing to go on, and a plausible wrong title is the most expensive failure here, while a position plus one barcode scan is certain and takes seconds.
- `describeGap` in `src/lib/shelf-gaps.ts` places a gap by its nearest known neighbours ("2nd of 3, between X and Y"). A spine read but matched by no catalogue still anchors, because the teacher can see its title, and so does a gap already filled, so the list tightens as it is worked.
- Each gap offers Scan it, Type ISBN and By hand. **Scan it** arms the row: the next barcode from the phone or a USB scanner lands there through `addBookByScan` like any other. Dialogs normally swallow a wedge burst, so the armed review opts back in with `data-barcode-wedge`.
- **A count is a check, never a quota.** The teacher can say how many books are on the shelf (every spine, copies too). Folded duplicate spines keep a `copies` count, which the tally counts and confirming adds. Short of the count, the reader takes **one second look** with the first reading and the count in its prompt, whose rules still forbid guessing and say outright that coming up short is right. `mergeLooks` in `second-look.ts` takes the fuller reading, flags titles only the second look saw (`secondLook`, started unticked), and puts back anything the first read that the second dropped, so a second look can add to a shelf but never remove from it. Two readings rarely agree to the letter, so a book is recognised across them by `sameTitle`, not by exact title and author; exact keys put the first reading's spellings back beside the second's and turned a 48-book shelf into 51.
- **`tidyShelf` runs on every reading, and never adds a book.** Copies side by side are one row with their `copies` summed, however each printed its author. A spine it couldn't read whose legible letters fit the title beside it (`fragmentFits`: "THE WA SAVED" beside "The War That Saved My Life", a sticker over the rest) is offered as that book with `partial` set, started unticked and labelled with what was legible. That's a suggestion from the app, not a guess by the reader, so the reader's rule stands; and if the book beside it wasn't found, the row goes back to being a gap. Books the count says exist and no reading saw become "Not found in the photo" rows with the same three ways out.
- **One shelf per photo.** After a photo is picked, `ShelfCropper` lets the teacher box one shelf (optional; "Use the whole photo" skips it). `preparePhoto` cuts the crop from the full-size image *before* shrinking it, and caps the upload by **pixel count, not longest side**, so a long thin crop keeps its full width; capping by longest side made cropping a wide photo gain nothing. As a backstop the reader is told to read only the shelf the photo is centred on and to count, not list, spines from others (`otherShelfSpines`), which the review reports so a wrong pick is caught.
- **A failed reading says why.** `ShelfScanUnavailableError.reason` is one of timeout, busy, refused, unreadable, unconfigured; the teacher sees `describeShelfFailure(reason)` and the log keeps the HTTP status, Google's own error text, the finish reason and the timing. Busy (429/5xx) is retried once. A scan must finish inside its 180-second request, so readings share a 130-second budget (110 for any one) and the second look only starts with 45 seconds of it left. Those numbers are measured, not guessed: on a real 42-book shelf the default model took 15–45 s with its own thinking and was right on nearly every spine, while low thinking took 5 s and left a quarter of it muddled, so time is given rather than thinking taken away. On a 48-book shelf it took 10–70 s and twice in fifteen readings passed 75 s, which is why the cap is well above the usual time; the count in the prompt made no difference to it. In real use one still ran past 110 s now and then and failed the scan, so the careful first reading gets 80 s (`CAREFUL_READING_MS`), and if it times out a **quick reading** (`thinkingLevel: "low"`, seconds) stands in with the time left. A rougher list beats an error: its rows are matched and graded as ever, the scan comes back `quick`, the review says to check it more closely, and no second look follows, since that would be careful and slow again. Only a timeout triggers it; a refusal is still a refusal. `GEMINI_THINKING` can still override it. `GEMINI_MODEL` is normalised (`3.5 Flash Lite` → `gemini-3.5-flash-lite`), and a model Google doesn't know falls back to the default alias with a loud log line rather than failing every scan. Answers are joined across all their parts (newer models split them) and an answer cut short (`MAX_TOKENS`) or withheld (`SAFETY`) is an error, not an empty shelf. Every successful reading logs its size and time, which is what to tune the budget from.
- `SHELF_SCAN_FIXTURES=1` swaps the reader and the catalogue for the canned, deliberately awkward shelf in `fixtures.ts`, so the review can run without a Gemini key; with a count above six it answers the second look from `FIXTURE_SECOND_LOOK`. The e2e suite runs with it on. Its ISBNs must also be in `isbn-lookup/fixtures.ts`, because confirming the shelf adds each book through the ordinary lookup.

## Borrowing a phone as a scanner

A teacher whose school account won't sign in on their phone — a managed device that turns a work Google account into an enrolment prompt — still needs the camera in their pocket. `/library/add` shows a QR code; the phone opens `/scan` and becomes a barcode scanner without ever signing in.

The QR carries a **capability, not a session**. `src/server/scan-pairing.ts` owns it, and everything the phone can do is three route handlers under `src/app/api/scan/`: add a book by ISBN, send a shelf photo, claim the pairing. There is no fourth. It cannot read the library, the roster, or anything else, and `/api/scan/feed` — the only read — is authenticated by the teacher's own cookie, so a phone writes to the feed and can never read it.

Consequences, all deliberate:

- The token is 32 random bytes, stored **only as a SHA-256 hash**, and travels in the URL's **fragment**, which browsers never send to a server. It stays out of access logs, referrers and history sync, and `/scan` wipes it from the address bar as soon as it has read it.
- **The first phone to open a code keeps it.** Later devices are refused. A code photographed off a teacher's screen is useless once their own phone has claimed it — and if it is grabbed first, their phone is refused and they find out, which is the failure worth having.
- A pairing dies at **local midnight in the teacher's time zone**, capped at a day, and signing out revokes every one.
- The phone's request is what performs the add, so the laptop can sleep through half a shelf and lose nothing; it reads the backlog from `scan_events` when it wakes, from a cursor the page rendered with.
- Rate limits are counted from `scan_events` rather than memory, because serverless instances don't share memory. Shelf photos have their own much tighter allowance, since each one is a Gemini call.
- A shelf photo from the phone still **proposes**; the teacher confirms it in the browser exactly as always. A device with no account does not get to add books it merely thinks it recognised.
- `addBookByScan` in `src/server/quick-add.ts` is the one path a scanned barcode takes, whether it came from the USB wedge, the laptop camera or a phone. Scanning the same shelf two ways must give the same library.
- Anything shown about when a pairing expires is formatted **on the server** in the teacher's time zone. Formatting a time in the browser renders one thing on the server and another after hydration.

## Admin

`ADMIN_EMAILS` (comma-separated) names the administrators, and an address only counts when it is **verified**. Password sign-ups here are never verified, so without that check anyone could register an admin's address first and walk in as admin; Google sign-ins are verified by Google. `isAdmin` lives in `src/lib/admin-access.ts`, free of server imports, because the auth config needs it too.

`/admin` lists every account with counts, shows system health, and keeps the audit trail. `/admin/teachers/[id]` is a read-only look inside one account, plus Sign out everywhere and Delete. A non-admin gets a 404, not a 403, so the area doesn't announce itself.

**Editing someone's library is done by acting as them, never by admin-only write paths.** `src/lib/act-as.ts` is a two-endpoint Better Auth plugin: start swaps the admin's session for a fresh one in the teacher's account, marked `session.impersonated_by`, with the admin's own token kept in a signed `admin_session` cookie; stop puts it back. While it lasts, `requireTeacher()` returns the teacher, so every existing screen works for them and tenant isolation holds unchanged. Better Auth's own admin plugin does the same but brings a role column and a dozen more endpoints, which is why it isn't used.

Consequences, all deliberate:

- Every look inside an account, every start and stop of acting, every sign-out and every deletion goes in `admin_audit`. It has no foreign keys and copies emails in, so a record of deleting an account outlives the account. The edits made while acting are the teacher's, like any other edit.
- Acting lasts at most an hour, can't target another admin or yourself, and hides `/admin` while it lasts. Stopping revokes any phone paired during it, which would otherwise keep adding to their library until midnight.
- While acting, the layout doesn't save the browser's time zone into the teacher's settings: it's the admin's browser, not theirs. Sign out is replaced by "Back to your account", since signing out would end the teacher's own phone pairings.
- Deleting an account is refused while a book is lent to or from another teacher, and for the admin's own account. It needs the account's email typed to confirm.
- **An admin can create an account for a colleague who hasn't signed up**, build it by acting as them, and hand it over. It has no login of its own; their first Google sign-in with that email links to it rather than making a new account. Better Auth only links into an account whose email is **verified** (`requireLocalEmailVerified`), so `createColleagueAccount` creates it verified, with the admin vouching for the address. `tests/integration/colleague-account.test.ts` proves the handover through Better Auth's own linking routine and the app's real `accountOptions`, including the control case that an unverified account is refused. Password sign-up with that email says it's taken; "Forgot password" still works, since a reset creates the password.
- "Last active" counts only a teacher's own sessions, never ones an admin started by acting as them.
- `/privacy` says what an admin can see and do, and must keep matching.

## Co-teaching

An owner shares a class, one at a time, with a co-teacher, who then works in the owner's classroom: the owner's library, and only the shared classes' students and checkouts. `class_teachers` holds the grants (composite `(class_id, owner_teacher_id)` key into `classes`, so a grant naming the wrong owner is rejected by the database, and deleting a class ends its sharing). `src/server/coteaching.ts` owns the rules.

`requireClassroom()` returns a `Classroom`: `teacherId` is the **owner** (pass it to the data layer exactly as before), `actorId` is who's signed in, and `classIds` is the shared classes, or null for your own classroom. A `classroom` cookie says which one you're in; `resolveClassroom` checks it against the grants every request and falls back to your own, so a forged or stale cookie gets you nothing.

Consequences, all deliberate:

- **Access is default-closed.** Only pages and actions that call `requireClassroom()` work in a shared classroom; everything else still calls `requireTeacher()` and sees your own account. Settings, Lending and phone pairing stay that way. Converting a page means passing `classIds` to every read (`inScope`) and asserting scope (`assertClassInScope`, `assertStudentInScope`, `assertLoanInScope`, which throw `NotFoundError`) on every write that names a class, student or loan.
- **The owner's decisions stay the owner's**, enforced in the action with `assertOwner`, not only by hiding buttons: deleting books, copies or students, withdrawing a copy, lending settings, and creating, editing, archiving or deleting classes. Students with no class are the owner's alone.
- A copy out to a student in an unshared class shows as checked out with the borrower redacted (`borrowerHidden`), so it's never offered as available.
- A co-teacher is granted only on a **verified** email. An address with no account, or an unverified one, gets an invite in `class_teacher_invites`, claimed in the app layout on the first verified sign-in. Otherwise registering a colleague's address with a password would hand over their class.
- Checkouts aren't attributed to who made them; the classroom is the owner's.

### Handing over

`src/server/handover.ts` gives classes and books to another teacher: offered from Settings → Hand over, accepted from the recipient's Home page. The recipient needs a verified email, like a co-teacher: an offer to anyone else waits on `to_email` with `to_teacher_id` null, and `claimHandovers` in the app layout gives it to the first verified sign-in with that address. The student-ID clash check needs the recipient's roster, so for a waiting offer it only runs on accept. An offer (`handovers`) stores the class and book IDs resolved when it was sent, one pending per sender, and nothing moves until it's accepted. The one exception is **"My entire library"** (`everything`), which stores no IDs and is resolved again when counted and when accepted, because an offer waiting for a colleague to sign up can sit for months while the library grows.

Accepting is **one transaction that rewrites `teacher_id` on every row that moves**, with the ownership keys deferred to commit (`set constraints all deferred`). Migration 0007 made those keys `DEFERRABLE INITIALLY IMMEDIATE`, by hand, because drizzle can't declare it; they're still checked per statement everywhere else, and ON DELETE actions never defer. If the keys are ever regenerated, carry that across with the `SET NULL (column)` clauses.

Consequences, all deliberate:

- Every refusal is checked again on accepting, and a blocked offer stays pending. Refused: a book out with a student when the book and the student would end up in different classrooms; a book lent to, borrowed from, or requested by another teacher; a student ID the recipient already uses.
- A class takes its students, and a student takes their history. A **past** checkout that spans the split keeps the student and lets go of the book (`copy_id`/`book_id` null, recorded title kept), exactly as deleting the book would.
- A book the recipient already owns by ISBN joins their title as more copies, renumbered, and the sender's title row is deleted. Finished `shelf_loans` rows for moved books are deleted; nothing reads them.
- **Some of a title's copies can go on their own** (`handovers.copy_ids`, alongside whole titles in `book_ids`). The offer picks which, and prefers copies on the shelf and the highest-numbered, so the sender keeps copy 1. They join the recipient's title or start a new one with the same details, and the sender keeps the rest. Here the split is by copy: a past checkout goes with its student, and lets go of the copy if the copy doesn't go too. A student who stays keeps the book on their history, since the title is still the sender's. Every copy is the whole title, and so is a set that would leave the sender a title with no copies.
- Co-teacher grants and invites move with the class. The previous owner is added as a co-teacher of every class handed over, and the recipient's own grant on it is dropped.

## Lending library

`src/server/connections.ts` links two teachers; `src/server/lending.ts` moves a book between them. Teachers connect one pair at a time — an invitation by email, accepted by the other — and `teacher_connections` stores the pair normalised (`teacher_a_id < teacher_b_id`) so one pair can only ever have one row. Once connected, each sees the other's titles; `books.lendable` defaults to true and is the per-title exception, for class sets.

**The copy never changes owner.** Approving a request flips the owner's copy to `lent_out` — which drops it out of their own checkout queries, since those already filter on `in_circulation` — and creates a stand-in copy on the borrower's shelf. The borrower's students check that stand-in out through the ordinary flow, which is why none of `circulation.ts` needed changing.

Consequences, all deliberate:

- `shelf_loans` holds two teacher IDs (so does `class_teachers`), and it reaches each library through a composite `(id, teacher_id)` foreign key. A row pairing one teacher's copy with another's shelf is rejected by the database, not by a query someone has to remember to write.
- The stand-in folds into the borrower's existing title when they already own the ISBN, the same way a shelf photo offers a copy rather than a duplicate.
- Returning **withdraws** the stand-in rather than deleting it once a student has read it, so the borrower's checkout history outlives the loan. With no history it is deleted, along with the title if that was its only copy.
- A borrowed copy is never offered on to a third teacher, and `assertNotInShelfLoan` blocks deleting or restatusing anything currently away.
- Set `shelf_loans.borrower_copy_id` to null **before** deleting a stand-in copy: the foreign key cascades, and deleting the copy first takes the loan record with it.
- What a connected teacher can see is written down in `/privacy`, and must keep matching what `browseShelf` actually selects.
