import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { getPrintfulShippingCents, getPrintfulVariant, isPrintfulConfigured } from "@/lib/printful";
import { supabase } from "@/lib/supabase";
import { createClient } from "@/lib/auth/server";
import { shopProducts as placeholderProducts, featuredArt as placeholderArt } from "@/lib/placeholder-data";
import { getArtShippingCents, shopShippingFallbackCents, shopShippingFromPrintfulCents } from "@/lib/shipping";
import type { Profile } from "@/lib/types";

/**
 * For a signed-in shopper, returns a Stripe Customer id carrying their
 * saved shipping address (if any) so Checkout pre-fills it. Returns null
 * for guests, or if Supabase/Stripe aren't fully wired up.
 */
async function getOrCreateStripeCustomer(): Promise<string | null> {
  if (!stripe) return null;

  const authClient = await createClient();
  const {
    data: { user },
  } = await authClient.auth.getUser();
  if (!user) return null;

  const { data: profile } = await authClient
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .single<Profile>();

  let customerId = profile?.stripe_customer_id ?? null;
  if (!customerId) {
    const customer = await stripe.customers.create({
      email: user.email ?? undefined,
      name: profile?.full_name ?? undefined,
    });
    customerId = customer.id;
    await authClient.from("profiles").upsert({ id: user.id, email: user.email, stripe_customer_id: customerId });
  }

  if (profile?.shipping_address1 && profile.shipping_city && profile.shipping_zip) {
    await stripe.customers.update(customerId, {
      name: profile.full_name ?? undefined,
      shipping: {
        name: profile.full_name ?? user.email ?? "",
        address: {
          line1: profile.shipping_address1,
          line2: profile.shipping_address2 ?? undefined,
          city: profile.shipping_city,
          state: profile.shipping_state ?? undefined,
          postal_code: profile.shipping_zip,
          country: profile.shipping_country ?? "US",
        },
      },
    });
  }

  return customerId;
}

interface CartRequestItem {
  id: string;
  type: "product" | "art";
  quantity: number;
}

