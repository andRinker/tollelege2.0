import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { judgeCover } from "@/lib/cover-quality";
import { genreFromSubjects, screenSuggestion, splitAutomatic, stillApplies, type TidyBook } from "@/lib/tidy";
import { assessCover, bestCover } from "@/server/isbn-lookup/cover";

const W = 300;
const H = 450;

/** Stripes and blocks like a cover has: plenty of edges. */
async function busyCover(block = 6): Promise<Uint8Array> {
  const raw = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const on = (Math.floor(x / block) + Math.floor(y / block)) % 2 === 0;
      raw.set(on ? [230, 40, 40] : [20, 20, 120], (y * W + x) * 3);
    }
  }
  return new Uint8Array(await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg().toBuffer());
}
const blankCover = async () =>
  new Uint8Array(await sharp({ create: { width: W, height: H, channels: 3, background: "#f4f4f4" } }).png().toBuffer());
async function softCover(): Promise<Uint8Array> {
  return new Uint8Array(await sharp(await busyCover(60)).blur(10).jpeg().toBuffer());
}

const serve = (images: Record<string, Uint8Array | number>): typeof fetch =>
  (async (input: RequestInfo | URL) => {
    const image = images[String(input).replace("?default=false", "")];
    if (image === undefined) throw new Error("offline");
    return typeof image === "number" ? new Response("no", { status: image }) : new Response(image.slice());
  }) as typeof fetch;

describe("judging a cover from its measurements", () => {
  it("rejects the small, the blank and the soft, and keeps a busy one", () => {
    expect(judgeCover({ width: 100, height: 150, spread: 60, sharpness: 500 })).toBe("small");
    expect(judgeCover({ width: 300, height: 450, spread: 2, sharpness: 500 })).toBe("blank");
    expect(judgeCover({ width: 300, height: 450, spread: 60, sharpness: 3 })).toBe("blurry");
    expect(judgeCover({ width: 300, height: 450, spread: 60, sharpness: 500 })).toBe("ok");
  });
});

describe("looking at a cover's picture", () => {
  it("passes a real-looking cover, and fails a blank page and a soft enlargement", async () => {
    const fetchFn = serve({ "https://a/busy": await busyCover(), "https://a/blank": await blankCover(), "https://a/soft": await softCover(), "https://a/gone": 404, "https://a/down": 503 });
    expect(await assessCover("https://a/busy", fetchFn)).toBe("ok");
    expect(await assessCover("https://a/blank", fetchFn)).toBe("blank");
    expect(await assessCover("https://a/soft", fetchFn)).toBe("blurry");
    expect(await assessCover("https://a/gone", fetchFn)).toBe("gone");
    // Nothing says an outage is a bad cover.
    expect(await assessCover("https://a/down", fetchFn)).toBe("unknown");
    expect(await assessCover("https://a/offline", fetchFn)).toBe("unknown");
  });

  it("knows Google's own 'image not available' picture by asking it for a book that doesn't exist", async () => {
    const standIn = await busyCover();
    const real = new Uint8Array(await sharp(await busyCover()).rotate(90).jpeg().toBuffer());
    const fetchFn = serve({
      "https://books.google.com/books/content?id=zzzzzzzzzzzz&printsec=frontcover&img=1&zoom=3": standIn,
      "https://books.google.com/books/content?id=missing&zoom=3": standIn,
      "https://books.google.com/books/content?id=real&zoom=3": real,
    });
    expect(await assessCover("https://books.google.com/books/content?id=missing&zoom=3", fetchFn)).toBe("placeholder");
    expect(await assessCover("https://books.google.com/books/content?id=real&zoom=3", fetchFn)).toBe("ok");
  });

  it("keeps a cover of this edition over the work's, and uses the work's only when this edition has none", async () => {
    const good = await busyCover();
    const fetchFn = serve({
      "https://covers.openlibrary.org/b/id/1-L.jpg": good,
      "https://covers.openlibrary.org/b/id/2-L.jpg": good,
      "https://covers.openlibrary.org/b/id/3-L.jpg": await blankCover(),
    });
    expect(await bestCover(["https://covers.openlibrary.org/b/id/1-L.jpg"], fetchFn, ["https://covers.openlibrary.org/b/id/2-L.jpg"])).toBe("https://covers.openlibrary.org/b/id/1-L.jpg");
    expect(await bestCover(["https://covers.openlibrary.org/b/id/3-L.jpg"], fetchFn, ["https://covers.openlibrary.org/b/id/2-L.jpg"])).toBe("https://covers.openlibrary.org/b/id/2-L.jpg");
    expect(await bestCover(["https://covers.openlibrary.org/b/id/3-L.jpg"], fetchFn)).toBeNull();
  });
});

const book = (overrides: Partial<TidyBook> = {}): TidyBook => ({
  id: "b1",
  isbn13: "9780000000001",
  title: "Back to Before",
  subtitle: null,
  authors: ["K. A. Applegate"],
  description: "A book.",
  coverUrl: "https://covers.openlibrary.org/b/id/9-L.jpg",
  publisher: "Scholastic",
  publishedYear: 2000,
  pageCount: 200,
  series: null,
  seriesNumber: null,
  readingLevel: null,
  tags: ["x"],
  genreId: "g",
  locked: [],
  ...overrides,
});

