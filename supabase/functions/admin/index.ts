import { createClient } from "npm:@supabase/supabase-js@2";
import { json, preflight } from "../_shared/cors.ts";
import { signJwt, verifyJwt, getBearer } from "../_shared/jwt.ts";
import { signStorageUrl } from "../_shared/storage.ts";
import { sendEmail, escapeHtml, sendBookingConfirmationEmail, sendManualBookingAlert, sendHostCarApprovedEmail, sendHostPayoutEmail, sendHostCancellationPenaltyEmail } from "../_shared/email.ts";
import { notifyHostOfNewBooking } from "../_shared/booking.ts";
import { pauseExpiredHostCars } from "../_shared/host-marketplace.ts";
import { putFile, deleteFile } from "../_shared/github.ts";
import { slugify, buildBlogPostHtml, buildBlogIndexHtml, buildSitemapXml, type BlogPost } from "../_shared/blog.ts";
// Zoho Books invoice generation removed

const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

function generateOtp(): string { return String(Math.floor(100000 + Math.random() * 900000)); }

// Re-fetches every published post and re-commits both the blog index page
// and sitemap.xml, so they're always in sync with whatever's actually live
// — called after every publish/unpublish/delete rather than trying to
// patch those two files incrementally.
async function rebuildBlogIndexAndSitemap(): Promise<void> {
  const { data } = await sb.from("blog_posts").select("*").eq("status", "published").order("published_at", { ascending: false });
  const posts: BlogPost[] = ((data ?? []) as Record<string, unknown>[]).map((p) => ({
    slug: p.slug as string, title: p.title as string, excerpt: p.excerpt as string,
    content: p.content as string, metaDescription: p.meta_description as string,
    author: p.author as string, publishedAt: p.published_at as string,
  }));
  await putFile("blog/index.html", buildBlogIndexHtml(posts), "Rebuild blog index");
  await putFile("sitemap.xml", buildSitemapXml(posts), "Rebuild sitemap.xml");
}

// Sign the check-in photo URLs on a mapped booking (private bucket support).
async function signBookingPhotos(b: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ci = (b.checkin ?? {}) as Record<string, unknown>;
  const co = (b.checkout ?? {}) as Record<string, unknown>;
  const photos = (ci.photos ?? {}) as Record<string, unknown>;
  const supaUrl = Deno.env.get("SUPABASE_URL")!;
  // Selfie is stored at {bookingUUID}/selfie.jpg in the checkin bucket
  const selfiePublicUrl = `${supaUrl}/storage/v1/object/public/checkin/${b._id as string}/selfie.jpg`;
  const [front, rear, passengerSide, driverSide, selfieUrl, checkinFuelPhotoUrl, checkoutFuelPhotoUrl] = await Promise.all([
    signStorageUrl(sb, photos.front as string),
    signStorageUrl(sb, photos.rear as string),
    signStorageUrl(sb, photos.passengerSide as string),
    signStorageUrl(sb, photos.driverSide as string),
    signStorageUrl(sb, selfiePublicUrl),
    signStorageUrl(sb, ci.fuelPhotoUrl as string),
    signStorageUrl(sb, co.fuelPhotoUrl as string),
  ]);
  return {
    ...b,
    checkin: { ...ci, photos: { front, rear, passengerSide, driverSide }, selfieUrl, fuelPhotoUrl: checkinFuelPhotoUrl },
    checkout: { ...co, fuelPhotoUrl: checkoutFuelPhotoUrl },
  };
}

function mapCar(c: Record<string, unknown>, pauses: Record<string, unknown>[] = []) {
  return {
    _id: c.id, id: c.id,
    name: c.name, category: c.category, vehicleType: c.vehicle_type ?? "car",
    transmission: c.transmission, fuel: c.fuel, seats: c.seats,
    pricePerDay: c.price_per_day, deposit: c.deposit,
    features: c.features ?? [],
    active: c.active,
    imageUrl: c.image_url || "",
    images: (c.images as string[] | null) || [],
    coverPhoto: (c.cover_photo as string) || "",
    exteriorPhotos: (c.exterior_photos as string[] | null) || [],
    interiorPhotos: (c.interior_photos as string[] | null) || [],
    hostId: c.host_id ?? null,
    pauses: pauses.map((p) => ({ _id: p.id, from: p.from_date, to: p.to_date, note: p.note })),
    carNumber:       c.car_number       ?? null,
    rcExpiry:        c.rc_expiry        ?? null,
    insuranceExpiry: c.insurance_expiry ?? null,
    pucExpiry:       c.puc_expiry       ?? null,
    fitnessExpiry:   c.fitness_expiry   ?? null,
    rcDocUrl:        c.rc_doc_url        ?? null,
    insuranceDocUrl: c.insurance_doc_url ?? null,
    pucDocUrl:       c.puc_doc_url       ?? null,
    fitnessDocUrl:   c.fitness_doc_url   ?? null,
  };
}

function mapHost(h: Record<string, unknown>, carCount: number, referralCount?: number) {
  return {
    id: h.id, name: h.name, phone: h.phone ?? null, email: h.email ?? null, city: h.city ?? null,
    program: h.program, commissionPct: h.commission_pct, status: h.status,
    source: h.source ?? null, pan: h.pan ?? null, gstin: h.gstin ?? null,
    reliabilityScore: h.reliability_score ?? 100, notes: h.notes ?? "",
    referralCode: h.referral_code ?? null, referredByHostId: h.referred_by_host_id ?? null,
    referralCount: referralCount ?? 0,
    tncAcceptedAt: h.tnc_accepted_at ?? null,
    idProofType: h.id_proof_type ?? null, idProofNumber: h.id_proof_number ?? null,
    idProofStatus: h.id_proof_status ?? "pending",
    carCount, createdAt: h.created_at, updatedAt: h.updated_at,
  };
}

async function mapHostCar(c: Record<string, unknown>) {
  const [rcDocUrl, insuranceDocUrl, pucDocUrl, fitnessDocUrl] = await Promise.all(
    ["rc_doc_url", "insurance_doc_url", "puc_doc_url", "fitness_doc_url"].map(async (col) => {
      const path = c[col] as string | null;
      if (!path) return null;
      const { data } = await sb.storage.from("host-docs").createSignedUrl(path, 15 * 60);
      return data?.signedUrl ?? null;
    }),
  );
  const photoPaths = (c.photo_urls as string[] | null) ?? [];
  const photoUrls = (await Promise.all(photoPaths.map(async (path) => {
    const { data } = await sb.storage.from("host-docs").createSignedUrl(path, 15 * 60);
    return data?.signedUrl ?? null;
  }))).filter((u): u is string => !!u);
  return {
    id: c.id, hostId: c.host_id, name: c.name, category: c.category ?? null, vehicleType: c.vehicle_type ?? "car",
    fuel: c.fuel, seats: c.seats, transmission: c.transmission, pricePerDay: c.price_per_day ?? null,
    registrationNumber: c.registration_number ?? null, plateType: c.plate_type ?? null,
    rcExpiry: c.rc_expiry ?? null, insuranceExpiry: c.insurance_expiry ?? null,
    pucExpiry: c.puc_expiry ?? null, fitnessExpiry: c.fitness_expiry ?? null,
    rcDocUrl, insuranceDocUrl, pucDocUrl, fitnessDocUrl, photoUrls,
    gpsFitted: c.gps_fitted ?? false, status: c.status,
    unlistRequestedAt: c.unlist_requested_at ?? null,
    listedCarId: c.listed_car_id ?? null,
    createdAt: c.created_at, updatedAt: c.updated_at,
  };
}

function mapCoupon(c: Record<string, unknown>) {
  return {
    _id: c.id, id: c.id, code: c.code, title: c.title,
    description: c.description ?? "", type: c.type, value: c.value,
    minAmount: c.min_amount ?? 0, active: c.active, createdAt: c.created_at,
    newCustomerOnly: c.new_customer_only ?? false,
    isPublic: c.is_public ?? true, maxUses: c.max_uses ?? null, timesUsed: c.times_used ?? 0,
  };
}

function mapBooking(b: Record<string, unknown>) {
  return {
    _id: b.id, id: b.id, bookingId: b.booking_id,
    car: { _id: b.car_id, id: b.car_id, name: b.car_name }, carName: b.car_name,
    customer: b.customer, phone: b.phone,
    pickup: { date: b.pickup_date, location: b.pickup_location },
    drop:   { date: b.drop_date,   location: b.drop_location },
    days: b.days, pricePerDay: b.price_per_day, total: b.total,
    deposit: b.deposit, discount: b.discount,
    depositAmount: b.deposit_amount ?? 0, depositChoice: b.deposit_choice ?? "later", depositPaid: b.deposit_paid ?? false,
    depositMethod: b.deposit_paid ? (b.deposit_razorpay_payment_id === "cash" ? "cash" : b.deposit_razorpay_payment_id === "gpay" ? "gpay" : b.deposit_razorpay_payment_id ? "online" : null) : null,
    settlement: b.settlement_filled_at ? {
      filledAt: b.settlement_filled_at, lateHours: b.settlement_late_hours ?? 0,
      damageAmount: b.settlement_damage_amount ?? 0, fastagAmount: b.settlement_fastag_amount ?? 0,
      fuelAmount: b.settlement_fuel_amount ?? 0, extensionAmount: b.settlement_extension_amount ?? 0,
      notes: b.settlement_notes ?? "", suggestedRefund: b.settlement_suggested_refund ?? 0,
    } : (b.checked_out_at ? { lateHours: b.settlement_late_hours ?? 0 } : null),
    depositRefundAmount: b.deposit_refund_amount ?? null, depositRefundStatus: b.deposit_refund_status ?? null,
    couponCode: b.coupon_code ?? null, couponDiscount: b.coupon_discount ?? 0,
    amountCollected: b.amount_collected != null ? Number(b.amount_collected) : null,
    paymentMode: b.payment_mode ?? null,
    payment: { razorpayOrderId: b.razorpay_order_id, razorpayPaymentId: b.razorpay_payment_id, status: b.payment_status, paidAt: b.paid_at },
    checkin: {
      photos: { front: b.checkin_front, rear: b.checkin_rear, passengerSide: b.checkin_passenger_side, driverSide: b.checkin_driver_side },
      photosUploadedAt: b.checkin_photos_at, otp: b.checkin_otp, otpVerified: b.checkin_otp_verified, checkedInAt: b.checked_in_at,
      kmReading: b.checkin_km ?? null, fuelPhotoUrl: b.checkin_fuel_photo ?? null,
    },
    checkout: { otp: b.checkout_otp, otpVerified: b.checkout_otp_verified, checkedOutAt: b.checked_out_at, kmReading: b.checkout_km ?? null, fuelPhotoUrl: b.checkout_fuel_photo ?? null },
    status: b.status, cancelledAt: b.cancelled_at, notes: b.notes,
    refund: b.cancelled_at ? {
      amount: b.refund_amount, pct: b.refund_pct, status: b.refund_status, razorpayRefundId: b.razorpay_refund_id, reason: b.refund_reason,
      depositAmount: b.deposit_paid ? b.deposit_amount : 0, depositStatus: b.deposit_refund_status, depositRefundId: b.deposit_refund_id,
    } : null,
    source: b.source ?? "website", pickupDone: b.pickup_done ?? false, dropDone: b.drop_done ?? false,
    createdAt: b.created_at, updatedAt: b.updated_at,
    extensions: [],
    invoiceId: b.zoho_invoice_id ?? null,
  };
}

function makeBookingId(): string { return "DS" + Date.now().toString(36).toUpperCase(); }

