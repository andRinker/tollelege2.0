import { createHash } from "node:crypto";
import sharp from "sharp";
import { coverCandidates } from "@/lib/covers";
import { type CoverStats, judgeCover } from "@/lib/cover-quality";
import type { Fetch } from "./sources";

const TIMEOUT_MS = 4000;
/** Enough of any image to read its size from the header. */
const HEADER_BYTES = 64 * 1024;
/** Below this a cover is a thumbnail or a "no image" stub, and blurs wherever it's shown. */
const MIN_WIDTH = 150;

export type ImageSize = { width: number; height: number };

/** Width and height read from the start of a JPEG, PNG or GIF; null for anything else. */
export function imageSize(bytes: Uint8Array): ImageSize | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length > 24 && view.getUint32(0) === 0x89504e47) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length > 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      const marker = bytes[offset + 1];
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      // Start-of-frame markers carry the size; the rest are skipped by their length.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) };
      }
      offset += 2 + view.getUint16(offset + 2);
    }
  }
  return null;
}

export type CoverProbe = { status: "ok"; size: ImageSize } | { status: "bad" } | { status: "unreachable" };

/**
 * Whether a cover link is worth keeping. "Bad" is a definite answer (gone, not an image, or too
 * small to show well); "unreachable" is a failed request, which says nothing about the cover, so
 * an outage never costs a book its cover.
 */
