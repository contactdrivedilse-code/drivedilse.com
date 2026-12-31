import { createClient } from "npm:@supabase/supabase-js@2";
import { json, preflight } from "../_shared/cors.ts";
import { checkRateLimit } from "../_shared/ratelimit.ts";
import { sendHostLeadAlertEmail } from "../_shared/email.ts";

// Public, unauthenticated intake for the "Host & Earn" signup flow on the
// website. Intentionally has no admin/user auth — this is a lead form, not
// an account signup. Every row it creates lands in the existing, admin-only
// Hosts CRM (hosts/host_cars, built in Phase A) at status 'lead'/'draft' for
// manual review — nothing here ever becomes visible to guests.

const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const ALLOWED_DOC_TYPES = new Set(["application/pdf", "image/jpeg", "image/jpg", "image/png", "image/webp"]);
const ALLOWED_IMG_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
const MAX_DOC_BYTES = 10 * 1024 * 1024;
const MAX_IMG_BYTES = 5 * 1024 * 1024;

function generateReferralCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I — avoids misread codes
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function extFor(mime: string): string {
  if (mime.includes("pdf")) return "pdf";
  if (mime.includes("png")) return "png";
  if (mime.includes("webp")) return "webp";
  return "jpg";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return preflight(req);

  const url  = new URL(req.url);
  const path = url.pathname.replace("/host-signup", "") || "/";

  try {
    // POST /lead — creates the hosts + host_cars rows that back the rest of the flow
    if (req.method === "POST" && path === "/lead") {
      const rl = await checkRateLimit(sb, req, "host-signup", 5, 3600);
      if (!rl.allowed) return json({ error: "Too many submissions. Please try again later." }, 429);

      const body = await req.json() as Record<string, unknown>;
      const name = String(body.name ?? "").trim();
      const phone = String(body.phone ?? "").trim();
      const email = String(body.email ?? "").trim().toLowerCase();
      const city = body.city ? String(body.city).trim() : null;
      const carName = String(body.carName ?? "").trim();

      if (!name) return json({ error: "Name is required" }, 400);
      if (!/^[6-9]\d{9}$/.test(phone)) return json({ error: "Enter a valid 10-digit Indian mobile number" }, 400);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "A valid email address is required — it's how you'll log in to your Host Dashboard" }, 400);
      if (!carName) return json({ error: "Car name is required" }, 400);
      const idProofType = body.idProofType ? String(body.idProofType).trim() : "";
      const idProofNumber = body.idProofNumber ? String(body.idProofNumber).trim() : "";
      if (!idProofType || !idProofNumber) return json({ error: "An identity document (Aadhaar, DL, or PAN) is required" }, 400);

      const program = body.program === "assured" ? "assured" : "direct";
      const commissionPct = program === "assured" ? 40 : 20;

      // A host logs in by email later, so reuse their existing hosts row
      // (adding another car under it) instead of creating a duplicate
      // identity every time they submit the form.
      const { data: existingHost } = await sb.from("hosts").select("id").ilike("email", email).maybeSingle();

      let hostId: string;
      if (existingHost) {
        hostId = (existingHost as Record<string, unknown>).id as string;
      } else {
        // Resolve an optional referral code to the referring host — invalid/
        // unknown codes are silently ignored rather than blocking signup.
        let referredByHostId: string | null = null;
        const referralCodeInput = body.referralCode ? String(body.referralCode).trim().toUpperCase() : "";
        if (referralCodeInput) {
          const { data: referrer } = await sb.from("hosts").select("id").eq("referral_code", referralCodeInput).maybeSingle();
          referredByHostId = (referrer as Record<string, unknown> | null)?.id as string ?? null;
        }

        // Referral codes are generated optimistically and retried on the rare
        // collision — six chars from a 33-char alphabet makes a clash very
        // unlikely, but the unique constraint is the real guarantee.
        let referralCode = generateReferralCode();
        let host: Record<string, unknown> | null = null;
        for (let attempt = 0; attempt < 5 && !host; attempt++) {
          const { data, error: hostErr } = await sb.from("hosts").insert({
            name, phone, email, city, program, commission_pct: commissionPct, status: "lead", source: "website",
            referral_code: referralCode, referred_by_host_id: referredByHostId,
            id_proof_type: idProofType, id_proof_number: idProofNumber,
          }).select("id").maybeSingle();
          if (hostErr) {
            if ((hostErr as { code?: string }).code === "23505") { referralCode = generateReferralCode(); continue; }
            throw hostErr;
          }
          host = data as Record<string, unknown>;
        }
        if (!host) throw new Error("Could not generate a unique referral code");
        hostId = host.id as string;
      }

      const seats = Number(body.seats);
      const { data: car, error: carErr } = await sb.from("host_cars").insert({
        host_id: hostId,
        name: carName,
        vehicle_type: body.vehicleType === "bike" ? "bike" : "car",
        category: body.category ? String(body.category) : null,
        fuel: body.fuel ? String(body.fuel) : "Petrol",
        seats: Number.isFinite(seats) && seats > 0 ? seats : 5,
        transmission: body.transmission ? String(body.transmission) : "Manual",
        price_per_day: body.pricePerDay ? Number(body.pricePerDay) : null,
        status: "draft",
      }).select("id").maybeSingle();
      if (carErr) throw carErr;
      const hostCarId = (car as Record<string, unknown>).id as string;

      sendHostLeadAlertEmail({
        name, phone, email, carName,
        category: body.category ? String(body.category) : "—",
        program,
      }).catch(() => {});

      return json({ hostId, hostCarId }, 201);
    }

    // POST /:hostId/consent — records acceptance of the Host & Guest
    // Marketplace terms, right when the host actually ticks the consent
    // checkboxes (step 4 of the wizard), not at the earlier /lead step
    // where the listing itself is created.
    const consentMatch = path.match(/^\/([^/]+)\/consent$/);
    if (req.method === "POST" && consentMatch) {
      const hostId = consentMatch[1];
      const { data: existing } = await sb.from("hosts").select("id").eq("id", hostId).maybeSingle();
      if (!existing) return json({ error: "Host not found" }, 404);
      await sb.from("hosts").update({ tnc_accepted_at: new Date().toISOString() }).eq("id", hostId);
      return json({ success: true });
    }

    // POST /:hostCarId/rc — registration certificate upload
    const rcMatch = path.match(/^\/([^/]+)\/rc$/);
    if (req.method === "POST" && rcMatch) {
      const hostCarId = rcMatch[1];
      const { data: existing } = await sb.from("host_cars").select("id").eq("id", hostCarId).maybeSingle();
      if (!existing) return json({ error: "Listing not found" }, 404);

      const fd = await req.formData();
      const file = fd.get("file") as File | null;
      if (!file) return json({ error: "file is required" }, 400);
      if (!ALLOWED_DOC_TYPES.has(file.type)) return json({ error: "Only PDF, JPEG, PNG, or WEBP accepted" }, 400);
      if (file.size > MAX_DOC_BYTES) return json({ error: "File must be smaller than 10 MB" }, 400);

      const storagePath = `${hostCarId}/rc.${extFor(file.type)}`;
      const buf = new Uint8Array(await file.arrayBuffer());
      const { error: upErr } = await sb.storage.from("host-docs").upload(storagePath, buf, { contentType: file.type, upsert: true });
      if (upErr) throw upErr;

      await sb.from("host_cars").update({ rc_doc_url: storagePath, status: "pending_docs", updated_at: new Date().toISOString() }).eq("id", hostCarId);
      return json({ success: true });
    }

    // POST /:hostCarId/insurance — insurance document upload
    const insuranceMatch = path.match(/^\/([^/]+)\/insurance$/);
    if (req.method === "POST" && insuranceMatch) {
      const hostCarId = insuranceMatch[1];
      const { data: existing } = await sb.from("host_cars").select("id").eq("id", hostCarId).maybeSingle();
      if (!existing) return json({ error: "Listing not found" }, 404);

      const fd = await req.formData();
      const file = fd.get("file") as File | null;
      if (!file) return json({ error: "file is required" }, 400);
      if (!ALLOWED_DOC_TYPES.has(file.type)) return json({ error: "Only PDF, JPEG, PNG, or WEBP accepted" }, 400);
      if (file.size > MAX_DOC_BYTES) return json({ error: "File must be smaller than 10 MB" }, 400);

      const storagePath = `${hostCarId}/insurance.${extFor(file.type)}`;
      const buf = new Uint8Array(await file.arrayBuffer());
      const { error: upErr } = await sb.storage.from("host-docs").upload(storagePath, buf, { contentType: file.type, upsert: true });
      if (upErr) throw upErr;

      await sb.from("host_cars").update({ insurance_doc_url: storagePath, status: "pending_docs", updated_at: new Date().toISOString() }).eq("id", hostCarId);
      return json({ success: true });
    }

    // POST /:hostCarId/photos — up to 3 reference photos of the car
    const photosMatch = path.match(/^\/([^/]+)\/photos$/);
    if (req.method === "POST" && photosMatch) {
      const hostCarId = photosMatch[1];
      const { data: existing } = await sb.from("host_cars").select("photo_urls").eq("id", hostCarId).maybeSingle();
      if (!existing) return json({ error: "Listing not found" }, 404);

      const fd = await req.formData();
      const newPaths: string[] = [];
      for (let i = 0; i < 3; i++) {
        const file = fd.get("photo" + i) as File | null;
        if (!file) break;
        if (!ALLOWED_IMG_TYPES.has(file.type)) return json({ error: `photo${i}: only JPEG, PNG, or WEBP accepted` }, 400);
        if (file.size > MAX_IMG_BYTES) return json({ error: `photo${i}: must be smaller than 5 MB` }, 400);
        const storagePath = `${hostCarId}/photo_${i}_${Date.now()}.${extFor(file.type)}`;
        const buf = new Uint8Array(await file.arrayBuffer());
        const { error: upErr } = await sb.storage.from("host-docs").upload(storagePath, buf, { contentType: file.type, upsert: true });
        if (upErr) throw upErr;
        newPaths.push(storagePath);
      }
      if (!newPaths.length) return json({ error: "At least one photo is required" }, 400);

      const current = ((existing as Record<string, unknown>).photo_urls as string[]) ?? [];
      await sb.from("host_cars").update({
        photo_urls: [...current, ...newPaths], updated_at: new Date().toISOString(),
      }).eq("id", hostCarId);
      return json({ success: true, uploaded: newPaths.length });
    }

    // GET /earnings-estimate?category=SUV — a lightweight, read-only signal
    // for the signup wizard: what cars in this category actually earned
    // over the last 30 days, split the same way the host's own payout will
    // be (80% direct / 60% assured). No PII — just an aggregate.
    if (req.method === "GET" && path === "/earnings-estimate") {
      const category = url.searchParams.get("category") || "";
      if (!category) return json({ error: "category is required" }, 400);

      const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const { data: carsInCat } = await sb.from("cars").select("id").eq("category", category);
      const carIds = (carsInCat ?? []).map((c) => (c as Record<string, unknown>).id as string);
      if (!carIds.length) return json({ available: false });

      const { data: bookings } = await sb.from("bookings").select("total, car_id")
        .in("car_id", carIds).in("status", ["confirmed", "active", "completed"]).gte("created_at", since30);
      if (!bookings || !bookings.length) return json({ available: false });

      const totalRevenue = bookings.reduce((sum, b) => sum + Number((b as Record<string, unknown>).total ?? 0), 0);
      const distinctCars = new Set(bookings.map((b) => (b as Record<string, unknown>).car_id as string)).size || carIds.length;
      const avgRevenuePerCar = totalRevenue / distinctCars;

      return json({
        available: true,
        avgDirectEarning: Math.round(avgRevenuePerCar * 0.8),
        avgAssuredEarning: Math.round(avgRevenuePerCar * 0.6),
        bookingCount: bookings.length,
      });
    }

    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error("[500]", (e as Error).message);
    return json({ error: "Internal server error" }, 500);
  }
});
