-- Run this in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- A private log of every paid order: customer, shipping address, items,
-- amounts, and the Stripe + Printful reference numbers, all in one place.

create table if not exists orders (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),

  stripe_session_id text unique not null,
  stripe_payment_intent text,

  customer_name text,
  customer_email text,
  customer_phone text,

  ship_name text,
  ship_address1 text,
  ship_address2 text,
  ship_city text,
  ship_state text,
  ship_zip text,
  ship_country text,

  items jsonb,
  subtotal_cents integer,
  shipping_cents integer,
  tax_cents integer,
  total_cents integer,

  printful_order_id bigint,
  printful_status text,
  fulfillment_note text,
  needs_attention boolean not null default false
);

-- Row Level Security on with NO policies: the public/anon key can read and
-- write nothing here. Only the server (service-role key) and you, signed in
-- to the Supabase dashboard, can see this table.
alter table orders enable row level security;
