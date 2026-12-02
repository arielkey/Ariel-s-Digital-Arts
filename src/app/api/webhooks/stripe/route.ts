import { NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { createPrintfulOrder } from "@/lib/printful";
import { supabaseAdmin } from "@/lib/supabase";
import { logOrder } from "@/lib/order-log";

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Emails the owner a summary of every paid order (and loudly flags a failed
 * Printful hand-off), since neither Stripe nor Printful alerts anyone by
 * default. Never throws: a failed email must not make Stripe retry the
 * webhook and risk a duplicate Printful order.
 */
async function notifyOwner(session: Stripe.Checkout.Session, fulfillment: string, needsAttention: boolean) {
  const apiKey = process.env.RESEND_API_KEY;
  const toEmail = process.env.CONTACT_TO_EMAIL;
  if (!apiKey || !toEmail) return;

  try {
    let lines = "";
    if (stripe) {
      const items = await stripe.checkout.sessions.listLineItems(session.id, { limit: 20 });
      lines = items.data
        .map((i) => `<li>${escapeHtml(i.description ?? "Item")} &times; ${i.quantity ?? 1}</li>`)
        .join("");
    }
    const total = ((session.amount_total ?? 0) / 100).toFixed(2);
    const buyer = session.customer_details;
    const subject = `${needsAttention ? "ACTION NEEDED - " : ""}New order: $${total}`;

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Ariel's Digital Arts <onboarding@resend.dev>",
        to: [toEmail],
        ...(buyer?.email ? { reply_to: buyer.email } : {}),
        subject,
        html: `
          <p><strong>New paid order: $${total}</strong></p>
          <ul>${lines}</ul>
          <p><strong>Customer:</strong> ${escapeHtml(buyer?.name ?? "")} (${escapeHtml(buyer?.email ?? "no email")})</p>
          <p><strong>Fulfillment:</strong> ${escapeHtml(fulfillment)}</p>
          ${needsAttention ? "<p><strong>This order needs your attention. Check the Printful dashboard.</strong></p>" : ""}
          <p style="color:#666">Stripe payment: ${escapeHtml(session.id)}</p>
        `,
      }),
    });
    if (!res.ok) console.error("Owner order email failed", res.status, await res.text());
  } catch (err) {
    console.error("Owner order email failed", err);
  }
}

/**
 * Stripe webhook — on a completed cart checkout, places one combined order
 * with Printful (covering every shop item in the cart) so it enters
 * fulfillment automatically, and marks any purchased original art pieces
 * "sold" in Supabase. Configure this URL
 * (https://yourdomain.com/api/webhooks/stripe) in the Stripe dashboard,
 * subscribed to checkout.session.completed, and set STRIPE_WEBHOOK_SECRET.
 *
 * Fulfillment is attempted once; a failure is logged rather than retried,
 * since retrying a paid session risks placing a duplicate Printful order.
 */
export async function POST(req: NextRequest) {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    return NextResponse.json({ error: "Stripe webhook is not configured." }, { status: 503 });
  }

  const signature = req.headers.get("stripe-signature");
  const body = await req.text();

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, signature ?? "", process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid signature.";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;

    let printfulItems: { variantId: number; quantity: number }[] = [];
    let artPieceIds: string[] = [];
    try {
      printfulItems = JSON.parse(session.metadata?.printfulItems ?? "[]");
      artPieceIds = JSON.parse(session.metadata?.artPieceIds ?? "[]");
    } catch {
      console.error("Malformed cart metadata on session", session.id);
    }

    const shipping = session.collected_information?.shipping_details;
    const address = shipping?.address;
    const hasShipping = shipping?.name && address?.line1 && address.city && address.country && address.postal_code;

    let fulfillment = "No Printful items in this order.";
    let needsAttention = false;
    let printfulOrderId: number | null = null;
    let printfulStatus: string | null = null;

    if (printfulItems.length > 0) {
      if (hasShipping && shipping && address) {
        try {
          const created = await createPrintfulOrder(printfulItems, {
            name: shipping.name!,
            address1: address.line1!,
            address2: address.line2 ?? undefined,
            city: address.city!,
            state_code: address.state ?? undefined,
            country_code: address.country!,
            zip: address.postal_code!,
            email: session.customer_details?.email ?? undefined,
          });
          const order = created?.result;
          printfulOrderId = typeof order?.id === "number" ? order.id : null;
          printfulStatus = typeof order?.status === "string" ? order.status : null;
          fulfillment = `Sent to Printful (order ${order?.id ?? "?"}, status: ${order?.status ?? "unknown"}).`;
          if (order?.status === "draft") {
            fulfillment += " It is still a draft and was NOT submitted for printing.";
            needsAttention = true;
          }
        } catch (err) {
          console.error("Failed to create Printful order for session", session.id, err);
          fulfillment = `Printful order FAILED: ${err instanceof Error ? err.message.slice(0, 300) : "unknown error"}`;
          needsAttention = true;
        }
      } else {
        console.error("Checkout session missing shipping details", session.id);
        fulfillment = "Printful order NOT created: the checkout had no shipping address.";
        needsAttention = true;
      }
    }

    // Save the shipping address back to the shopper's profile (if they're
    // signed in) so their next checkout is pre-filled without them having
    // to enter it on the account page first.
    if (hasShipping && shipping && address && typeof session.customer === "string" && supabaseAdmin) {
      const { error } = await supabaseAdmin
        .from("profiles")
        .update({
          full_name: shipping.name,
          shipping_address1: address.line1,
          shipping_address2: address.line2 ?? null,
          shipping_city: address.city,
          shipping_state: address.state ?? null,
          shipping_zip: address.postal_code,
          shipping_country: address.country,
        })
        .eq("stripe_customer_id", session.customer);
      if (error) {
        console.error("Failed to save shipping address to profile for session", session.id, error.message);
      }
    }

    if (artPieceIds.length > 0 && supabaseAdmin) {
      const { error } = await supabaseAdmin
        .from("art_pieces")
        .update({ status: "sold" })
        .in("id", artPieceIds);
      if (error) {
        console.error("Failed to mark art pieces sold", artPieceIds, error.message);
      }
    }

    await logOrder(session, { printfulOrderId, printfulStatus, fulfillmentNote: fulfillment, needsAttention });
    await notifyOwner(session, fulfillment, needsAttention);
  }

  return NextResponse.json({ received: true });
}
