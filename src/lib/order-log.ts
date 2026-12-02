import type Stripe from "stripe";
import { stripe } from "./stripe";
import { supabaseAdmin } from "./supabase";

export interface OrderLogDetails {
  printfulOrderId: number | null;
  printfulStatus: string | null;
  fulfillmentNote: string;
  needsAttention: boolean;
}

/**
 * Saves one row per paid checkout to the private `orders` table so every
 * order's customer, address, items, amounts, and Stripe/Printful reference
 * numbers live in one place. Keyed on the Stripe session id, so a webhook
 * retry updates the same row instead of duplicating it. Never throws: a
 * logging problem must not block fulfillment or the owner's order email.
 */
export async function logOrder(session: Stripe.Checkout.Session, details: OrderLogDetails) {
  if (!supabaseAdmin) return;

  try {
    let items: { description: string; quantity: number; amount_cents: number }[] = [];
    if (stripe) {
      const lineItems = await stripe.checkout.sessions.listLineItems(session.id, { limit: 50 });
      items = lineItems.data.map((i) => ({
        description: i.description ?? "Item",
        quantity: i.quantity ?? 1,
        amount_cents: i.amount_total,
      }));
    }

    const buyer = session.customer_details;
    const ship = session.collected_information?.shipping_details;
    const addr = ship?.address;
    const paymentIntent =
      typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null);

    const { error } = await supabaseAdmin.from("orders").upsert(
      {
        stripe_session_id: session.id,
        stripe_payment_intent: paymentIntent,
        customer_name: buyer?.name ?? null,
        customer_email: buyer?.email ?? null,
        customer_phone: buyer?.phone ?? null,
        ship_name: ship?.name ?? null,
        ship_address1: addr?.line1 ?? null,
        ship_address2: addr?.line2 ?? null,
        ship_city: addr?.city ?? null,
        ship_state: addr?.state ?? null,
        ship_zip: addr?.postal_code ?? null,
        ship_country: addr?.country ?? null,
        items,
        subtotal_cents: session.amount_subtotal ?? null,
        shipping_cents: session.total_details?.amount_shipping ?? null,
        tax_cents: session.total_details?.amount_tax ?? null,
        total_cents: session.amount_total ?? null,
        printful_order_id: details.printfulOrderId,
        printful_status: details.printfulStatus,
        fulfillment_note: details.fulfillmentNote,
        needs_attention: details.needsAttention,
      },
      { onConflict: "stripe_session_id" }
    );
    if (error) console.error("Failed to save order to the orders table", session.id, error.message);
  } catch (err) {
    console.error("Failed to save order to the orders table", session.id, err);
  }
}