describe("replacing a cover that is no good", () => {
  const weak = { url: "https://covers.openlibrary.org/b/id/9-L.jpg", drop: true };

  it("swaps in a better catalogue cover, applied unasked, and leaves a teacher's own alone", () => {
    const suggestion = screenSuggestion(book(), { catalogue: { weakCover: weak, coverUrl: "https://covers.openlibrary.org/b/id/10-L.jpg" } })!;
    expect(suggestion.patch).toMatchObject({ coverUrl: "https://covers.openlibrary.org/b/id/10-L.jpg", replacesCover: weak.url });
    expect(splitAutomatic(suggestion).automatic.coverUrl).toBe("https://covers.openlibrary.org/b/id/10-L.jpg");
    expect(screenSuggestion(book({ locked: ["coverUrl"] }), { catalogue: { weakCover: weak, coverUrl: "https://covers.openlibrary.org/b/id/10-L.jpg" } })).toBeNull();
  });

  it("drops a stand-in when nothing better exists, but only offers a better one found by searching", () => {
    const dropped = screenSuggestion(book(), { catalogue: { weakCover: weak } })!;
    expect(dropped.patch.coverUrl).toBe("");
    const searched = screenSuggestion(book(), { catalogue: { weakCover: weak, coverUrl: "https://covers.openlibrary.org/b/id/10-L.jpg", searched: ["coverUrl"] } })!;
    expect(splitAutomatic(searched)).toMatchObject({ automatic: {}, review: { patch: { replacesCover: weak.url } } });
    // A soft cover with nothing better stays as it is.
    expect(screenSuggestion(book(), { catalogue: { weakCover: { ...weak, drop: false } } })).toBeNull();
  });

  it("applies only while the book still shows the cover it was found for", () => {
    const patch = { coverUrl: "https://covers.openlibrary.org/b/id/10-L.jpg", replacesCover: weak.url };
    expect(stillApplies(book(), patch).coverUrl).toBe(patch.coverUrl);
    expect(stillApplies(book({ coverUrl: "https://covers.openlibrary.org/b/id/77-L.jpg" }), patch).coverUrl).toBeUndefined();
    expect(stillApplies(book({ coverUrl: "/api/covers/0b0c7b0e-4c52-4d8b-9f79-3f4d9f0b2c11?v=1" }), { coverUrl: patch.coverUrl, replacesCover: "/api/covers/0b0c7b0e-4c52-4d8b-9f79-3f4d9f0b2c11?v=1" }).coverUrl).toBeUndefined();
    expect(stillApplies(book(), { coverUrl: "https://evil.example/x.jpg", replacesCover: weak.url }).coverUrl).toBeUndefined();
  });
});

describe("a sub-series joins the larger series", () => {
  it("offers the library's own larger series, replacing the sub-series, as a suggestion", () => {
    const megamorphs = book({ series: "Megamorphs", seriesNumber: 3 });
    const suggestion = screenSuggestion(megamorphs, { gemini: { parentSeries: "animorphs", sure: true }, knownSeries: ["Animorphs", "Megamorphs"] })!;
    expect(suggestion.patch).toMatchObject({ series: { name: "Animorphs" }, replacesSeries: "Megamorphs" });
    expect(splitAutomatic(suggestion).automatic.series).toBeUndefined();
    expect(stillApplies(megamorphs, suggestion.patch).series?.name).toBe("Animorphs");
    // Not for a series the library doesn't have, a teacher's own, or a book now in another series.
    expect(screenSuggestion(megamorphs, { gemini: { parentSeries: "Something Else" }, knownSeries: ["Animorphs"] })).toBeNull();
    expect(screenSuggestion(book({ series: "Megamorphs", locked: ["series"] }), { gemini: { parentSeries: "Animorphs" }, knownSeries: ["Animorphs"] })).toBeNull();
    expect(stillApplies(book({ series: "Other" }), suggestion.patch).series).toBeUndefined();
  });
});

describe("a genre from the catalogue's subjects", () => {
  const genres = ["Historical and Realistic Fiction", "Graphic Novels", "Fantasy and Science Fiction", "Mystery and Horror", "Poetry/Inspirational", "Nonfiction (any kind)"];

  it("files a book under the teacher's own genre, and leaves the unclear alone", () => {
    expect(genreFromSubjects(["Juvenile Fiction / Fantasy & Magic"], genres)).toBe("Fantasy and Science Fiction");
    expect(genreFromSubjects(["Juvenile Fiction / Mysteries & Detective Stories"], genres)).toBe("Mystery and Horror");
    expect(genreFromSubjects(["Juvenile Nonfiction / Biography & Autobiography"], genres)).toBe("Nonfiction (any kind)");
    expect(genreFromSubjects(["Juvenile Nonfiction / History / United States / Civil War"], genres)).toBe("Nonfiction (any kind)");
    expect(genreFromSubjects(["Juvenile Fiction / Historical / Civil War"], genres)).toBe("Historical and Realistic Fiction");
    expect(genreFromSubjects(["Juvenile Fiction"], genres)).toBeNull();
    expect(genreFromSubjects(["Fantasy"], ["Adventure"])).toBeNull();
  });

  it("offers it for review when Gemini had none", () => {
    const suggestion = screenSuggestion(book({ genreId: null }), { catalogue: { categories: ["Juvenile Fiction / Fantasy & Magic"] }, genres })!;
    expect(suggestion.patch.genre).toBe("Fantasy and Science Fiction");
    expect(splitAutomatic(suggestion).automatic.genre).toBeUndefined();
    const gemini = screenSuggestion(book({ genreId: null }), { catalogue: { categories: ["Fantasy"] }, gemini: { genre: "Mystery and Horror" }, genres })!;
    expect(gemini.patch.genre).toBe("Mystery and Horror");
  });
});