export async function probeCover(url: string, fetchFn: Fetch = fetch): Promise<CoverProbe> {
  try {
    const response = await fetchFn(probeAddress(url), {
      headers: { Range: `bytes=0-${HEADER_BYTES - 1}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "follow",
    });
    if (response.status === 404 || response.status === 403 || response.status === 410) return { status: "bad" };
    if (!response.ok) return { status: "unreachable" };
    const bytes = new Uint8Array(await response.arrayBuffer()).subarray(0, HEADER_BYTES);
    const size = imageSize(bytes);
    if (!size || size.width < MIN_WIDTH || size.height < MIN_WIDTH) return { status: "bad" };
    // A cover is portrait or near square; a wide banner is a different image altogether.
    if (size.width > size.height * 1.3) return { status: "bad" };
    return { status: "ok", size };
  } catch {
    return { status: "unreachable" };
  }
}

/**
 * Open Library answers a missing cover with a 1-pixel GIF unless asked for a real 404, and a
 * picture that "loads" is all a browser can tell. Only the probe asks; stored addresses stay as
 * they are, since a cover that passed has an image behind it.
 */
function probeAddress(url: string): string {
  if (/^https:\/\/covers\.openlibrary\.org\//.test(url) && !url.includes("?")) return `${url}?default=false`;
  return url;
}

const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

/** What an image looks like to a person: blank, soft, or a catalogue's stand-in. Null when it can't be read. */
async function measure(bytes: Uint8Array): Promise<CoverStats | null> {
  try {
    const image = sharp(bytes, { failOn: "none" });
    const meta = await image.metadata();
    if (!meta.width || !meta.height) return null;
    const stats = await image.clone().stats();
    const spread = stats.channels.reduce((total, channel) => total + channel.stdev, 0) / stats.channels.length;
    // Sharpness is read at one fixed width, so a small sharp cover and a large one compare alike
    // and an enlarged thumbnail, which has no fine detail left, doesn't pass for a big cover.
    const { data, info } = await image
      .clone()
      .greyscale()
      .resize({ width: 240, withoutEnlargement: false })
      .raw()
      .toBuffer({ resolveWithObject: true });
    let sum = 0;
    let sumSquares = 0;
    let count = 0;
    for (let y = 1; y < info.height - 1; y += 1) {
      for (let x = 1; x < info.width - 1; x += 1) {
        const at = y * info.width + x;
        const laplacian = 4 * data[at] - data[at - 1] - data[at + 1] - data[at - info.width] - data[at + info.width];
        sum += laplacian;
        sumSquares += laplacian * laplacian;
        count += 1;
      }
    }
    const mean = count ? sum / count : 0;
    return { width: meta.width, height: meta.height, spread, sharpness: count ? sumSquares / count - mean * mean : 0 };
  } catch {
    return null;
  }
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** An id Google has no book for, which is how it is asked for its "image not available" picture. */
const NO_SUCH_VOLUME = "https://books.google.com/books/content?id=zzzzzzzzzzzz&printsec=frontcover&img=1&zoom=";
const standIns = new Map<string, Promise<string | null>>();

/** The fingerprint of Google's stand-in picture at one zoom, asked for once and remembered. */
function googleStandIn(zoom: string, fetchFn: Fetch): Promise<string | null> {
  let known = standIns.get(zoom);
  if (!known) {
    known = fetchFn(`${NO_SUCH_VOLUME}${zoom}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      .then(async (response) => (response.ok ? sha(new Uint8Array(await response.arrayBuffer())) : null))
      .catch(() => null);
    standIns.set(zoom, known);
    // A failed ask is asked again next time, rather than remembered as "no stand-in".
    void known.then((hash) => hash === null && standIns.delete(zoom));
  }
  return known;
}

export type CoverVerdict = "ok" | "placeholder" | "blank" | "blurry" | "small" | "gone" | "unknown";

/**
 * Looks at the picture itself, not only its header: a catalogue's "no cover" stand-in, a blank
 * page and a soft enlargement are all real images of a respectable size. "unknown" is anything
 * that couldn't be settled (offline, or not an image this can read), and never counts against a cover.
 */
export async function assessCover(url: string, fetchFn: Fetch = fetch): Promise<CoverVerdict> {
  let bytes: Uint8Array;
  try {
    const response = await fetchFn(probeAddress(url), { signal: AbortSignal.timeout(TIMEOUT_MS * 2), redirect: "follow" });
    if (response.status === 404 || response.status === 403 || response.status === 410) return "gone";
    if (!response.ok) return "unknown";
    bytes = new Uint8Array(await response.arrayBuffer()).subarray(0, MAX_IMAGE_BYTES);
  } catch {
    return "unknown";
  }
  const zoom = /^https:\/\/books\.google\.com\/books\/content/.test(url) ? (url.match(/[?&]zoom=(\d)/)?.[1] ?? "1") : null;
  if (zoom) {
    const standIn = await googleStandIn(zoom, fetchFn);
    if (standIn && standIn === sha(bytes)) return "placeholder";
  }
  const stats = await measure(bytes);
  return stats ? judgeCover(stats) : "unknown";
}

/**
 * The sharpest working cover among the catalogues' answers, each tried at every size it can be
 * had in, and each looked at: a stand-in or blank picture is no cover. `fallbacks` are covers of
 * the same work that may be another printing (another language, even), used only when no cover
 * of this edition is any good. Falls back to the first candidate unchecked when nothing could
 * be reached, and to null only when every one answered and none was any good.
 */
export async function bestCover(
  urls: (string | null | undefined)[],
  fetchFn: Fetch = fetch,
  fallbacks: (string | null | undefined)[] = [],
): Promise<string | null> {
  const exact = await pick(urls, fetchFn);
  if (exact.url) return exact.url;
  const approximate = await pick(fallbacks, fetchFn);
  if (approximate.url) return approximate.url;
  // Nothing answered at all: keep the first, which may well be fine.
  const listed = [...new Set([...urls, ...fallbacks].filter((url): url is string => Boolean(url)))];
  if (listed.length > 0 && exact.unreachable && approximate.unreachable) return listed[0];
  return null;
}

async function pick(urls: (string | null | undefined)[], fetchFn: Fetch): Promise<{ url: string | null; unreachable: boolean }> {
  const listed = [...new Set(urls.filter((url): url is string => Boolean(url)))];
  if (listed.length === 0) return { url: null, unreachable: true };
  // Each catalogue's own address, sharpest size first: the biggest that works is that catalogue's pick.
  const perSource = await Promise.all(
    listed.map(async (url) => {
      let best: { url: string; width: number } | null = null;
      let reachable = false;
      for (const candidate of coverCandidates(url)) {
        const probe = await probeCover(candidate, fetchFn);
        if (probe.status !== "unreachable") reachable = true;
        if (probe.status !== "ok") continue;
        const verdict = await assessCover(candidate, fetchFn);
        if (verdict === "ok" || verdict === "unknown" || verdict === "blurry") {
          // A soft cover is kept only as a last resort, behind any sharp one.
          best = { url: candidate, width: verdict === "blurry" ? 0 : probe.size.width };
          break;
        }
      }
      return { url, best, reachable };
    }),
  );
  const working = perSource.filter((entry) => entry.best).sort((a, b) => b.best!.width - a.best!.width);
  return { url: working[0]?.best!.url ?? null, unreachable: perSource.every((entry) => !entry.reachable) };
}