async function razorpayRefund(paymentId: string, amountPaise: number) {
  const auth = btoa(`${Deno.env.get("RAZORPAY_KEY_ID")}:${Deno.env.get("RAZORPAY_KEY_SECRET")}`);
  const res  = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}/refund`, {
    method: "POST",
    headers: { "Authorization": `Basic ${auth}`, "Content-Type": "application/json" },
    body: JSON.stringify({ amount: amountPaise, speed: "normal" }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.description || "Razorpay refund failed");
  return data;
}

const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
function validateImage(file: File): string | null {
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) return "Only JPEG, PNG or WEBP images are allowed";
  if (file.size > MAX_IMAGE_BYTES) return "Image must be smaller than 5MB";
  return null;
}

async function getAdmin(req: Request, requireAdmin = false) {
  // Token accepted from x-admin-token header or Authorization: Bearer only.
  // Never from URL query params — tokens in URLs end up in server logs,
  // browser history, and Referrer headers.
  const token = req.headers.get("x-admin-token") || getBearer(req);
  if (!token) return null;
  try {
    const p = await verifyJwt(token, Deno.env.get("ADMIN_JWT_SECRET")!) as { role?: string };
    if (requireAdmin && p.role !== "admin") return null;
    return (p.role === "admin" || p.role === "fleet") ? p : null;
  } catch { return null; }
}

// Login attempt helpers — persisted in DB so lockout survives cold starts.
async function getLoginAttempt(key: string): Promise<{ count: number; lockedUntil: number }> {
  const { data } = await sb.from("admin_login_attempts").select("count, locked_until").eq("key", key).maybeSingle();
  if (!data) return { count: 0, lockedUntil: 0 };
  const d = data as Record<string, unknown>;
  return {
    count: (d.count as number) || 0,
    lockedUntil: d.locked_until ? new Date(d.locked_until as string).getTime() : 0,
  };
}
async function setLoginAttempt(key: string, count: number, lockedUntil: number) {
  const locked_until = lockedUntil ? new Date(lockedUntil).toISOString() : null;
  await sb.from("admin_login_attempts").upsert({ key, count, locked_until }, { onConflict: "key" });
}
async function clearLoginAttempt(key: string) {
  await sb.from("admin_login_attempts").delete().eq("key", key);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return preflight(req);

  const url  = new URL(req.url);
  const path = url.pathname.replace("/admin", "") || "/";

  try {
    // POST /login
    // 800 ms delay on failure + lockout after 10 consecutive failures for 15 min.
    if (req.method === "POST" && path === "/login") {
      const { password, role } = await req.json();
      const failKey = (role === "fleet") ? "fleet" : "admin";
      const fail = await getLoginAttempt(failKey);
      if (fail.lockedUntil > Date.now())
        return json({ error: "Too many failed attempts. Try again in 15 minutes." }, 429, req);

      if (role === "fleet") {
        if (password !== Deno.env.get("FLEET_PASSWORD")) {
          const newCount = fail.count + 1;
          const lockedUntil = newCount >= 10 ? Date.now() + 15 * 60 * 1000 : 0;
          await setLoginAttempt(failKey, newCount, lockedUntil);
          await new Promise((r) => setTimeout(r, 800));
          return json({ error: "Invalid password" }, 401, req);
        }
        await clearLoginAttempt(failKey);
        const token = await signJwt({ role: "fleet" }, Deno.env.get("ADMIN_JWT_SECRET")!, 30 * 24 * 60 * 60);
        return json({ token, role: "fleet" }, 200, req);
      }
      if (password !== Deno.env.get("ADMIN_PASSWORD")) {
        const newCount = fail.count + 1;
        const lockedUntil = newCount >= 10 ? Date.now() + 15 * 60 * 1000 : 0;
        await setLoginAttempt(failKey, newCount, lockedUntil);
        await new Promise((r) => setTimeout(r, 800));
        return json({ error: "Invalid password" }, 401, req);
      }
      await clearLoginAttempt(failKey);
      const token = await signJwt({ role: "admin" }, Deno.env.get("ADMIN_JWT_SECRET")!, 30 * 24 * 60 * 60);
      return json({ token, role: "admin" }, 200, req);
    }

    // POST /auth/refresh — silently re-issue a fresh 30-day token for the same role
    if (req.method === "POST" && path === "/auth/refresh") {
      const existing = await getAdmin(req);
      if (!existing) return json({ error: "Unauthorized" }, 401);
      const role = (existing as Record<string, unknown>).role as string;
      const token = await signJwt({ role }, Deno.env.get("ADMIN_JWT_SECRET")!, 30 * 24 * 60 * 60);
      return json({ token, role });
    }

    // PUBLIC employee verify + reviews (no auth required)
    const empVerifyMatch  = path.match(/^\/employees\/verify\/([^/]+)$/);
    const empReviewsMatch = path.match(/^\/employees\/verify\/([^/]+)\/reviews$/);

    // GET /employees/verify/:id/reviews — list reviews for employee
    if (req.method === "GET" && empReviewsMatch) {
      const { data } = await sb.from("employee_reviews").select("*")
        .eq("employee_id", empReviewsMatch[1]).order("created_at", { ascending: false }).limit(20);
      return json(data ?? []);
    }

    // POST /employees/verify/:id/reviews — submit a review
    if (req.method === "POST" && empReviewsMatch) {
      const body = await req.json() as Record<string, unknown>;
      const rating = Number(body.rating);
      if (!rating || rating < 1 || rating > 5) return json({ error: "Rating must be 1–5" }, 400);
      const comment = String(body.comment ?? "").trim();
      if (!comment) return json({ error: "Comment required" }, 400);
      if (comment.length > 500) return json({ error: "Comment too long (max 500 characters)" }, 400);
      const reviewerName = String(body.reviewerName ?? "Anonymous").trim().slice(0, 50);

      // Rate limit: 1 review per IP per employee per 24 hours.
      // cf-connecting-ip is set by Cloudflare and cannot be spoofed by a client
      // (even if the client sends that header, Cloudflare overwrites it). Fall
      // back to x-real-ip, then the first entry of x-forwarded-for as a last
      // resort (forgeable, but better than nothing if Cloudflare isn't in front).
      const ip = req.headers.get("cf-connecting-ip")
        || req.headers.get("x-real-ip")
        || req.headers.get("x-forwarded-for")?.split(",")[0].trim()
        || "unknown";
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { count: recentCount } = await sb.from("employee_reviews")
        .select("*", { count: "exact", head: true })
        .eq("employee_id", empReviewsMatch[1])
        .eq("reviewer_ip", ip)
        .gte("created_at", since);
      if ((recentCount ?? 0) >= 1) return json({ error: "You have already submitted a review for this employee today." }, 429);

      const { data, error } = await sb.from("employee_reviews").insert({
        employee_id: empReviewsMatch[1],
        rating,
        comment,
        reviewer_name: reviewerName,
        reviewer_ip: ip,
      }).select("*").single();
      if (error) throw error;
      return json(data, 201);
    }

    // GET /employees/verify/:id — public employee verification
    if (req.method === "GET" && empVerifyMatch) {
      const { data, error } = await sb.from("employees").select("*").eq("id", empVerifyMatch[1]).eq("active", true).maybeSingle();
      if (error || !data) return json({ error: "Employee not found or inactive" }, 404);
      const e = data as Record<string, unknown>;
      return json({
        employeeCode: e.employee_code, name: e.name, role: e.role,
        department: e.department, photoUrl: e.photo_url, joinedDate: e.joined_date,
        active: e.active, company: "DriveDilSe",
      });
    }

    // All routes below require admin or fleet auth
    const admin = await getAdmin(req);
    if (!admin) return json({ error: "Admin access required" }, 401);
    const isAdmin = (admin as Record<string, unknown>).role === "admin";

    // POST /bookings/manual — admin creates a booking manually by phone + email
    if (req.method === "POST" && path === "/bookings/manual" && isAdmin) {
      const body = await req.json() as Record<string, unknown>;
      const { phone, email, name, carId, pickupDate, dropDate, pickupLocation, dropLocation,
              deliveryFee: rawDelivery, depositChoice: rawDep, depositPaid, paymentMode, notes,
              amountCollected: rawAmountCollected } = body;
      if (!phone || !carId || !pickupDate || !dropDate)
        return json({ error: "phone, carId, pickupDate, dropDate are required" }, 400);

      // Look up or create profile
      let { data: profile } = await sb.from("profiles").select("*").eq("phone", phone).maybeSingle();
      if (!profile) {
        const { data: newP, error: pErr } = await sb.from("profiles")
          .insert({ phone, email: email || null, name: name || null, kyc_status: "none" })
          .select("*").single();
        if (pErr) throw pErr;
        profile = newP;
      } else {
        // Update email/name if provided
        const upd: Record<string, unknown> = {};
        if (email && !profile.email) upd.email = email;
        if (name  && !profile.name)  upd.name  = name;
        if (Object.keys(upd).length) {
          await sb.from("profiles").update(upd).eq("id", profile.id);
          profile = { ...profile, ...upd };
        }
      }

      // Load car
      const { data: car } = await sb.from("cars").select("*").eq("id", carId).maybeSingle();
      if (!car) return json({ error: "Car not found" }, 404);

      // Calculate pricing (same logic as payment function)
      const pickup = new Date(pickupDate as string);
      const drop   = new Date(dropDate as string);
      const hours  = (drop.getTime() - pickup.getTime()) / 3600000;
      if (hours <= 0) return json({ error: "Drop must be after pickup" }, 400);
      const pricePerDay = car.price_per_day as number;
      const days  = Math.max(1, Math.ceil(hours / 24));
      // Simple base calc: hourly tiers handled client-side; admin sets total manually if needed
      const baseFare     = Number(body.baseFare) || Math.round(pricePerDay * days);
      const delFee       = Number(rawDelivery) || 0;
      const gst          = Math.round((baseFare + delFee) * 0.18);
      const DEPOSIT      = Number(Deno.env.get("DEPOSIT_AMOUNT_INR")) || 1000;
      const depChoice    = rawDep === "now" ? "now" : "later";
      const depPaidNow   = depChoice === "now" || depositPaid === true;
      const total        = baseFare + delFee + gst + (depPaidNow ? DEPOSIT : 0);

      function makeId() { return "DS" + Date.now().toString(36).toUpperCase(); }
      const bookingId = makeId();
      const isConfirmed = profile.kyc_status === "verified";
      function genOtp() { return String(Math.floor(100000 + Math.random() * 900000)); }

      const { data: booking, error: bErr } = await sb.from("bookings").insert({
        id: crypto.randomUUID(), booking_id: bookingId,
        car_id: car.id, car_name: car.name,
        user_id: profile.id, customer: profile.name ?? (name || ""), phone,
        pickup_date: pickup.toISOString(), pickup_location: (pickupLocation as string) || "Pune",
        drop_date: drop.toISOString(), drop_location: (dropLocation as string) || "Pune",
        days, price_per_day: pricePerDay, total,
        deposit: 0, discount: 0, delivery_fee: delFee,
        deposit_amount: DEPOSIT, deposit_choice: depChoice,
        deposit_paid: depPaidNow, deposit_paid_at: depPaidNow ? new Date().toISOString() : null,
        deposit_razorpay_payment_id: depPaidNow ? (paymentMode as string || "cash") : null,
        razorpay_order_id: null, razorpay_payment_id: `manual_${bookingId}`,
        payment_status: "paid", paid_at: new Date().toISOString(),
        status: isConfirmed ? "confirmed" : "pending_kyc",
        checkin_otp: isConfirmed ? genOtp() : null,
        notes: notes ? String(notes) : null,
        amount_collected: rawAmountCollected != null ? Number(rawAmountCollected) : null,
      }).select("*").maybeSingle();
      if (bErr) throw bErr;

      // Send emails — customer confirmation + fleet manager/owner alert
      sendManualBookingAlert({
        customerEmail: (profile.email || email || undefined) as string | undefined,
        customerName: profile.name ?? (name as string) ?? "Customer",
        bookingId, carName: car.name as string,
        pickupDate: pickup.toISOString(), dropDate: drop.toISOString(),
        pickupLocation: (pickupLocation as string) ?? "Pune", total,
        customerPhone: phone as string,
        depositPaid: depPaidNow, depositAmount: DEPOSIT,
        paymentMode: (paymentMode as string) || "cash",
        notes: notes ? String(notes) : undefined,
      }).catch(() => {});
      notifyHostOfNewBooking(sb, car as Record<string, unknown>, { total, pickupDate: pickup.toISOString(), dropDate: drop.toISOString() });

      return json({ success: true, bookingId, booking: mapBooking(booking as Record<string, unknown>) });
    }


    // GET /pending-selfies — list bookings awaiting selfie verification
    if (req.method === "GET" && path === "/pending-selfies") {
      const { data } = await sb.from("bookings")
        .select("id, booking_id, customer, phone, car_name, pickup_date, notes, updated_at")
        .like("notes", "selfie:pending:%")
        .order("updated_at", { ascending: false });
      const rows = await Promise.all(((data ?? []) as Record<string, unknown>[]).map(async (b) => ({
        id: b.id, bookingId: b.booking_id, customer: b.customer, phone: b.phone,
        carName: b.car_name, pickupDate: b.pickup_date,
        selfieUrl: await signStorageUrl(sb, (b.notes as string).replace("selfie:pending:", "")),
        submittedAt: b.updated_at,
      })));
      return json(rows);
    }

    // PUT /selfie/:bookingId — approve or reject selfie (fleet/admin)
    const selfieMatch = path.match(/^\/selfie\/([^/]+)$/);
    if (req.method === "PUT" && selfieMatch) {
      const bookingId = selfieMatch[1];
      const { status, reason } = await req.json();
      const noteVal = status === "approved" ? "selfie:approved" : `selfie:rejected:${reason || "Identity could not be verified"}`;
      await sb.from("bookings").update({ notes: noteVal, updated_at: new Date().toISOString() }).eq("id", bookingId);
      return json({ success: true, status });
    }

    // GET /dashboard
    if (req.method === "GET" && path === "/dashboard") {
      const queries: Promise<unknown>[] = [
        sb.from("cars").select("*", { count: "exact", head: true }).eq("active", true),
        sb.from("bookings").select("*", { count: "exact", head: true }),
        sb.from("profiles").select("*", { count: "exact", head: true }),
      ];
      if (isAdmin) queries.push(sb.from("bookings").select("total").eq("payment_status", "paid"));
      const results = await Promise.all(queries) as Record<string, unknown>[];
      const [carsRes, bookingsRes, customersRes] = results;
      const revenue = isAdmin
        ? ((results[3] as { data: Record<string, unknown>[] }).data ?? []).reduce((s: number, b: Record<string, unknown>) => s + (b.total as number), 0)
        : null;
      return json({
        totalCars: (carsRes as { count: number }).count,
        totalBookings: (bookingsRes as { count: number }).count,
        totalCustomers: (customersRes as { count: number }).count,
        ...(isAdmin ? { revenue } : {}),
      });
    }

    // GET /bookings
    // Returns the 400 most recent bookings by default. Pass ?all=true for full
    // history (used by the revenue tab which needs all-time totals).
    // Photo signing is skipped for list view — the detail view calls /bookings/:id
    // which does the signing. Skipping it here eliminates ~5 HTTP requests per
    // booking that were happening on every panel load.
    if (req.method === "GET" && path === "/bookings") {
      const wantAll = url.searchParams.get("all") === "true";
      let q = sb.from("bookings").select("*").order("created_at", { ascending: false });
      if (!wantAll) q = q.limit(400);
      const { data, error } = await q;
      if (error) throw error;
      return json((data ?? []).map((b: Record<string, unknown>) => mapBooking(b)));
    }

    // PATCH /bookings/:id — admin edits booking fields
    const bkEditMatch = path.match(/^\/bookings\/([^/]+)$/);
    if (req.method === "PATCH" && bkEditMatch && isAdmin) {
      const body = await req.json() as Record<string, unknown>;
      const allowed: Record<string, string> = {
        pickupDate: "pickup_date", dropDate: "drop_date",
        pickupLocation: "pickup_location", dropLocation: "drop_location",
        carName: "car_name", carId: "car_id",
        total: "total", pricePerDay: "price_per_day", days: "days",
        amountCollected: "amount_collected",
        paymentMode: "payment_mode",
        notes: "notes", status: "status",
      };
      const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
      for (const [key, col] of Object.entries(allowed)) {
        if (key in body) upd[col] = body[key] === "" ? null : body[key];
      }
      if ("status" in upd) {
        const ALLOWED_STATUSES = new Set(["pending", "pending_kyc", "confirmed", "active", "completed", "cancelled", "no_show"]);
        if (!ALLOWED_STATUSES.has(upd.status as string)) return json({ error: "Invalid status value" }, 400);
      }
      if (Object.keys(upd).length === 1) return json({ error: "No valid fields to update" }, 400);
      const { data, error } = await sb.from("bookings")
        .update(upd).eq("id", bkEditMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Booking not found" }, 404);
      return json(await signBookingPhotos(mapBooking(data as Record<string, unknown>)));
    }

    // PUT /bookings/:id/status
    const bkStatusMatch = path.match(/^\/bookings\/([^/]+)\/status$/);
    if (req.method === "PUT" && bkStatusMatch) {
      const { status } = await req.json();
      const ALLOWED_STATUSES = new Set(["pending", "pending_kyc", "confirmed", "active", "completed", "cancelled", "no_show"]);
      if (!ALLOWED_STATUSES.has(status)) return json({ error: "Invalid status value" }, 400);
      const updates: Record<string, unknown> = { status, updated_at: new Date().toISOString() };
      if (status === "confirmed") {
        const { data: cur } = await sb.from("bookings").select("checkin_otp").eq("id", bkStatusMatch[1]).maybeSingle();
        if (!(cur as Record<string, unknown> | null)?.checkin_otp) updates.checkin_otp = generateOtp();
      }
      if (status === "active") {
        // Booking moved to active outside the customer's normal digital
        // check-in flow (e.g. staff correcting status for a manual/offline
        // booking) — that flow is what normally mints the checkout OTP, so
        // make sure one exists here too, or end-trip checkout has no OTP.
        const { data: cur } = await sb.from("bookings").select("checkout_otp").eq("id", bkStatusMatch[1]).maybeSingle();
        if (!(cur as Record<string, unknown> | null)?.checkout_otp) updates.checkout_otp = generateOtp();
      }
      if (status === "no_show") {
        updates.cancelled_at    = new Date().toISOString();
        updates.refund_amount   = 0;
        updates.refund_pct      = 0;
        updates.refund_reason   = "Customer did not arrive — no refund per cancellation policy.";
        updates.refund_status   = "not_applicable";
      }
      const { data, error } = await sb.from("bookings")
        .update(updates)
        .eq("id", bkStatusMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Booking not found" }, 404);
      return json(await signBookingPhotos(mapBooking(data as Record<string, unknown>)));
    }

    // PUT /bookings/:id/cancel — admin/fleet cancel with reason + email to customer
    // cancellationType: "car_unavailability" (full refund + alternatives) | "no_show" (no refund)
    const adminCancelMatch = path.match(/^\/bookings\/([^/]+)\/cancel$/);
    if (req.method === "PUT" && adminCancelMatch) {
      const id = adminCancelMatch[1];
      const { cancellationType, note } = await req.json() as { cancellationType: string; note?: string };
      const { data: booking } = await sb.from("bookings").select("*").eq("id", id).maybeSingle();
      const b = booking as Record<string, unknown> | null;
      if (!b) return json({ error: "Booking not found" }, 404);
      if (b.status === "cancelled" || b.status === "no_show")
        return json({ error: "Booking is already closed" }, 400);

      const isHostCancel = cancellationType === "host_cancelled";
      const isUnavail = cancellationType === "car_unavailability" || isHostCancel;
      const reasonText = cancellationType + (note ? `: ${note}` : "");

      const updates: Record<string, unknown> = {
        status: "cancelled", cancelled_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        refund_reason: reasonText,
        refund_amount: 0, refund_pct: 0, refund_status: "not_applicable",
      };

      // Car unavailability or host-caused cancellation → full refund to the
      // guest either way (never their fault); no_show → no refund.
      if (isUnavail && b.razorpay_payment_id && (b.total as number) > 0) {
        const paise = Math.round((b.total as number) * 100);
        try {
          const rf = await razorpayRefund(b.razorpay_payment_id as string, paise);
          updates.refund_amount = b.total; updates.refund_pct = 1;
          updates.razorpay_refund_id = rf.id; updates.refund_status = "refunded";
        } catch {
          updates.refund_amount = b.total; updates.refund_pct = 1;
          updates.refund_status = "pending_manual";
        }
      }

      await sb.from("bookings").update(updates).eq("id", id);

      // Host-caused cancellation: penalise the host instead of the guest —
      // the slab tightens the closer to pickup the cancellation lands,
      // since a last-minute cancellation is far more disruptive to the
      // guest than one with days of notice. Withheld from the host's
      // future payouts; no automated ledger beyond this booking row, so
      // admin nets it off manually when marking payouts.
      if (isHostCancel) {
        const { data: car } = await sb.from("cars").select("host_id").eq("id", b.car_id as string).maybeSingle();
        const hostId = (car as Record<string, unknown> | null)?.host_id as string | null;
        if (hostId) {
          const hoursNotice = (new Date(b.pickup_date as string).getTime() - Date.now()) / 3600000;
          const total = Number(b.total ?? 0);
          // Purely percentage-based by slab, but always applied — a host
          // cancellation never skips or waives this, whatever the amount
          // works out to.
          let penaltyPct: number, reliabilityHit: number;
          if (hoursNotice >= 72) { penaltyPct = 0.10; reliabilityHit = 5; }
          else if (hoursNotice >= 24) { penaltyPct = 0.25; reliabilityHit = 10; }
          else { penaltyPct = 0.50; reliabilityHit = 20; }
          const penaltyAmount = Math.round(total * penaltyPct);

          await sb.from("bookings").update({ host_cancellation_penalty: penaltyAmount, host_cancelled_at: new Date().toISOString() }).eq("id", id);

          const { data: host } = await sb.from("hosts").select("email, name, reliability_score").eq("id", hostId).maybeSingle();
          const h = host as Record<string, unknown> | null;
          if (h) {
            const newScore = Math.max(0, Number(h.reliability_score ?? 100) - reliabilityHit);
            await sb.from("hosts").update({ reliability_score: newScore }).eq("id", hostId);
            if (h.email) {
              sendHostCancellationPenaltyEmail({
                to: h.email as string, hostName: (h.name as string) ?? "", carName: b.car_name as string,
                penaltyAmount, hoursNotice,
              }).catch(() => {});
            }
          }
        }
      }

      // Resolve customer email (may be in booking row or profiles)
      let customerEmail: string | null = (b.email as string) || null;
      if (!customerEmail && b.user_id) {
        const { data: prof } = await sb.from("profiles").select("email").eq("id", b.user_id as string).maybeSingle();
        customerEmail = ((prof as Record<string, unknown> | null)?.email as string) || null;
      }

      const pISO   = b.pickup_date as string;
      const dISO   = b.drop_date  as string;
      const fmt    = (iso: string) => new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" });
      const cName  = escapeHtml(b.customer as string || "there");
      const bkId   = escapeHtml(b.booking_id as string || id);
      const carNm  = escapeHtml(b.car_name  as string || "your car");
      const totalF = Number(b.total || 0).toLocaleString("en-IN");
      const noteHtml = note ? `<p style="margin:12px 0 0;font-size:13px;color:#555"><strong>Note from our team:</strong> ${escapeHtml(note)}</p>` : "";

      // Build alternatives list for car_unavailability
      let alternatives: Record<string, unknown>[] = [];
      let altTableHtml = "";
      if (isUnavail) {
        const nowISO = new Date().toISOString();
        const [{ data: allCars }, { data: pauses }, { data: booked }, { data: held }] = await Promise.all([
          sb.from("cars").select("id,name,category,transmission,fuel,seats,price_per_day,image_url").eq("active", true),
          sb.from("car_pauses").select("car_id").lt("from_date", dISO).gt("to_date", pISO),
          sb.from("bookings").select("car_id").in("status", ["confirmed","active"]).neq("id", id).lt("pickup_date", dISO).gt("drop_date", pISO),
          sb.from("car_holds").select("car_id").lt("pickup_date", dISO).gt("drop_date", pISO).gt("expires_at", nowISO),
        ]);
        const blocked = new Set([
          b.car_id as string,
          ...((pauses ?? []) as Record<string, unknown>[]).map(p => p.car_id as string),
          ...((booked ?? []) as Record<string, unknown>[]).map(x => x.car_id as string),
          ...((held   ?? []) as Record<string, unknown>[]).map(h => h.car_id as string),
        ]);
        alternatives = ((allCars ?? []) as Record<string, unknown>[])
          .filter(c => !blocked.has(c.id as string))
          .slice(0, 4)
          .map(c => ({ id: c.id, name: c.name, category: c.category, transmission: c.transmission, fuel: c.fuel, seats: c.seats, pricePerDay: c.price_per_day, imageUrl: c.image_url }));

        if (alternatives.length > 0) {
          altTableHtml = `
            <p style="font-weight:700;font-size:14px;margin:20px 0 10px">✅ Cars available for your dates:</p>
            <table style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #eee;border-radius:8px;overflow:hidden">` +
            alternatives.map(alt => {
              const ppd  = alt.pricePerDay as number;
              const url  = `https://drivedilse.com/?car=${alt.id}&pickup=${encodeURIComponent(pISO)}&drop=${encodeURIComponent(dISO)}`;
              return `<tr style="border-bottom:1px solid #f0f0f0">
                <td style="padding:12px">
                  <div style="font-weight:700;color:#111">${escapeHtml(alt.name as string)}</div>
                  <div style="font-size:11px;color:#999;margin-top:2px">${escapeHtml(alt.category as string)} · ${escapeHtml(alt.transmission as string)} · ${alt.seats} seats</div>
                </td>
                <td style="padding:12px;text-align:right;white-space:nowrap">
                  <div style="font-weight:800;color:#c9a010">₹${ppd.toLocaleString("en-IN")}/day</div>
                  <div style="font-size:11px;color:#bbb">₹${Math.round(ppd/24).toLocaleString("en-IN")}/hr</div>
                </td>
                <td style="padding:12px;text-align:right">
                  <a href="${url}" style="background:#f5c518;color:#1a1407;font-size:11px;font-weight:800;padding:7px 14px;border-radius:20px;text-decoration:none">Book →</a>
                </td>
              </tr>`;
            }).join("") +
            `</table>
            <p style="text-align:center;margin-top:12px">
              <a href="https://drivedilse.com/?pickup=${encodeURIComponent(pISO)}&drop=${encodeURIComponent(dISO)}#fleet-sec"
                 style="color:#c9a010;font-size:13px;font-weight:600">Browse all available cars →</a>
            </p>`;
        } else {
          altTableHtml = `<p style="font-size:13px;color:#888;margin-top:16px">Visit <a href="https://drivedilse.com" style="color:#c9a010">drivedilse.com</a> to check all available cars.</p>`;
        }
      }

      // Send email
      if (customerEmail) {
        const header = `<div style="background:#1a1407;padding:20px 24px;border-radius:10px 10px 0 0"><span style="font-size:1.1rem;font-weight:900;color:#f5c518;letter-spacing:1px">DriveDilSe</span></div>`;
        const footer = `<p style="font-size:11px;color:#bbb;margin-top:20px;border-top:1px solid #eee;padding-top:12px">Questions? Reply to this email or WhatsApp <a href="https://wa.me/917709209765" style="color:#c9a010">+91 77092 09765</a>.</p>`;

        let body = "", subject = "";
        if (isUnavail) {
          subject = `Booking Cancelled — ${b.booking_id || id} | DriveDilSe`;
          body = `<p style="margin:0 0 14px;font-size:15px">Hi ${cName},</p>
            <p style="font-size:14px;line-height:1.7;margin:0 0 14px">
              We're sorry — your booking <strong>${bkId}</strong> for <strong>${carNm}</strong> has been
              <span style="color:#c0392b;font-weight:700">cancelled due to car unavailability</span>.
            </p>
            <table style="width:100%;font-size:13px;border-collapse:collapse;background:#fafafa;border-radius:8px;overflow:hidden;margin-bottom:4px">
              <tr><td style="padding:8px 12px;color:#888">Pickup</td><td style="padding:8px 12px;font-weight:600">${fmt(pISO)}</td></tr>
              <tr style="background:#f3f0e8"><td style="padding:8px 12px;color:#888">Drop</td><td style="padding:8px 12px;font-weight:600">${fmt(dISO)}</td></tr>
              <tr><td style="padding:8px 12px;color:#888">Refund</td><td style="padding:8px 12px;font-weight:700;color:#1a7a3c">₹${totalF} — full refund initiated (5–7 business days)</td></tr>
            </table>
            ${noteHtml}${altTableHtml}
            <p style="font-size:13px;color:#888;margin-top:16px;line-height:1.6">We sincerely apologise for the inconvenience and hope to serve you on your next trip.</p>`;
        } else {
          subject = `Booking Cancelled (No Show) — ${b.booking_id || id} | DriveDilSe`;
          body = `<p style="margin:0 0 14px;font-size:15px">Hi ${cName},</p>
            <p style="font-size:14px;line-height:1.7;margin:0 0 14px">
              Your booking <strong>${bkId}</strong> for <strong>${carNm}</strong> has been marked as
              <span style="color:#e67e22;font-weight:700">No Show</span> — our representative was unable to locate you at the scheduled pickup time.
            </p>
            <table style="width:100%;font-size:13px;border-collapse:collapse;background:#fafafa;border-radius:8px;overflow:hidden;margin-bottom:4px">
              <tr><td style="padding:8px 12px;color:#888">Pickup</td><td style="padding:8px 12px;font-weight:600">${fmt(pISO)}</td></tr>
              <tr style="background:#f3f0e8"><td style="padding:8px 12px;color:#888">Drop</td><td style="padding:8px 12px;font-weight:600">${fmt(dISO)}</td></tr>
              <tr><td style="padding:8px 12px;color:#888">Refund</td><td style="padding:8px 12px;font-weight:700;color:#c0392b">No refund — per our cancellation policy</td></tr>
            </table>
            ${noteHtml}
            <p style="font-size:13px;color:#888;margin-top:16px;line-height:1.6">
              Per our <a href="https://drivedilse.com/policy" style="color:#c9a010">cancellation policy</a>, no-show bookings are non-refundable.
              If you believe this is an error, please contact us immediately.
            </p>`;
        }

        const html = `<div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#333">${header}<div style="background:#fff;border:1px solid #eee;border-top:none;border-radius:0 0 10px 10px;padding:24px">${body}${footer}</div></div>`;
        await sendEmail(customerEmail, subject, html).catch(console.error);
      }

      const { data: updated } = await sb.from("bookings").select("*").eq("id", id).maybeSingle();
      return json({ success: true, booking: mapBooking(updated as Record<string, unknown>), alternatives });
    }

    // POST /bookings/:id/refund/mark-done — admin confirms a manual refund
    // (e.g. UPI/bank transfer) for a booking Razorpay couldn't auto-refund
    const markRefundMatch = path.match(/^\/bookings\/([^/]+)\/refund\/mark-done$/);
    if (req.method === "POST" && markRefundMatch && isAdmin) {
      const { data, error } = await sb.from("bookings")
        .update({ refund_status: "refunded_manually", updated_at: new Date().toISOString() })
        .eq("id", markRefundMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Booking not found" }, 404);
      return json(await signBookingPhotos(mapBooking(data as Record<string, unknown>)));
    }

    // POST /bookings/:id/deposit-refund/mark-done — admin confirms manual deposit refund
    // Body: { method: "cash" | "gpay", amount?: number }
    const markDepositRefundMatch = path.match(/^\/bookings\/([^/]+)\/deposit-refund\/mark-done$/);
    if (req.method === "POST" && markDepositRefundMatch && isAdmin) {
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const method = (body.method === "gpay" ? "gpay" : "cash") as string;
      const { data: bkRow } = await sb.from("bookings").select("deposit_amount, settlement_suggested_refund").eq("id", markDepositRefundMatch[1]).maybeSingle();
      const bkr = bkRow as Record<string, unknown> | null;
      const refundAmt = Number(body.amount) || Number(bkr?.settlement_suggested_refund) || Number(bkr?.deposit_amount) || 0;
      const { data, error } = await sb.from("bookings")
        .update({ deposit_refund_status: "refunded_manually", deposit_refund_id: method, deposit_refund_amount: refundAmt, updated_at: new Date().toISOString() })
        .eq("id", markDepositRefundMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Booking not found" }, 404);
      return json(await signBookingPhotos(mapBooking(data as Record<string, unknown>)));
    }

    // POST /bookings/:id/deposit/mark-paid — admin manually marks deposit collected
    // Body: { method: "cash" | "gpay" }
    const markDepositPaidMatch = path.match(/^\/bookings\/([^/]+)\/deposit\/mark-paid$/);
    if (req.method === "POST" && markDepositPaidMatch && isAdmin) {
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const method = (body.method === "gpay" ? "gpay" : "cash") as string;
      const { data, error } = await sb.from("bookings")
        .update({ deposit_paid: true, deposit_paid_at: new Date().toISOString(), deposit_razorpay_payment_id: method, updated_at: new Date().toISOString() })
        .eq("id", markDepositPaidMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Booking not found" }, 404);
      return json(await signBookingPhotos(mapBooking(data as Record<string, unknown>)));
    }

    // GET /bookings/pending-settlement-refunds — completed trips where the
    // fleet manager has filled the post-checkout checklist but the deposit
    // hasn't been refunded yet. This is the admin "notification" queue.
    if (req.method === "GET" && path === "/bookings/pending-settlement-refunds" && isAdmin) {
      const { data, error } = await sb.from("bookings").select("*")
        .eq("status", "completed").not("settlement_filled_at", "is", null)
        .is("deposit_refund_status", null).order("settlement_filled_at", { ascending: true });
      if (error) throw error;
      return json((data ?? []).map((b: Record<string, unknown>) => mapBooking(b)));
    }

    // GET /bookings/deposit-refund-history — all settled trips with a
    // non-null deposit_refund_status (failed, completed, or manual).
    if (req.method === "GET" && path === "/bookings/deposit-refund-history" && isAdmin) {
      const { data, error } = await sb.from("bookings").select("*")
        .eq("status", "completed").not("settlement_filled_at", "is", null)
        .not("deposit_refund_status", "is", null)
        .order("updated_at", { ascending: false });
      if (error) throw error;
      return json((data ?? []).map((b: Record<string, unknown>) => mapBooking(b)));
    }

    // GET /bookings/unregistered-payments — cross-checks Razorpay's captured
    // payments against our bookings table so the fleet manager can see any
    // payment that was captured but never turned into a booking (e.g. the
    // browser-callback-lost case the payment.captured webhook now prevents
    // going forward — see payment-webhook/index.ts — plus anything older).
    if (req.method === "GET" && path === "/bookings/unregistered-payments" && isAdmin) {
      const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 30));
      const from = Math.floor((Date.now() - days * 86400000) / 1000);
      const rzpAuth = btoa(`${Deno.env.get("RAZORPAY_KEY_ID")}:${Deno.env.get("RAZORPAY_KEY_SECRET")}`);

      const payments: Record<string, unknown>[] = [];
      let skip = 0;
      while (true) {
        const res = await fetch(`https://api.razorpay.com/v1/payments?from=${from}&count=100&skip=${skip}`, {
          headers: { "Authorization": `Basic ${rzpAuth}` },
        });
        if (!res.ok) throw new Error(await res.text());
        const page = await res.json();
        const items = (page.items ?? []) as Record<string, unknown>[];
        payments.push(...items);
        if (items.length < 100) break;
        skip += 100;
        if (skip >= 1000) break; // safety cap
      }

      // Payments with no order_id never went through our checkout (Razorpay
      // test-mode/dashboard transactions) — nothing was ever going to book.
      const captured = payments.filter((p) => p.status === "captured" && p.order_id);
      const paymentIds = captured.map((p) => p.id as string);
      const { data: matched } = paymentIds.length
        ? await sb.from("bookings").select("razorpay_payment_id").in("razorpay_payment_id", paymentIds)
        : { data: [] as Record<string, unknown>[] };
      const matchedIds = new Set(((matched ?? []) as Record<string, unknown>[]).map((b) => b.razorpay_payment_id as string));

      const orphaned = captured
        .filter((p) => !matchedIds.has(p.id as string))
        .map((p) => ({
          paymentId: p.id, orderId: p.order_id, amount: (p.amount as number) / 100,
          createdAt: new Date((p.created_at as number) * 1000).toISOString(),
          contact: p.contact, email: p.email, method: p.method,
        }));

      return json({ daysChecked: days, orphaned });
    }

    // GET /bookings/:id — single-booking detail with signed check-in/checkout
    // photo URLs (the list endpoint above skips signing for performance).
    const bkDetailMatch = path.match(/^\/bookings\/([^/]+)$/);
    if (req.method === "GET" && bkDetailMatch) {
      const { data, error } = await sb.from("bookings").select("*").eq("id", bkDetailMatch[1]).maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Booking not found" }, 404);
      return json(await signBookingPhotos(mapBooking(data as Record<string, unknown>)));
    }

    // POST /bookings/:id/settlement — fleet manager (or admin) records
    // post-checkout deductions against the deposit: damage, FASTag, fuel,
    // and a late-return/unbilled-extension charge. Produces a suggested
    // refund = deposit - deductions, which admin reviews before refunding.
    const settlementMatch = path.match(/^\/bookings\/([^/]+)\/settlement$/);
    if (req.method === "POST" && settlementMatch) {
      const { damageAmount, fastagAmount, fuelAmount, extensionAmount, notes } = await req.json();
      const { data: booking } = await sb.from("bookings").select("*").eq("id", settlementMatch[1]).maybeSingle();
      const b = booking as Record<string, unknown> | null;
      if (!b) return json({ error: "Booking not found" }, 404);
      if (b.status !== "completed") return json({ error: "Booking is not completed yet" }, 400);

      const damage    = Math.max(0, Number(damageAmount) || 0);
      const fastag    = Math.max(0, Number(fastagAmount) || 0);
      const fuel      = Math.max(0, Number(fuelAmount) || 0);
      const extension = Math.max(0, Number(extensionAmount) || 0);
      const depositAmt = Number(b.deposit_amount) || 0;
      const suggestedRefund = Math.max(0, depositAmt - damage - fastag - fuel - extension);

      const { data, error } = await sb.from("bookings").update({
        settlement_filled_at: new Date().toISOString(),
        settlement_damage_amount: damage, settlement_fastag_amount: fastag,
        settlement_fuel_amount: fuel, settlement_extension_amount: extension,
        settlement_notes: notes ?? "", settlement_suggested_refund: suggestedRefund,
        updated_at: new Date().toISOString(),
      }).eq("id", settlementMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      return json(mapBooking(data as Record<string, unknown>));
    }

    // POST /bookings/:id/deposit/settle-refund — admin reviews the suggested
    // amount (or overrides it) and actually triggers the Razorpay refund.
    const settleRefundMatch = path.match(/^\/bookings\/([^/]+)\/deposit\/settle-refund$/);
    if (req.method === "POST" && settleRefundMatch && isAdmin) {
      const { amount } = await req.json();
      const { data: booking } = await sb.from("bookings").select("*").eq("id", settleRefundMatch[1]).maybeSingle();
      const b = booking as Record<string, unknown> | null;
      if (!b) return json({ error: "Booking not found" }, 404);
      if (!b.deposit_paid) return json({ error: "No deposit was collected on this booking" }, 400);

      const refundAmount = Math.max(0, Math.min(Number(amount) || 0, Number(b.deposit_amount) || 0));
      let refundStatus = "needs_manual";
      let refundId: string | null = null;

      if (refundAmount > 0) {
        const paymentId = b.deposit_razorpay_payment_id as string;
        // Only attempt an online refund when we have a real Razorpay payment ID
        // (always starts with "pay_"). Manual bookings store "cash"/"gpay"/"online"
        // as the payment ID — passing those to Razorpay causes the failed_needs_manual error.
        if (paymentId && paymentId.startsWith("pay_")) {
          try {
            const refund = await razorpayRefund(paymentId, Math.round(refundAmount * 100));
            refundId = refund.id;
            refundStatus = "refunded";
          } catch (e) {
            console.error("Deposit settle-refund failed for booking", settleRefundMatch[1], (e as Error).message);
            refundStatus = "failed_needs_manual";
          }
        }
        // else: cash/gpay/unknown — stays "needs_manual" so admin marks it done manually
      } else {
        refundStatus = "refunded"; // nothing owed back — fully consumed by deductions
      }

      const { data, error } = await sb.from("bookings").update({
        deposit_refund_amount: refundAmount, deposit_refund_status: refundStatus,
        deposit_refund_id: refundId, updated_at: new Date().toISOString(),
      }).eq("id", settleRefundMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      return json(mapBooking(data as Record<string, unknown>));
    }

    // POST /bookings/:id/checkin-otp — reveal check-in OTP to admin
    const ciOtpMatch = path.match(/^\/bookings\/([^/]+)\/checkin-otp$/);
    if (req.method === "POST" && ciOtpMatch) {
      const { data: b } = await sb.from("bookings").select("checkin_otp, status").eq("id", ciOtpMatch[1]).maybeSingle();
      const bk = b as Record<string, unknown> | null;
      if (!bk) return json({ error: "Booking not found" }, 404);
      if (bk.status !== "confirmed") return json({ error: "Booking is not in confirmed state" }, 400);
      return json({ otp: bk.checkin_otp });
    }

    // POST /bookings/:id/checkout-otp — reveal checkout OTP to admin
    const coOtpMatch = path.match(/^\/bookings\/([^/]+)\/checkout-otp$/);
    if (req.method === "POST" && coOtpMatch) {
      const { data: b } = await sb.from("bookings").select("checkout_otp, status").eq("id", coOtpMatch[1]).maybeSingle();
      const bk = b as Record<string, unknown> | null;
      if (!bk) return json({ error: "Booking not found" }, 404);
      if (bk.status !== "active") return json({ error: "Booking is not active" }, 400);
      return json({ otp: bk.checkout_otp });
    }


    // GET /customers — returns all profiles with booking count
    if (req.method === "GET" && path === "/customers") {
      const { data, error } = await sb.from("profiles")
        .select("id, phone, name, dob, email, aadhaar_url, dl_url, aadhaar_uploaded, dl_verified, kyc_status, phone_verified, created_at")
        .order("created_at", { ascending: false });
      if (error) throw error;
      const profiles = (data ?? []) as Record<string, unknown>[];

      // Fetch booking counts for all phones in one query
      const phones = profiles.map(u => u.phone as string).filter(Boolean);
      const { data: bkData } = phones.length
        ? await sb.from("bookings").select("phone").in("phone", phones).neq("status", "cancelled")
        : { data: [] };
      const bkCount: Record<string, number> = {};
      for (const b of (bkData ?? []) as Record<string, unknown>[]) {
        const ph = b.phone as string;
        bkCount[ph] = (bkCount[ph] || 0) + 1;
      }

      return json(profiles.map((u: Record<string, unknown>) => ({
        _id: u.id, id: u.id,
        phone: u.phone, name: u.name, email: u.email, dob: u.dob,
        createdAt: u.created_at,
        bookingCount: bkCount[u.phone as string] || 0,
        kyc: {
          status: u.kyc_status || "pending",
          hasAadhaar: !!(u.aadhaar_url),
          hasDl: !!(u.dl_url),
          aadhaarUploaded: u.aadhaar_uploaded,
          dlVerified: u.dl_verified,
        },
      })));
    }

    // GET /customers/:id/docs — sign and return KYC doc URLs on demand
    const custDocsMatch = path.match(/^\/customers\/([^/]+)\/docs$/);
    if (req.method === "GET" && custDocsMatch) {
      const { data: p } = await sb.from("profiles").select("aadhaar_url, dl_url").eq("id", custDocsMatch[1]).maybeSingle();
      if (!p) return json({ error: "Not found" }, 404);
      const pr = p as Record<string, unknown>;
      return json({
        aadhaarUrl: await signStorageUrl(sb, pr.aadhaar_url as string),
        dlUrl: await signStorageUrl(sb, pr.dl_url as string),
      });
    }

    // GET /blacklist — admin only
    if (req.method === "GET" && path === "/blacklist") {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { data, error } = await sb.from("blacklist").select("*").order("blacklisted_at", { ascending: false });
      if (error) throw error;
      return json(data ?? []);
    }

    // POST /blacklist — add a phone to blacklist
    if (req.method === "POST" && path === "/blacklist") {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { phone, reason } = await req.json() as { phone: string; reason?: string };
      if (!phone) return json({ error: "phone required" }, 400);
      const clean = phone.replace(/\D/g, "");
      const { data, error } = await sb.from("blacklist").upsert({ phone: clean, reason: reason || null, blacklisted_at: new Date().toISOString() }, { onConflict: "phone" }).select("*").maybeSingle();
      if (error) throw error;
      return json(data);
    }

    // DELETE /blacklist/:phone — remove from blacklist
    const blMatch = path.match(/^\/blacklist\/([^/]+)$/);
    if (req.method === "DELETE" && blMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const phone = decodeURIComponent(blMatch[1]).replace(/\D/g, "");
      const { error } = await sb.from("blacklist").delete().eq("phone", phone);
      if (error) throw error;
      return json({ success: true });
    }

    // PUT /customers/:id/kyc
    const kycMatch = path.match(/^\/customers\/([^/]+)\/kyc$/);
    if (req.method === "PUT" && kycMatch) {
      const { status } = await req.json();
      const updates: Record<string, unknown> = { kyc_status: status };
      if (status === "verified") updates.dl_verified = true;
      const { data, error } = await sb.from("profiles").update(updates).eq("id", kycMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "User not found" }, 404);
      const p2 = data as Record<string, unknown>;
      // When KYC is verified, confirm all pending_kyc bookings for this user
      // Match by BOTH user_id AND phone to handle profile recreations
      if (status === "verified") {
        const { data: toConfirm } = await sb.from("bookings").select("id, booking_id, car_name, pickup_date, drop_date, pickup_location, total, days, delivery_fee, coupon_discount, price_per_day")
          .or(`user_id.eq.${kycMatch[1]},phone.eq.${p2.phone as string}`)
          .eq("status", "pending_kyc");
        // Each booking gets its own OTP — generated now so the fleet manager
        // has it ready as soon as the booking is confirmed, not after photos.
        if (p2.email) {
          ((toConfirm ?? []) as Record<string, unknown>[]).forEach((row) => {
            sendBookingConfirmationEmail({
              to: p2.email as string, customerName: p2.name as string, bookingId: row.booking_id as string,
              carName: row.car_name as string, pickupDate: row.pickup_date as string, dropDate: row.drop_date as string,
              pickupLocation: row.pickup_location as string, total: row.total as number,
              customerPhone: p2.phone as string | undefined,
            }).catch((e) => console.error("Booking confirmation email failed", row.booking_id, (e as Error).message));
          });
        }
        await Promise.all(((toConfirm ?? []) as Record<string, unknown>[]).map((row) =>
          sb.from("bookings").update({
            status: "confirmed", checkin_otp: generateOtp(), updated_at: new Date().toISOString(),
          }).eq("id", row.id as string)
        ));
      }
      const p = data as Record<string, unknown>;
      return json({
        _id: p.id, id: p.id, phone: p.phone, name: p.name,
        kyc: {
          status: p.kyc_status,
          aadhaarUrl: await signStorageUrl(sb, p.aadhaar_url as string),
          dlUrl: await signStorageUrl(sb, p.dl_url as string),
        },
      });
    }

    // GET /fleet
    if (req.method === "GET" && path === "/fleet") {
      const { data: cars, error } = await sb.from("cars").select("*").order("name", { ascending: true });
      if (error) throw error;
      const ids = (cars ?? []).map((c: Record<string, unknown>) => c.id as string);
      const { data: pauses } = ids.length ? await sb.from("car_pauses").select("*").in("car_id", ids) : { data: [] };
      const pauseMap: Record<string, Record<string, unknown>[]> = {};
      for (const p of pauses ?? []) {
        const pp = p as Record<string, unknown>;
        const cid = pp.car_id as string;
        if (!pauseMap[cid]) pauseMap[cid] = [];
        pauseMap[cid].push(pp);
      }
      return json((cars ?? []).map((c: Record<string, unknown>) => mapCar(c, pauseMap[c.id as string] ?? [])));
    }

    // GET /holds — every currently-active (unexpired) temporary hold, with
    // the car's name joined in. Read-only diagnostic for support: lets staff
    // see at a glance which cars are mid-checkout for someone else right now
    // versus genuinely stuck (a hold that should have expired but didn't).
    if (req.method === "GET" && path === "/holds") {
      const nowISO = new Date().toISOString();
      const { data: holds, error } = await sb.from("car_holds").select("*")
        .gt("expires_at", nowISO).order("expires_at", { ascending: true });
      if (error) throw error;
      const carIds = [...new Set((holds ?? []).map((h: Record<string, unknown>) => h.car_id as string))];
      const { data: cars } = carIds.length
        ? await sb.from("cars").select("id, name, car_number").in("id", carIds)
        : { data: [] };
      const carMap = new Map((cars ?? []).map((c: Record<string, unknown>) => [c.id as string, c]));
      return json((holds ?? []).map((h: Record<string, unknown>) => {
        const car = carMap.get(h.car_id as string) as Record<string, unknown> | undefined;
        return {
          carId: h.car_id, carName: car?.name ?? "(unknown car)", carNumber: car?.car_number ?? null,
          pickupDate: h.pickup_date, dropDate: h.drop_date,
          sessionId: h.session_id, expiresAt: h.expires_at,
          minutesLeft: Math.round((new Date(h.expires_at as string).getTime() - Date.now()) / 60000),
        };
      }));
    }

    // POST /fleet — create new car
    if (req.method === "POST" && path === "/fleet") {
      const body = await req.json();
      const { name, category, vehicleType, transmission, fuel, seats, pricePerDay, features,
              carNumber, rcExpiry, insuranceExpiry, pucExpiry, fitnessExpiry } = body;
      if (!name || !pricePerDay) return json({ error: "name and pricePerDay required" }, 400);
      const { data, error } = await sb.from("cars").insert({
        id: crypto.randomUUID(), name, category: category || "Hatchback",
        vehicle_type: vehicleType === "bike" ? "bike" : "car",
        transmission: transmission || "Manual", fuel: fuel || "Petrol",
        seats: seats || 5, price_per_day: pricePerDay, features: features ?? [],
        deposit: 0, active: true, image_url: "", images: [],
        car_number: carNumber || null, rc_expiry: rcExpiry || null,
        insurance_expiry: insuranceExpiry || null, puc_expiry: pucExpiry || null,
        fitness_expiry: fitnessExpiry || null,
      }).select("*").maybeSingle();
      if (error) throw error;
      return json(mapCar(data as Record<string, unknown>), 201);
    }

    // POST /fleet/:id/photo — upload a photo for a car into one of three
    // sections: cover (single photo, overwrites), exterior or interior
    // (multiple, capped at 5 each)
    const SECTION_CAP: Record<string, number> = { exterior: 5, interior: 5 };
    const photoMatch = path.match(/^\/fleet\/([^/]+)\/photo$/);
    if (req.method === "POST" && photoMatch) {
      const carId = photoMatch[1];
      const fd = await req.formData();
      const file = fd.get("photo") as File | null;
      const section = ((fd.get("section") as string) || "exterior").toLowerCase();
      if (!file) return json({ error: "photo field required" }, 400);
      if (!["cover", "exterior", "interior"].includes(section)) return json({ error: "Invalid section" }, 400);
      const imgErr = validateImage(file);
      if (imgErr) return json({ error: imgErr }, 400);

      const { data: carRow } = await sb.from("cars").select("cover_photo, exterior_photos, interior_photos, image_url, images").eq("id", carId).maybeSingle();
      const c = (carRow as Record<string, unknown>) || {};

      if (section === "exterior" || section === "interior") {
        const col = section === "exterior" ? "exterior_photos" : "interior_photos";
        const existing = (c[col] as string[] | null) || [];
        if (existing.length >= SECTION_CAP[section]) return json({ error: `Maximum ${SECTION_CAP[section]} ${section} photos allowed` }, 400);
      }

      const ext = file.type.includes("png") ? "png" : file.type.includes("webp") ? "webp" : "jpg";
      const storagePath = `${carId}/${section}/${Date.now()}.${ext}`;
      const buf = new Uint8Array(await file.arrayBuffer());
      const { error: upErr } = await sb.storage.from("cars").upload(storagePath, buf, { contentType: file.type, upsert: false });
      if (upErr) throw upErr;
      const publicUrl = sb.storage.from("cars").getPublicUrl(storagePath).data.publicUrl;

      const updates: Record<string, unknown> = {};
      // Keep the legacy image_url/images columns in sync so any code still
      // reading them (old cached clients, reports) doesn't break.
      updates.images = [...((c.images as string[] | null) || []), publicUrl];
      if (section === "cover") {
        updates.cover_photo = publicUrl;
        updates.image_url = publicUrl; // cover always takes priority as the legacy "main" image
      } else {
        const col = section === "exterior" ? "exterior_photos" : "interior_photos";
        updates[col] = [...((c[col] as string[] | null) || []), publicUrl];
        if (!c.cover_photo && !c.image_url) updates.image_url = publicUrl;
      }

      await sb.from("cars").update(updates).eq("id", carId);
      const { data: updated } = await sb.from("cars").select("*").eq("id", carId).maybeSingle();
      return json(mapCar(updated as Record<string, unknown>));
    }

    // DELETE /fleet/:id/photo — remove a photo from a section
    if (req.method === "DELETE" && photoMatch) {
      const { url, section } = await req.json();
      const carId = photoMatch[1];
      const { data: carRow } = await sb.from("cars").select("*").eq("id", carId).maybeSingle();
      const c = carRow as Record<string, unknown>;
      if (!c) return json({ error: "Car not found" }, 404);

      const updates: Record<string, unknown> = {};
      if (section === "cover") {
        updates.cover_photo = "";
      } else if (section === "interior") {
        updates.interior_photos = ((c.interior_photos as string[] | null) || []).filter((u) => u !== url);
      } else {
        updates.exterior_photos = ((c.exterior_photos as string[] | null) || []).filter((u) => u !== url);
      }
      const legacyImages = ((c.images as string[] | null) || []).filter((u) => u !== url);
      updates.images = legacyImages;
      if (c.image_url === url) updates.image_url = legacyImages[0] || "";

      await sb.from("cars").update(updates).eq("id", carId);
      const { data: updated } = await sb.from("cars").select("*").eq("id", carId).maybeSingle();
      return json(mapCar(updated as Record<string, unknown>));
    }

    // POST /fleet/:id/upload-doc — upload a compliance document for a car
    // Accepts multipart form: { docType: 'rc'|'insurance'|'puc'|'fitness', file: File }
    const uploadDocMatch = path.match(/^\/fleet\/([^/]+)\/upload-doc$/);
    if (req.method === "POST" && uploadDocMatch) {
      const carId = uploadDocMatch[1];
      const fd = await req.formData();
      const file = fd.get("file") as File | null;
      const docType = (fd.get("docType") as string || "").toLowerCase();
      const VALID_DOC_TYPES: Record<string, string> = {
        rc: "rc_doc_url", insurance: "insurance_doc_url",
        puc: "puc_doc_url", fitness: "fitness_doc_url",
      };
      if (!file) return json({ error: "file required" }, 400);
      if (!VALID_DOC_TYPES[docType]) return json({ error: "docType must be rc, insurance, puc, or fitness" }, 400);

      const ALLOWED = new Set(["application/pdf","image/jpeg","image/jpg","image/png","image/webp"]);
      if (!ALLOWED.has(file.type)) return json({ error: "Only PDF, JPEG, PNG, or WEBP accepted" }, 400);
      if (file.size > 10 * 1024 * 1024) return json({ error: "File must be smaller than 10 MB" }, 400);

      const ext = file.type.includes("pdf") ? "pdf" : file.type.includes("png") ? "png" : "jpg";
      const storagePath = `${carId}/${docType}.${ext}`;
      const buf = new Uint8Array(await file.arrayBuffer());
      const { error: upErr } = await sb.storage.from("car-docs").upload(storagePath, buf, { contentType: file.type, upsert: true });
      if (upErr) throw upErr;
      // Store bare storage path — bucket is private, URLs are signed on read by the fleet function.
      await sb.from("cars").update({ [VALID_DOC_TYPES[docType]]: storagePath }).eq("id", carId);
      return json({ success: true, docType });
    }

    // DELETE /fleet/:id/delete-doc — remove a compliance document
    const deleteDocMatch = path.match(/^\/fleet\/([^/]+)\/delete-doc$/);
    if (req.method === "DELETE" && deleteDocMatch) {
      const carId = deleteDocMatch[1];
      const { docType } = await req.json() as { docType: string };
      const VALID_DOC_COLS: Record<string, string> = {
        rc: "rc_doc_url", insurance: "insurance_doc_url",
        puc: "puc_doc_url", fitness: "fitness_doc_url",
      };
      if (!VALID_DOC_COLS[docType]) return json({ error: "Invalid docType" }, 400);
      await sb.from("cars").update({ [VALID_DOC_COLS[docType]]: null }).eq("id", carId);
      return json({ success: true });
    }

    // PUT /fleet/:id/toggle
    const toggleMatch = path.match(/^\/fleet\/([^/]+)\/toggle$/);
    if (req.method === "PUT" && toggleMatch) {
      const { data: car } = await sb.from("cars").select("active").eq("id", toggleMatch[1]).maybeSingle();
      if (!car) return json({ error: "Car not found" }, 404);
      const { data, error } = await sb.from("cars")
        .update({ active: !(car as Record<string, unknown>).active })
        .eq("id", toggleMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      return json(mapCar(data as Record<string, unknown>));
    }

    // PUT /fleet/:id — update car details (must come after toggle match)
    const carEditMatch = path.match(/^\/fleet\/([^/]+)$/);
    if (req.method === "PUT" && carEditMatch) {
      const body = await req.json();
      const updates: Record<string, unknown> = {};
      if (body.name            !== undefined) updates.name            = body.name;
      if (body.category        !== undefined) updates.category        = body.category;
      if (body.vehicleType     !== undefined) updates.vehicle_type     = body.vehicleType === "bike" ? "bike" : "car";
      if (body.transmission    !== undefined) updates.transmission    = body.transmission;
      if (body.fuel            !== undefined) updates.fuel            = body.fuel;
      if (body.seats           !== undefined) updates.seats           = body.seats;
      if (body.pricePerDay     !== undefined) updates.price_per_day   = body.pricePerDay;
      if (body.features        !== undefined) updates.features        = body.features;
      if (body.carNumber       !== undefined) updates.car_number       = body.carNumber || null;
      if (body.rcExpiry        !== undefined) updates.rc_expiry        = body.rcExpiry || null;
      if (body.insuranceExpiry !== undefined) updates.insurance_expiry = body.insuranceExpiry || null;
      if (body.pucExpiry       !== undefined) updates.puc_expiry       = body.pucExpiry || null;
      if (body.fitnessExpiry   !== undefined) updates.fitness_expiry   = body.fitnessExpiry || null;
      const { data, error } = await sb.from("cars").update(updates).eq("id", carEditMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Car not found" }, 404);
      return json(mapCar(data as Record<string, unknown>));
    }

    // DELETE /fleet/:id — Admin only. Permanently removes a car. Bookings
    // store their own car name/price at booking time rather than joining
    // live, so historical booking records keep displaying correctly after
    // the car row is gone; only that car's reviews are cascade-deleted.
    if (req.method === "DELETE" && carEditMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const carId = carEditMatch[1];
      const { error } = await sb.from("cars").delete().eq("id", carId);
      if (error) throw error;
      return json({ success: true });
    }

    // POST /fleet/:id/pause — Admin or Fleet Manager can pause a car
    const pauseMatch = path.match(/^\/fleet\/([^/]+)\/pause$/);
    if (req.method === "POST" && pauseMatch) {
      const { from, to, note } = await req.json();
      const { data: car } = await sb.from("cars").select("id").eq("id", pauseMatch[1]).maybeSingle();
      if (!car) return json({ error: "Car not found" }, 404);
      const { data, error } = await sb.from("car_pauses").insert({
        id: crypto.randomUUID(), car_id: pauseMatch[1],
        from_date: new Date(from).toISOString(), to_date: new Date(to).toISOString(), note: note ?? "",
      }).select("*").maybeSingle();
      if (error) throw error;
      return json(data);
    }

    // DELETE /fleet/:id/pause/:pauseId — Admin or Fleet Manager
    const deletePauseMatch = path.match(/^\/fleet\/([^/]+)\/pause\/([^/]+)$/);
    if (req.method === "DELETE" && deletePauseMatch) {
      const { error } = await sb.from("car_pauses").delete().eq("id", deletePauseMatch[2]).eq("car_id", deletePauseMatch[1]);
      if (error) throw error;
      return json({ success: true });
    }

    // GET /pricing/suggestions — Admin only. Lists pending smart-pricing
    // suggestions derived from the competitor scraper (see
    // scripts/competitor-pricing/scrape.mjs). Suggestions are never
    // auto-applied to cars.price_per_day; admin approves each one.
    if (req.method === "GET" && path === "/pricing/suggestions") {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { data, error } = await sb.from("pricing_suggestions")
        .select("*").eq("status", "pending").order("created_at", { ascending: false });
      if (error) throw error;
      return json(data);
    }

    // POST /pricing/suggestions/:id/apply — Admin only. Applies the
    // suggested price to every active car in that category.
    const applySuggestionMatch = path.match(/^\/pricing\/suggestions\/([^/]+)\/apply$/);
    if (req.method === "POST" && applySuggestionMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { data: suggestion } = await sb.from("pricing_suggestions")
        .select("*").eq("id", applySuggestionMatch[1]).maybeSingle();
      if (!suggestion) return json({ error: "Suggestion not found" }, 404);
      const s = suggestion as Record<string, unknown>;
      if (s.status !== "pending") return json({ error: "Suggestion already resolved" }, 400);

      const { error: updateErr } = await sb.from("cars")
        .update({ price_per_day: s.suggested_price })
        .eq("category", s.category).eq("active", true);
      if (updateErr) throw updateErr;

      const { data, error } = await sb.from("pricing_suggestions")
        .update({ status: "applied", resolved_at: new Date().toISOString() })
        .eq("id", applySuggestionMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      return json(data);
    }

    // POST /pricing/suggestions/:id/dismiss — Admin only.
    const dismissSuggestionMatch = path.match(/^\/pricing\/suggestions\/([^/]+)\/dismiss$/);
    if (req.method === "POST" && dismissSuggestionMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { data, error } = await sb.from("pricing_suggestions")
        .update({ status: "dismissed", resolved_at: new Date().toISOString() })
        .eq("id", dismissSuggestionMatch[1]).eq("status", "pending").select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Suggestion not found or already resolved" }, 404);
      return json(data);
    }

    // POST /fleet/:id/manual-booking — Fleet Manager only. Records a booking made
    // elsewhere (e.g. Zoomcar) so the car shows as unavailable here and it appears
    // on the daily schedule.
    const manualBkMatch = path.match(/^\/fleet\/([^/]+)\/manual-booking$/);
    if (req.method === "POST" && manualBkMatch) {
      if (isAdmin) return json({ error: "Admin has view-only access to the schedule. Use a Fleet Manager account to add a booking." }, 403);
      const carId = manualBkMatch[1];
      const { source, customer, phone, pickupDate, dropDate, pickupLocation, dropLocation, notes } = await req.json();
      if (!pickupDate || !dropDate) return json({ error: "pickupDate and dropDate required" }, 400);

      const { data: car } = await sb.from("cars").select("id, name, price_per_day").eq("id", carId).maybeSingle();
      if (!car) return json({ error: "Car not found" }, 404);
      const c = car as Record<string, unknown>;

      const pickup = new Date(pickupDate), drop = new Date(dropDate);
      if (!(drop > pickup)) return json({ error: "Drop date must be after pickup date" }, 400);
      const pISO = pickup.toISOString(), dISO = drop.toISOString();

      const [{ data: conflict }, { data: pauseConflict }] = await Promise.all([
        sb.from("bookings").select("id").eq("car_id", carId)
          .in("status", ["confirmed", "active", "completed", "pending_kyc"]).lt("pickup_date", dISO).gt("drop_date", pISO).maybeSingle(),
        sb.from("car_pauses").select("id").eq("car_id", carId)
          .lt("from_date", dISO).gt("to_date", pISO).maybeSingle(),
      ]);
      if (conflict) return json({ error: "Car is already booked for these dates" }, 400);
      if (pauseConflict) return json({ error: "Car is paused for these dates (maintenance/other platform)" }, 400);

      const days = Math.max(1, Math.ceil((drop.getTime() - pickup.getTime()) / (24 * 3600000)));
      const { data: booking, error } = await sb.from("bookings").insert({
        id: crypto.randomUUID(), booking_id: makeBookingId(),
        car_id: c.id, car_name: c.name,
        customer: customer || (source || "External"), phone: phone || "",
        pickup_date: pISO, pickup_location: pickupLocation || "",
        drop_date: dISO, drop_location: dropLocation || "",
        days, price_per_day: c.price_per_day, total: 0,
        deposit: 0, discount: 0, delivery_fee: 0,
        payment_status: "external", status: "confirmed",
        source: source || "Manual", notes: notes || "",
      }).select("*").maybeSingle();
      if (error) throw error;
      return json(mapBooking(booking as Record<string, unknown>), 201);
    }

    // GET /schedule/today — today's pickups & drop-offs for the checklist
    if (req.method === "GET" && path === "/schedule/today") {
      const now = new Date();
      const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
      const dayEnd   = new Date(now); dayEnd.setHours(23, 59, 59, 999);
      const [{ data: pickups }, { data: drops }] = await Promise.all([
        sb.from("bookings").select("*").neq("status", "cancelled")
          .gte("pickup_date", dayStart.toISOString()).lte("pickup_date", dayEnd.toISOString()),
        sb.from("bookings").select("*").neq("status", "cancelled")
          .gte("drop_date", dayStart.toISOString()).lte("drop_date", dayEnd.toISOString()),
      ]);
      const items = [
        ...(pickups ?? []).map((b: Record<string, unknown>) => ({
          id: b.id, bookingId: b.booking_id, type: "pickup", time: b.pickup_date,
          carName: b.car_name, customer: b.customer, phone: b.phone, location: b.pickup_location,
          source: b.source ?? "website", done: !!b.pickup_done,
        })),
        ...(drops ?? []).map((b: Record<string, unknown>) => ({
          id: b.id, bookingId: b.booking_id, type: "drop", time: b.drop_date,
          carName: b.car_name, customer: b.customer, phone: b.phone, location: b.drop_location,
          source: b.source ?? "website", done: !!b.drop_done,
        })),
      ];
      items.sort((a, b) => new Date(a.time as string).getTime() - new Date(b.time as string).getTime());
      return json(items);
    }

    // PUT /bookings/:id/checklist — Fleet Manager only; ticks off a pickup or drop
    const checklistMatch = path.match(/^\/bookings\/([^/]+)\/checklist$/);
    if (req.method === "PUT" && checklistMatch) {
      if (isAdmin) return json({ error: "Admin has view-only access to the schedule. Use a Fleet Manager account to update it." }, 403);
      const { type, done } = await req.json();
      if (type !== "pickup" && type !== "drop") return json({ error: "type must be pickup or drop" }, 400);
      const col = type === "pickup" ? "pickup_done" : "drop_done";
      const { data, error } = await sb.from("bookings").update({ [col]: !!done }).eq("id", checklistMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Booking not found" }, 404);
      return json(mapBooking(data as Record<string, unknown>));
    }

    // GET /coupons — list all coupons (admin only)
    if (req.method === "GET" && path === "/coupons") {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { data, error } = await sb.from("coupons").select("*").order("created_at", { ascending: false });
      if (error) throw error;
      return json((data ?? []).map((c: Record<string, unknown>) => mapCoupon(c)));
    }

    // POST /coupons — create coupon (admin only)
    if (req.method === "POST" && path === "/coupons") {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { code, title, description, type, value, minAmount, active, newCustomerOnly, isPublic } = await req.json();
      if (!code || !title || !value) return json({ error: "code, title and value required" }, 400);
      const { data, error } = await sb.from("coupons").insert({
        id: crypto.randomUUID(), code: String(code).toUpperCase().trim(), title,
        description: description ?? "", type: type === "flat" ? "flat" : "percent",
        value, min_amount: minAmount ?? 0, active: active !== false,
        new_customer_only: newCustomerOnly === true,
        is_public: isPublic !== false,
      }).select("*").maybeSingle();
      if (error) throw error;
      return json(mapCoupon(data as Record<string, unknown>), 201);
    }

    // PUT /coupons/:id — update coupon (admin only)
    const couponEditMatch = path.match(/^\/coupons\/([^/]+)$/);
    if (req.method === "PUT" && couponEditMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const body = await req.json();
      const updates: Record<string, unknown> = {};
      if (body.code        !== undefined) updates.code        = String(body.code).toUpperCase().trim();
      if (body.title       !== undefined) updates.title       = body.title;
      if (body.description !== undefined) updates.description = body.description;
      if (body.type        !== undefined) updates.type        = body.type === "flat" ? "flat" : "percent";
      if (body.value       !== undefined) updates.value       = body.value;
      if (body.minAmount   !== undefined) updates.min_amount  = body.minAmount;
      if (body.active      !== undefined) updates.active      = body.active;
      if (body.newCustomerOnly !== undefined) updates.new_customer_only = body.newCustomerOnly === true;
      if (body.isPublic    !== undefined) updates.is_public   = body.isPublic === true;
      const { data, error } = await sb.from("coupons").update(updates).eq("id", couponEditMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Coupon not found" }, 404);
      return json(mapCoupon(data as Record<string, unknown>));
    }

    // DELETE /coupons/:id — remove coupon (admin only)
    if (req.method === "DELETE" && couponEditMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { error } = await sb.from("coupons").delete().eq("id", couponEditMatch[1]);
      if (error) throw error;
      return json({ success: true });
    }

    // GET /tickets — support tickets raised from the chat widget
    if (req.method === "GET" && path === "/tickets") {
      const { data, error } = await sb.from("support_tickets").select("*").order("created_at", { ascending: false });
      if (error) throw error;
      return json((data ?? []).map((t: Record<string, unknown>) => ({
        _id: t.id, id: t.id, name: t.name, phone: t.phone, email: t.email ?? "",
        message: t.message, status: t.status, createdAt: t.created_at,
        replyMessage: t.reply_message ?? "", replyImageUrl: t.reply_image_url ?? "", repliedAt: t.replied_at,
        hostId: t.host_id ?? null,
      })));
    }

    // PUT /tickets/:id/resolve — mark a ticket resolved/open
    const ticketResolveMatch = path.match(/^\/tickets\/([^/]+)\/resolve$/);
    if (req.method === "PUT" && ticketResolveMatch) {
      const { resolved } = await req.json();
      const { data: ticket, error } = await sb.from("support_tickets")
        .update({ status: resolved ? "resolved" : "open", resolved_at: resolved ? new Date().toISOString() : null })
        .eq("id", ticketResolveMatch[1])
        .select()
        .single();
      if (error) throw error;

      if (resolved && ticket.email) {
        await sendEmail(
          ticket.email,
          "Your support ticket has been resolved — DriveDilSe",
          `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
            <h2 style="color:#161616">DriveDilSe</h2>
            <p>Hi ${escapeHtml(ticket.name)}, your support ticket has been marked as resolved.</p>
            <p style="background:#f6f6f6;border-radius:8px;padding:12px"><strong>Your message:</strong><br/>${escapeHtml(ticket.message)}</p>
            ${ticket.reply_message ? `<p style="background:#fff8e1;border-radius:8px;padding:12px"><strong>Our response:</strong><br/>${escapeHtml(ticket.reply_message)}</p>` : ""}
            <p>If this didn't resolve your issue, just raise a new ticket and we'll take another look.</p>
          </div>`,
        ).catch((e) => console.error("Resolve email failed:", e));
      }

      return json({ success: true });
    }

    // PUT /tickets/:id/reply — admin/fleet reply to a ticket, optionally with an image
    const ticketReplyMatch = path.match(/^\/tickets\/([^/]+)\/reply$/);
    if (req.method === "PUT" && ticketReplyMatch) {
      const ticketId = ticketReplyMatch[1];
      const fd = await req.formData();
      const message = (fd.get("message") as string | null)?.trim() || "";
      const image = fd.get("image") as File | null;
      if (!message) return json({ error: "Reply message is required" }, 400);

      let imageUrl = "";
      if (image) {
        const imgErr = validateImage(image);
        if (imgErr) return json({ error: imgErr }, 400);
        const ext = image.type.includes("png") ? "png" : image.type.includes("webp") ? "webp" : "jpg";
        const storagePath = `${ticketId}/${Date.now()}.${ext}`;
        const buf = new Uint8Array(await image.arrayBuffer());
        const { error: upErr } = await sb.storage.from("tickets").upload(storagePath, buf, { contentType: image.type, upsert: false });
        if (upErr) throw upErr;
        imageUrl = sb.storage.from("tickets").getPublicUrl(storagePath).data.publicUrl;
      }

      const { data: ticket, error } = await sb.from("support_tickets")
        .update({ reply_message: message, reply_image_url: imageUrl || null, replied_at: new Date().toISOString() })
        .eq("id", ticketId)
        .select()
        .single();
      if (error) throw error;

      if (ticket.email) {
        await sendEmail(
          ticket.email,
          "We've replied to your support ticket — DriveDilSe",
          `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
            <h2 style="color:#161616">DriveDilSe</h2>
            <p>Hi ${escapeHtml(ticket.name)}, our team has replied to your ticket:</p>
            <p style="background:#fff8e1;border-radius:8px;padding:12px">${escapeHtml(message)}</p>
            ${imageUrl ? `<p><img src="${imageUrl}" style="max-width:100%;border-radius:8px" /></p>` : ""}
            <p style="color:#666;font-size:13px">Original message: ${escapeHtml(ticket.message)}</p>
          </div>`,
        ).catch((e) => console.error("Reply email failed:", e));
      }

      return json({ success: true, replyImageUrl: imageUrl });
    }

    // GET /blog — list all posts (drafts + published) for the admin panel
    if (req.method === "GET" && path === "/blog") {
      const { data, error } = await sb.from("blog_posts").select("*").order("created_at", { ascending: false });
      if (error) throw error;
      return json(data ?? []);
    }

    // POST /blog — create a new draft post
    if (req.method === "POST" && path === "/blog") {
      const body = await req.json();
      const title = String(body.title ?? "").trim();
      if (!title) return json({ error: "Title is required" }, 400);
      let slug = slugify(title);
      const { data: clash } = await sb.from("blog_posts").select("id").eq("slug", slug).maybeSingle();
      if (clash) slug = slug + "-" + Date.now().toString(36);

      const { data, error } = await sb.from("blog_posts").insert({
        slug, title,
        excerpt: String(body.excerpt ?? ""),
        content: String(body.content ?? ""),
        meta_description: String(body.metaDescription ?? ""),
        author: String(body.author ?? "DriveDilSe Team"),
      }).select().single();
      if (error) throw error;
      return json(data, 201);
    }

    // PUT /blog/:id — update a post's fields (does not touch the live page;
    // call /publish again afterwards to push the update live)
    const blogIdMatch = path.match(/^\/blog\/([^/]+)$/);
    if (req.method === "PUT" && blogIdMatch) {
      const body = await req.json();
      const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (body.title !== undefined) updates.title = String(body.title).trim();
      if (body.excerpt !== undefined) updates.excerpt = String(body.excerpt);
      if (body.content !== undefined) updates.content = String(body.content);
      if (body.metaDescription !== undefined) updates.meta_description = String(body.metaDescription);
      if (body.author !== undefined) updates.author = String(body.author);
      const { data, error } = await sb.from("blog_posts").update(updates).eq("id", blogIdMatch[1]).select().maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Post not found" }, 404);
      return json(data);
    }

    // DELETE /blog/:id — delete the post and, if it was published, its live page
    if (req.method === "DELETE" && blogIdMatch) {
      const { data: post } = await sb.from("blog_posts").select("*").eq("id", blogIdMatch[1]).maybeSingle();
      const p = post as Record<string, unknown> | null;
      if (!p) return json({ error: "Post not found" }, 404);
      await sb.from("blog_posts").delete().eq("id", blogIdMatch[1]);
      if (p.status === "published") {
        try {
          await deleteFile(`blog/${p.slug}.html`, `Delete blog post: ${p.title}`);
          await rebuildBlogIndexAndSitemap();
        } catch (ghErr) {
          console.error("GitHub cleanup failed after delete:", (ghErr as Error).message);
        }
      }
      return json({ success: true });
    }

    // POST /blog/:id/publish — generate the static page and commit it live
    const publishMatch = path.match(/^\/blog\/([^/]+)\/publish$/);
    if (req.method === "POST" && publishMatch) {
      const { data: post } = await sb.from("blog_posts").select("*").eq("id", publishMatch[1]).maybeSingle();
      const p = post as Record<string, unknown> | null;
      if (!p) return json({ error: "Post not found" }, 404);
      if (!String(p.content ?? "").trim()) return json({ error: "Add some content before publishing" }, 400);

      const publishedAt = (p.published_at as string) || new Date().toISOString();
      await sb.from("blog_posts").update({ status: "published", published_at: publishedAt }).eq("id", publishMatch[1]);

      const blogPost: BlogPost = {
        slug: p.slug as string, title: p.title as string, excerpt: p.excerpt as string,
        content: p.content as string, metaDescription: p.meta_description as string,
        author: p.author as string, publishedAt,
      };
      await putFile(`blog/${blogPost.slug}.html`, buildBlogPostHtml(blogPost), `Publish blog post: ${blogPost.title}`);
      await rebuildBlogIndexAndSitemap();
      return json({ success: true, url: `https://www.drivedilse.com/blog/${blogPost.slug}` });
    }

    // POST /blog/:id/unpublish — take the live page down, keep the draft
    const unpublishMatch = path.match(/^\/blog\/([^/]+)\/unpublish$/);
    if (req.method === "POST" && unpublishMatch) {
      const { data: post } = await sb.from("blog_posts").select("slug, title").eq("id", unpublishMatch[1]).maybeSingle();
      const p = post as Record<string, unknown> | null;
      if (!p) return json({ error: "Post not found" }, 404);
      await sb.from("blog_posts").update({ status: "draft" }).eq("id", unpublishMatch[1]);
      await deleteFile(`blog/${p.slug}.html`, `Unpublish blog post: ${p.title}`);
      await rebuildBlogIndexAndSitemap();
      return json({ success: true });
    }

    // ── DUTY TRACKING ───────────────────────────────────────────────────
    // GET  /duty/status   — current punch state + monthly totals
    // POST /duty/punch-in  — fleet starts duty
    // POST /duty/punch-out — fleet ends duty
    // GET  /duty/logs     — admin views all logs (optional ?month=YYYY-MM)

    if (path === "/duty/status" && req.method === "GET") {
      const now = new Date();
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
      // Active session (punched in, not yet out)
      const { data: active } = await sb.from("duty_logs")
        .select("*").is("punched_out_at", null).order("punched_in_at", { ascending: false }).limit(1).maybeSingle();
      // All completed sessions this month
      const { data: logs } = await sb.from("duty_logs")
        .select("punched_in_at,punched_out_at")
        .gte("punched_in_at", monthStart)
        .not("punched_out_at", "is", null);
      const completedSecs = ((logs ?? []) as Record<string, string>[]).reduce((s, r) => {
        return s + (new Date(r.punched_out_at).getTime() - new Date(r.punched_in_at).getTime()) / 1000;
      }, 0);
      return json({
        punchedIn: !!active,
        currentSession: active ? { id: active.id, startedAt: active.punched_in_at } : null,
        completedSecsThisMonth: completedSecs,
        monthStart,
        targetHours: 360,
      });
    }

    if (path === "/duty/punch-in" && req.method === "POST") {
      // Prevent double punch-in
      const { data: active } = await sb.from("duty_logs")
        .select("id").is("punched_out_at", null).limit(1).maybeSingle();
      if (active) return json({ error: "Already on duty. Punch out first." }, 400);
      const { data, error: insErr } = await sb.from("duty_logs")
        .insert({ punched_in_at: new Date().toISOString() }).select("*").single();
      if (insErr) throw insErr;
      return json({ success: true, session: data });
    }

    if (path === "/duty/punch-out" && req.method === "POST") {
      const { data: active } = await sb.from("duty_logs")
        .select("*").is("punched_out_at", null).order("punched_in_at", { ascending: false }).limit(1).maybeSingle();
      if (!active) return json({ error: "Not currently on duty." }, 400);
      const now = new Date().toISOString();
      const secs = (new Date(now).getTime() - new Date((active as Record<string, string>).punched_in_at).getTime()) / 1000;
      const { data, error: upErr } = await sb.from("duty_logs")
        .update({ punched_out_at: now }).eq("id", (active as Record<string, string>).id).select("*").single();
      if (upErr) throw upErr;
      return json({ success: true, session: data, durationSecs: secs });
    }

    if (path === "/duty/logs" && req.method === "GET" && isAdmin) {
      const month = url.searchParams.get("month"); // YYYY-MM
      let q = sb.from("duty_logs").select("*").order("punched_in_at", { ascending: false });
      if (month) {
        const from = new Date(month + "-01").toISOString();
        const to   = new Date(new Date(month + "-01").getFullYear(), new Date(month + "-01").getMonth() + 1, 1).toISOString();
        q = q.gte("punched_in_at", from).lt("punched_in_at", to);
      }
      const { data } = await q;
      return json(data ?? []);
    }

    // ── EMPLOYEES ────────────────────────────────────────────────────────────

    // GET /employees — list all employees (admin only)
    if (req.method === "GET" && path === "/employees") {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { data, error } = await sb.from("employees").select("*").order("created_at", { ascending: false });
      if (error) throw error;
      return json((data ?? []).map((e: Record<string, unknown>) => mapEmployee(e)));
    }

    // POST /employees — add employee (admin only)
    if (req.method === "POST" && path === "/employees") {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const ct = req.headers.get("content-type") ?? "";
      let name = "", role = "", department = "", joinedDate = "", photoB64 = "", photoMime = "image/jpeg";
      if (ct.includes("application/json")) {
        const body = await req.json() as Record<string, string>;
        name = body.name; role = body.role; department = body.department ?? "";
        joinedDate = body.joinedDate ?? new Date().toISOString().slice(0, 10);
        photoB64 = body.photo ?? ""; photoMime = body.photoMime ?? "image/jpeg";
      } else {
        const fd = await req.formData();
        name = String(fd.get("name") ?? ""); role = String(fd.get("role") ?? "");
        department = String(fd.get("department") ?? "");
        joinedDate = String(fd.get("joinedDate") ?? new Date().toISOString().slice(0, 10));
      }
      if (!name || !role) return json({ error: "Name and role are required" }, 400);
      const id = crypto.randomUUID();
      const { count: empCount } = await sb.from("employees").select("*", { count: "exact", head: true });
      const empNum = String((empCount ?? 0) + 1).padStart(3, "0");
      // Format: DDS_{DEPT}_{NUM} e.g. DDS_OPS_001
      const deptCode = (department || role)
        .toUpperCase().replace(/[^A-Z0-9 ]/g, "")
        .split(" ").map((w: string) => w.slice(0, 3)).join("").slice(0, 6) || "GEN";
      const employeeCode = "DDS_" + deptCode + "_" + empNum;
      let photoUrl: string | null = null;
      if (photoB64) {
        const buf = Uint8Array.from(atob(photoB64), (c) => c.charCodeAt(0));
        const storagePath = `employees/${id}/photo.jpg`;
        const { error: upErr } = await sb.storage.from("employees").upload(storagePath, buf, { contentType: photoMime, upsert: true });
        if (!upErr) photoUrl = sb.storage.from("employees").getPublicUrl(storagePath).data.publicUrl;
      }
      const { data, error } = await sb.from("employees")
        .insert({ id, employee_code: employeeCode, name, role, department, photo_url: photoUrl, joined_date: joinedDate, active: true })
        .select("*").maybeSingle();
      if (error) throw error;
      return json(mapEmployee(data as Record<string, unknown>), 201);
    }

    // PATCH /employees/:id — edit employee (admin only)
    const empEditMatch = path.match(/^\/employees\/([^/]+)$/);
    if (req.method === "PATCH" && empEditMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const body = await req.json() as Record<string, unknown>;
      const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (body.name         !== undefined) upd.name          = body.name;
      if (body.role         !== undefined) upd.role          = body.role;
      if (body.department   !== undefined) upd.department    = body.department;
      if (body.joinedDate   !== undefined) upd.joined_date   = body.joinedDate;
      if (body.active       !== undefined) upd.active        = body.active;
      if (body.employeeCode !== undefined) upd.employee_code = String(body.employeeCode).toUpperCase();
      if (body.photo) {
        const buf = Uint8Array.from(atob(body.photo as string), (c) => c.charCodeAt(0));
        const storagePath = `employees/${empEditMatch[1]}/photo.jpg`;
        const { error: upErr } = await sb.storage.from("employees").upload(storagePath, buf, { contentType: "image/jpeg", upsert: true });
        if (!upErr) upd.photo_url = sb.storage.from("employees").getPublicUrl(storagePath).data.publicUrl;
      }
      const { data, error } = await sb.from("employees").update(upd).eq("id", empEditMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Employee not found" }, 404);
      return json(mapEmployee(data as Record<string, unknown>));
    }

    // DELETE /employees/:id — permanently delete employee (admin only)
    if (req.method === "DELETE" && empEditMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { error } = await sb.from("employees").delete().eq("id", empEditMatch[1]);
      if (error) throw error;
      return json({ success: true });
    }

    // ================= Host marketplace (Phase A, internal only) =================
    // Every route below is admin-only (not fleet) — this is deliberately a
    // stricter gate than most of the admin panel, since nothing here should be
    // visible to anyone but the site owner until it's ready to go public.

    // GET /hosts/metrics — Section 9 "what we track every week", computed from
    // what we actually have today. Anything needing real host bookings is
    // reported as null + a label rather than faked as zero.
    if (req.method === "GET" && path === "/hosts/metrics") {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const [{ data: hostRows }, { data: carRows }] = await Promise.all([
        sb.from("hosts").select("status, program"),
        sb.from("host_cars").select("status, unlist_requested_at"),
      ]);
      const hosts = (hostRows ?? []) as Record<string, unknown>[];
      const cars = (carRows ?? []) as Record<string, unknown>[];
      const countBy = (rows: Record<string, unknown>[], key: string) => {
        const out: Record<string, number> = {};
        for (const r of rows) {
          const v = String(r[key] ?? "unknown");
          out[v] = (out[v] ?? 0) + 1;
        }
        return out;
      };
      return json({
        totalHosts: hosts.length,
        totalHostCars: cars.length,
        hostsByStatus: countBy(hosts, "status"),
        hostsByProgram: countBy(hosts, "program"),
        hostCarsByStatus: countBy(cars, "status"),
        activeDirectHosts: hosts.filter((h) => h.program === "direct" && h.status === "active").length,
        pendingUnlistRequests: cars.filter((c) => !!c.unlist_requested_at).length,
        notYetTracked: [
          "hostCaughtCancellationRate", "strandedGuests", "repeatGuestRate",
          "travelAddOnAttachRate", "outstationCabTrips",
        ],
      });
    }

    // POST /hosts/cars/:id/docs — upload a compliance document for a host's car
    const hostCarDocMatch = path.match(/^\/hosts\/cars\/([^/]+)\/docs$/);
    if (req.method === "POST" && hostCarDocMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const hostCarId = hostCarDocMatch[1];
      const fd = await req.formData();
      const file = fd.get("file") as File | null;
      const docType = (fd.get("docType") as string || "").toLowerCase();
      const VALID_DOC_TYPES: Record<string, string> = {
        rc: "rc_doc_url", insurance: "insurance_doc_url",
        puc: "puc_doc_url", fitness: "fitness_doc_url",
      };
      if (!file) return json({ error: "file required" }, 400);
      if (!VALID_DOC_TYPES[docType]) return json({ error: "docType must be rc, insurance, puc, or fitness" }, 400);

      const ALLOWED = new Set(["application/pdf", "image/jpeg", "image/jpg", "image/png", "image/webp"]);
      if (!ALLOWED.has(file.type)) return json({ error: "Only PDF, JPEG, PNG, or WEBP accepted" }, 400);
      if (file.size > 10 * 1024 * 1024) return json({ error: "File must be smaller than 10 MB" }, 400);

      const ext = file.type.includes("pdf") ? "pdf" : file.type.includes("png") ? "png" : "jpg";
      const storagePath = `${hostCarId}/${docType}.${ext}`;
      const buf = new Uint8Array(await file.arrayBuffer());
      const { error: upErr } = await sb.storage.from("host-docs").upload(storagePath, buf, { contentType: file.type, upsert: true });
      if (upErr) throw upErr;
      await sb.from("host_cars").update({ [VALID_DOC_TYPES[docType]]: storagePath, updated_at: new Date().toISOString() }).eq("id", hostCarId);
      return json({ success: true, docType });
    }

    // DELETE /hosts/cars/:id/docs — remove a compliance document
    if (req.method === "DELETE" && hostCarDocMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const { docType } = await req.json() as { docType: string };
      const VALID_DOC_COLS: Record<string, string> = {
        rc: "rc_doc_url", insurance: "insurance_doc_url",
        puc: "puc_doc_url", fitness: "fitness_doc_url",
      };
      if (!VALID_DOC_COLS[docType]) return json({ error: "Invalid docType" }, 400);
      await sb.from("host_cars").update({ [VALID_DOC_COLS[docType]]: null, updated_at: new Date().toISOString() }).eq("id", hostCarDocMatch[1]);
      return json({ success: true });
    }

    // PUT /hosts/cars/:id — update a host's car
    const hostCarEditMatch = path.match(/^\/hosts\/cars\/([^/]+)$/);
    if (req.method === "PUT" && hostCarEditMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const body = await req.json() as Record<string, unknown>;
      const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
      const fields: [string, string][] = [
        ["name", "name"], ["category", "category"], ["fuel", "fuel"], ["seats", "seats"],
        ["transmission", "transmission"], ["pricePerDay", "price_per_day"],
        ["registrationNumber", "registration_number"], ["plateType", "plate_type"],
        ["rcExpiry", "rc_expiry"], ["insuranceExpiry", "insurance_expiry"],
        ["pucExpiry", "puc_expiry"], ["fitnessExpiry", "fitness_expiry"],
        ["gpsFitted", "gps_fitted"], ["status", "status"],
        ["unlistRequestedAt", "unlist_requested_at"],
      ];
      for (const [k, col] of fields) if (body[k] !== undefined) upd[col] = body[k];
      const { data, error } = await sb.from("host_cars").update(upd).eq("id", hostCarEditMatch[1]).select("*").maybeSingle();
      if (error) throw error;
      if (!data) return json({ error: "Host car not found" }, 404);
      return json(await mapHostCar(data as Record<string, unknown>));
    }

    // DELETE /hosts/cars/:id — remove a draft/unverified car outright
    // (e.g. duplicates left over from a host re-submitting the signup
    // wizard). Blocked once it has a real public listing — unlist it
    // first via POST /hosts/cars/:id/unlist, which is the path that
    // actually removes the public cars row.
    if (req.method === "DELETE" && hostCarEditMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const hostCarId = hostCarEditMatch[1];
      const { data: existing } = await sb.from("host_cars").select("listed_car_id").eq("id", hostCarId).maybeSingle();
      if (!existing) return json({ error: "Host car not found" }, 404);
      if ((existing as Record<string, unknown>).listed_car_id)
        return json({ error: "This car is listed on the public site — unlist it first." }, 400);
      const { error } = await sb.from("host_cars").delete().eq("id", hostCarId);
      if (error) throw error;
      return json({ success: true });
    }

    // POST /hosts/cars/:id/list — "Approve & List": copies a verified
    // host_cars row into the real public cars table so it becomes
    // guest-bookable. Day-rate is taken from whatever other active cars in
    // the same category already charge (the existing competitor-scrape
    // pricing mechanism at /pricing/suggestions/:id/apply then keeps it in
    // sync automatically, since that updates every active car in a category
    // together) — never typed in by the host.
    const hostCarListMatch = path.match(/^\/hosts\/cars\/([^/]+)\/list$/);
    if (req.method === "POST" && hostCarListMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const hostCarId = hostCarListMatch[1];
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;

      const { data: hostCar, error: hcErr } = await sb.from("host_cars").select("*").eq("id", hostCarId).maybeSingle();
      if (hcErr) throw hcErr;
      if (!hostCar) return json({ error: "Host car not found" }, 404);
      const hc = hostCar as Record<string, unknown>;
      if (hc.status !== "verified") return json({ error: "Only a verified host car can be listed. Verify its documents first." }, 400);

      const vehicleType = hc.vehicle_type === "bike" ? "bike" : "car";
      const category = (hc.category as string) || (vehicleType === "bike" ? "Scooter" : "Hatchback");
      let pricePerDay = Number(body.pricePerDay) || 0;
      let deposit = Number(body.deposit) || 0;
      if (!pricePerDay) {
        const { data: sibling } = await sb.from("cars").select("price_per_day, deposit")
          .eq("category", category).eq("active", true).limit(1).maybeSingle();
        if (sibling) {
          pricePerDay = Number((sibling as Record<string, unknown>).price_per_day) || 0;
          deposit = deposit || Number((sibling as Record<string, unknown>).deposit) || 0;
        }
      }
      if (!pricePerDay) {
        return json({ error: "No active car exists yet in this category to copy a price from. Pass a one-time pricePerDay to list it." }, 409);
      }

      // Copy reference photos from the private host-docs bucket into the
      // public cars bucket — the two buckets are different (private vs
      // public) so this must physically move the bytes, not just the path.
      const carId = crypto.randomUUID();
      const photoPaths = ((hc.photo_urls as string[] | null) ?? []).slice(0, 5);
      const exteriorPhotos: string[] = [];
      for (let i = 0; i < photoPaths.length; i++) {
        const { data: blob, error: dlErr } = await sb.storage.from("host-docs").download(photoPaths[i]);
        if (dlErr || !blob) continue;
        const ext = photoPaths[i].split(".").pop() || "jpg";
        const newPath = `${carId}/exterior/${Date.now()}_${i}.${ext}`;
        const { error: upErr } = await sb.storage.from("cars").upload(newPath, blob, { upsert: false });
        if (upErr) continue;
        exteriorPhotos.push(sb.storage.from("cars").getPublicUrl(newPath).data.publicUrl);
      }

      const { data: newCar, error: insErr } = await sb.from("cars").insert({
        id: carId, name: hc.name, category, vehicle_type: vehicleType, transmission: hc.transmission || "Manual",
        fuel: hc.fuel || "Petrol", seats: hc.seats || 5, price_per_day: pricePerDay,
        deposit, features: [], active: true, image_url: "", images: [],
        cover_photo: exteriorPhotos[0] || "", exterior_photos: exteriorPhotos,
        host_id: hc.host_id,
      }).select("*").maybeSingle();
      if (insErr) throw insErr;

      await sb.from("host_cars").update({ status: "active", listed_car_id: carId, updated_at: new Date().toISOString() }).eq("id", hostCarId);

      const { data: hostRow } = await sb.from("hosts").select("email, name").eq("id", hc.host_id as string).maybeSingle();
      const hr = hostRow as Record<string, unknown> | null;
      if (hr?.email) {
        sendHostCarApprovedEmail({ to: hr.email as string, hostName: (hr.name as string) ?? "", carName: hc.name as string }).catch(() => {});
      }

      return json({ success: true, car: mapCar(newCar as Record<string, unknown>) }, 201);
    }

    // GET /hosts/:id/bookings — every booking against this host's listed
    // cars, newest first, with payout status so admin can track what's
    // been paid out.
    const hostBookingsMatch = path.match(/^\/hosts\/([^/]+)\/bookings$/);
    if (req.method === "GET" && hostBookingsMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const hostId = hostBookingsMatch[1];
      const { data: host } = await sb.from("hosts").select("commission_pct").eq("id", hostId).maybeSingle();
      const commissionPct = Number((host as Record<string, unknown> | null)?.commission_pct ?? 20);
      const { data: myCars } = await sb.from("cars").select("id").eq("host_id", hostId);
      const carIds = (myCars ?? []).map((c) => (c as Record<string, unknown>).id as string);
      if (!carIds.length) return json([]);
      const { data: bookings, error } = await sb.from("bookings")
        .select("id, booking_id, car_id, car_name, customer, phone, pickup_date, drop_date, days, total, status, host_payout_status, host_payout_at, host_cancellation_penalty, created_at")
        .in("car_id", carIds).order("pickup_date", { ascending: false });
      if (error) throw error;
      return json((bookings ?? []).map((b) => {
        const row = b as Record<string, unknown>;
        const total = Number(row.total ?? 0);
        return {
          id: row.id, bookingId: row.booking_id, carId: row.car_id, carName: row.car_name,
          customer: row.customer, phone: row.phone,
          pickupDate: row.pickup_date, dropDate: row.drop_date, days: row.days,
          total, status: row.status,
          hostEarning: Math.round(total * (100 - commissionPct) / 100),
          payoutStatus: row.host_payout_status ?? "pending", payoutAt: row.host_payout_at,
          cancellationPenalty: Number(row.host_cancellation_penalty ?? 0),
          createdAt: row.created_at,
        };
      }));
    }

    // PUT /hosts/:hostId/bookings/:bookingId/payout — mark a host's share of
    // a booking as paid/pending. Emails the host when marked paid.
    const hostPayoutMatch = path.match(/^\/hosts\/([^/]+)\/bookings\/([^/]+)\/payout$/);
    if (req.method === "PUT" && hostPayoutMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const [, hostId, bookingId] = hostPayoutMatch;
      const { status } = await req.json() as Record<string, unknown>;
      const payoutStatus = status === "paid" ? "paid" : "pending";

      const { data: booking, error } = await sb.from("bookings")
        .update({ host_payout_status: payoutStatus, host_payout_at: payoutStatus === "paid" ? new Date().toISOString() : null })
        .eq("id", bookingId).select("car_id, car_name, total").maybeSingle();
      if (error) throw error;
      if (!booking) return json({ error: "Booking not found" }, 404);
      const b = booking as Record<string, unknown>;

      if (payoutStatus === "paid") {
        const [{ data: host }, { data: car }] = await Promise.all([
          sb.from("hosts").select("email, name, commission_pct").eq("id", hostId).maybeSingle(),
          sb.from("cars").select("host_id").eq("id", b.car_id as string).maybeSingle(),
        ]);
        const h = host as Record<string, unknown> | null;
        if ((car as Record<string, unknown> | null)?.host_id !== hostId) return json({ error: "Booking does not belong to this host" }, 400);
        if (h?.email) {
          const commissionPct = Number(h.commission_pct ?? 20);
          const amount = Math.round(Number(b.total ?? 0) * (100 - commissionPct) / 100);
          sendHostPayoutEmail({ to: h.email as string, hostName: (h.name as string) ?? "", carName: b.car_name as string, amount }).catch(() => {});
        }
      }
      return json({ success: true });
    }

    // POST /hosts/cars/:id/unlist — reverses "Approve & List": permanently
    // deletes the public cars row (same delete used by DELETE /fleet/:id —
    // bookings keep their own car name/price snapshot, so historical
    // records are unaffected) and drops the host_cars row back to
    // "verified" so it can be re-listed later without re-verifying docs.
    const hostCarUnlistMatch = path.match(/^\/hosts\/cars\/([^/]+)\/unlist$/);
    if (req.method === "POST" && hostCarUnlistMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const hostCarId = hostCarUnlistMatch[1];

      const { data: hostCar, error: hcErr } = await sb.from("host_cars").select("*").eq("id", hostCarId).maybeSingle();
      if (hcErr) throw hcErr;
      if (!hostCar) return json({ error: "Host car not found" }, 404);
      const hc = hostCar as Record<string, unknown>;
      if (!hc.listed_car_id) return json({ error: "This car isn't listed." }, 400);

      const { error: delErr } = await sb.from("cars").delete().eq("id", hc.listed_car_id as string);
      if (delErr) throw delErr;

      const { data: updated, error: updErr } = await sb.from("host_cars")
        .update({ status: "verified", listed_car_id: null, unlist_requested_at: null, updated_at: new Date().toISOString() })
        .eq("id", hostCarId).select("*").maybeSingle();
      if (updErr) throw updErr;

      return json({ success: true, hostCar: await mapHostCar(updated as Record<string, unknown>) });
    }

    // GET /hosts/:id/cars, POST /hosts/:id/cars
    const hostCarsMatch = path.match(/^\/hosts\/([^/]+)\/cars$/);
    if (hostCarsMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const hostId = hostCarsMatch[1];
      if (req.method === "GET") {
        const { data, error } = await sb.from("host_cars").select("*").eq("host_id", hostId).order("created_at", { ascending: false });
        if (error) throw error;
        return json(await Promise.all((data ?? []).map((c) => mapHostCar(c as Record<string, unknown>))));
      }
      if (req.method === "POST") {
        const body = await req.json() as Record<string, unknown>;
        if (!body.name) return json({ error: "name is required" }, 400);
        const { data, error } = await sb.from("host_cars").insert({
          host_id: hostId, name: body.name, category: body.category ?? null,
          fuel: body.fuel ?? "Petrol", seats: body.seats ?? 5, transmission: body.transmission ?? "Manual",
          price_per_day: body.pricePerDay ?? null, registration_number: body.registrationNumber ?? null,
          plate_type: body.plateType ?? null,
        }).select("*").maybeSingle();
        if (error) throw error;
        return json(await mapHostCar(data as Record<string, unknown>), 201);
      }
    }

    // GET /hosts, POST /hosts
    if (path === "/hosts") {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      if (req.method === "GET") {
        await pauseExpiredHostCars(sb);
        const { data: hostRows, error } = await sb.from("hosts").select("*").order("created_at", { ascending: false });
        if (error) throw error;
        const { data: carRows } = await sb.from("host_cars").select("host_id");
        const carCounts: Record<string, number> = {};
        for (const c of (carRows ?? []) as Record<string, unknown>[]) {
          const hid = c.host_id as string;
          carCounts[hid] = (carCounts[hid] ?? 0) + 1;
        }
        const referralCounts: Record<string, number> = {};
        for (const h of (hostRows ?? []) as Record<string, unknown>[]) {
          const refBy = h.referred_by_host_id as string | null;
          if (refBy) referralCounts[refBy] = (referralCounts[refBy] ?? 0) + 1;
        }
        return json((hostRows ?? []).map((h) => mapHost(
          h as Record<string, unknown>,
          carCounts[(h as Record<string, unknown>).id as string] ?? 0,
          referralCounts[(h as Record<string, unknown>).id as string] ?? 0,
        )));
      }
      if (req.method === "POST") {
        const body = await req.json() as Record<string, unknown>;
        if (!body.name) return json({ error: "name is required" }, 400);
        const program = body.program === "assured" ? "assured" : "direct";
        const { data, error } = await sb.from("hosts").insert({
          name: body.name, phone: body.phone ?? null, email: body.email ?? null, city: body.city ?? null,
          program, commission_pct: body.commissionPct ?? (program === "assured" ? 40 : 20),
          source: body.source ?? null, notes: body.notes ?? null,
        }).select("*").maybeSingle();
        if (error) throw error;
        return json(mapHost(data as Record<string, unknown>, 0), 201);
      }
    }

    // PUT /hosts/:id, DELETE /hosts/:id
    const hostEditMatch = path.match(/^\/hosts\/([^/]+)$/);
    if (hostEditMatch) {
      if (!isAdmin) return json({ error: "Admin access required" }, 403);
      const hostId = hostEditMatch[1];
      if (req.method === "PUT") {
        const body = await req.json() as Record<string, unknown>;
        const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
        const fields: [string, string][] = [
          ["name", "name"], ["phone", "phone"], ["email", "email"], ["city", "city"],
          ["program", "program"], ["commissionPct", "commission_pct"], ["status", "status"],
          ["source", "source"], ["pan", "pan"], ["gstin", "gstin"],
          ["reliabilityScore", "reliability_score"], ["notes", "notes"],
          ["idProofType", "id_proof_type"], ["idProofNumber", "id_proof_number"], ["idProofStatus", "id_proof_status"],
        ];
        for (const [k, col] of fields) if (body[k] !== undefined) upd[col] = body[k];
        const { data, error } = await sb.from("hosts").update(upd).eq("id", hostId).select("*").maybeSingle();
        if (error) throw error;
        if (!data) return json({ error: "Host not found" }, 404);
        const { count } = await sb.from("host_cars").select("*", { count: "exact", head: true }).eq("host_id", hostId);
        return json(mapHost(data as Record<string, unknown>, count ?? 0));
      }
      if (req.method === "DELETE") {
        // Safety rail: only a still-unqualified lead can be deleted outright.
        const { data: existing } = await sb.from("hosts").select("status").eq("id", hostId).maybeSingle();
        if (!existing) return json({ error: "Host not found" }, 404);
        if ((existing as Record<string, unknown>).status !== "lead")
          return json({ error: "Only a host still at 'lead' status can be deleted. Set status to delisted instead." }, 400);
        const { error } = await sb.from("hosts").delete().eq("id", hostId);
        if (error) throw error;
        return json({ success: true });
      }
    }

    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error("[500]", (e as Error).message);
    return json({ error: "Internal server error" }, 500);
  }
});

function mapEmployee(e: Record<string, unknown>) {
  return {
    id: e.id, employeeCode: e.employee_code, name: e.name, role: e.role,
    department: e.department ?? "", photoUrl: e.photo_url ?? null,
    joinedDate: e.joined_date ?? null, active: e.active ?? true,
    createdAt: e.created_at, updatedAt: e.updated_at,
  };
}
