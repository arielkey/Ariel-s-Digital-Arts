/**
 * Shipping. Shop items are fulfilled and shipped by Printful, so their
 * shipping is priced from Printful's own rate for the exact cart (passed
 * through with a small cushion). Original art is packed and mailed by hand,
 * so its cost scales with canvas size instead.
 */

/**
 * Cushion on top of Printful's shipping rate: covers the sales tax Printful
 * adds to its shipping charge and the card fee on the shipping amount.
 */
const PRINTFUL_SHIPPING_MARKUP = 1.08;

/** Customer-facing shipping in cents for a cart's shop items, from Printful's rate, rounded up to the next 50¢. */
export function shopShippingFromPrintfulCents(printfulRateCents: number): number {
  return Math.ceil((printfulRateCents * PRINTFUL_SHIPPING_MARKUP) / 50) * 50;
}

/**
 * Used only when Printful's rate can't be fetched at checkout. Deliberately
 * above every real rate (first item + extras, even mixed carts) so a
 * temporary Printful outage never loses money on an order.
 */
export function shopShippingFallbackCents(totalQuantity: number): number {
  return 1299 + 500 * Math.max(0, totalQuantity - 1);
}

const ART_SHIPPING_TIERS: { maxLongestSideInches: number; cents: number }[] = [
  { maxLongestSideInches: 12, cents: 1000 },
  { maxLongestSideInches: 24, cents: 1800 },
  { maxLongestSideInches: 40, cents: 3000 },
  { maxLongestSideInches: Infinity, cents: 5000 },
];

/** Flat shipping cost in cents for one original art piece, based on its longest side. */
export function getArtShippingCents(longestSideInches: number | undefined | null): number {
  const size = longestSideInches ?? ART_SHIPPING_TIERS[ART_SHIPPING_TIERS.length - 1].maxLongestSideInches;
  const tier = ART_SHIPPING_TIERS.find((t) => size <= t.maxLongestSideInches);
  return tier?.cents ?? ART_SHIPPING_TIERS[ART_SHIPPING_TIERS.length - 1].cents;
}