export async function POST(req: NextRequest) {
  if (!stripe) {
    return NextResponse.json(
      { error: "Checkout isn't configured yet. Add STRIPE_SECRET_KEY to .env.local." },
      { status: 503 }
    );
  }

  const { items } = (await req.json()) as { items?: CartRequestItem[] };
  if (!items || items.length === 0) {
    return NextResponse.json({ error: "Your cart is empty." }, { status: 400 });
  }

  const origin = req.headers.get("origin") ?? req.nextUrl.origin;
  /** Stripe requires absolute image URLs — locally-hosted art photos are stored as site-relative paths. */
  const toAbsoluteUrl = (url: string) => (url.startsWith("http") ? url : `${origin}${url}`);

  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [];
  const printfulItems: { variantId: number; quantity: number }[] = [];
  const artPieceIds: string[] = [];
  let hasShopItem = false;
  let shopQuantity = 0;
  let allShopItemsQuotable = true;
  const printfulQuoteItems: { catalogVariantId: number; quantity: number }[] = [];
  let artShippingCents = 0;

  for (const item of items) {
    const quantity = Math.max(1, Math.min(item.quantity, 20));

    if (item.type === "product") {
      let title: string;
      let unitAmount: number;
      let image: string | undefined;
      let variantId: number | null = null;
      let catalogVariantId: number | null = null;

      if (isPrintfulConfigured()) {
        const numericId = Number(item.id);
        const live = Number.isFinite(numericId) ? await getPrintfulVariant(numericId) : null;
        if (!live) {
          return NextResponse.json({ error: `An item in your cart is no longer available.` }, { status: 404 });
        }
        title = live.name;
        unitAmount = Math.round(Number(live.retail_price) * 100);
        image = live.product?.image;
        variantId = numericId;
        catalogVariantId = live.variant_id ?? null;
      } else {
        const product = placeholderProducts.find((p) => p.id === item.id);
        if (!product) {
          return NextResponse.json({ error: `An item in your cart is no longer available.` }, { status: 404 });
        }
        title = product.title;
        unitAmount = Math.round(product.price * 100);
        image = product.image || undefined;
      }

      lineItems.push({
        price_data: {
          currency: "usd",
          product_data: { name: title, images: image ? [image] : undefined },
          unit_amount: unitAmount,
        },
        quantity,
      });
      if (variantId !== null) printfulItems.push({ variantId, quantity });
      if (catalogVariantId !== null) printfulQuoteItems.push({ catalogVariantId, quantity });
      else allShopItemsQuotable = false;
      shopQuantity += quantity;
      hasShopItem = true;
    } else {
      let title: string;
      let unitAmount: number;
      let image: string | undefined;
      let longestSideInches: number | undefined;

      const { data: livePiece, error: supabaseError } = supabase
        ? await supabase
            .from("art_pieces")
            .select("title, price, image, status, longest_side_inches")
            .eq("id", item.id)
            .single()
        : { data: null, error: null };

      if (livePiece && !supabaseError) {
        if (livePiece.status !== "available" || !livePiece.price) {
          return NextResponse.json({ error: `An item in your cart is no longer available.` }, { status: 404 });
        }
        title = livePiece.title;
        unitAmount = Math.round(livePiece.price * 100);
        image = livePiece.image ? toAbsoluteUrl(livePiece.image) : undefined;
        longestSideInches = livePiece.longest_side_inches ?? undefined;
      } else {
        // Falls back to placeholder data if Supabase isn't configured, or
        // the art_pieces table doesn't exist yet — same fallback the
        // Gallery page uses, so checkout keeps working either way.
        const piece = placeholderArt.find((p) => p.id === item.id);
        if (!piece || piece.status !== "available" || !piece.price) {
          return NextResponse.json({ error: `An item in your cart is no longer available.` }, { status: 404 });
        }
        title = piece.title;
        unitAmount = Math.round(piece.price * 100);
        image = piece.image || undefined;
        longestSideInches = piece.longestSideInches;
      }

      artShippingCents += getArtShippingCents(longestSideInches);

      lineItems.push({
        price_data: {
          currency: "usd",
          product_data: { name: `${title} (original art)`, images: image ? [image] : undefined },
          unit_amount: unitAmount,
        },
        quantity: 1,
      });
      artPieceIds.push(item.id);
    }
  }

  const customerId = await getOrCreateStripeCustomer();

  // Shop items ship from Printful at Printful's own price for this exact cart
  // (plus a small cushion), so an order never costs more to ship than the
  // customer paid. A safe flat price is used only if Printful can't answer.
  let shopShippingCents = 0;
  if (hasShopItem) {
    const quoted = allShopItemsQuotable ? await getPrintfulShippingCents(printfulQuoteItems) : null;
    shopShippingCents =
      quoted !== null ? shopShippingFromPrintfulCents(quoted) : shopShippingFallbackCents(shopQuantity);
  }
  const shippingCents = shopShippingCents + artShippingCents;

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: lineItems,
      automatic_tax: { enabled: true },
      // Printful's shipping to Canada costs more than to the US, and Checkout
      // can't price by country, so shop items ship to the US only.
      shipping_address_collection: { allowed_countries: hasShopItem ? ["US"] : ["US", "CA"] },
      shipping_options: [
        {
          shipping_rate_data: {
            type: "fixed_amount",
            fixed_amount: { amount: shippingCents, currency: "usd" },
            display_name: "Shipping",
            tax_behavior: "exclusive",
            tax_code: "txcd_92010001",
          },
        },
      ],
      ...(customerId
        ? { customer: customerId, customer_update: { shipping: "auto" } }
        : {}),
      metadata: {
        printfulItems: JSON.stringify(printfulItems),
        artPieceIds: JSON.stringify(artPieceIds),
      },
      success_url: `${origin}/shop?order=success`,
      cancel_url: `${origin}/shop?order=cancelled`,
    });

    return NextResponse.json({ url: session.url });
  } catch (err) {
    console.error("Stripe checkout session creation failed:", err);
    const message = err instanceof Error ? err.message : "Something went wrong.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
