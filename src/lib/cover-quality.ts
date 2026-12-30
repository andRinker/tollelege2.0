/**
 * What makes a catalogue's cover not worth showing, decided from measurements alone so the
 * rule is shared and testable without images or a network.
 */
export type CoverStats = {
  width: number;
  height: number;
  /** Mean standard deviation of the colour channels, 0 to about 128: how much is on the page. */
  spread: number;
  /** Variance of a Laplacian over the image at a fixed width: how much fine detail is left. */
  sharpness: number;
};

/** Below this the picture is one flat colour or near it: a blank page, not a cover. */
export const BLANK_SPREAD = 6;
/** Below this, at a fixed width, nothing but soft edges are left: an enlarged thumbnail. */
export const BLURRY_SHARPNESS = 25;
export const MIN_COVER_WIDTH = 150;

export type CoverJudgement = "ok" | "blank" | "blurry" | "small";

export function judgeCover(stats: CoverStats): CoverJudgement {
  if (stats.width < MIN_COVER_WIDTH || stats.height < MIN_COVER_WIDTH) return "small";
  if (stats.spread < BLANK_SPREAD) return "blank";
  if (stats.sharpness < BLURRY_SHARPNESS) return "blurry";
  return "ok";
}

/** A cover that should be replaced if anything better turns up, and dropped if it is no cover at all. */
export function isWeakCover(verdict: string): boolean {
  return verdict === "blank" || verdict === "blurry" || verdict === "small" || verdict === "placeholder" || verdict === "gone";
}

/** A verdict that says the picture is no cover at all, so showing the title tile instead is better. */
export function isNotACover(verdict: string): boolean {
  return verdict === "blank" || verdict === "placeholder" || verdict === "gone";
}
