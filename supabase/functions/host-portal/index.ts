import { createClient } from "npm:@supabase/supabase-js@2";
import { json, preflight } from "../_shared/cors.ts";
import { verifyJwt, getHostToken } from "../_shared/jwt.ts";
import { pauseExpiredHostCars } from "../_shared/host-marketplace.ts";
import { checkRateLimit } from "../_shared/ratelimit.ts";

// Host dashboard backend. Every route requires the host's own JWT
// (x-host-token header, issued by host-auth) and every query is scoped
// server-side to that hostId — never a client-supplied id. Mirrors the
// trust model the rest of this project already uses: no RLS policies on
// hosts/host_cars/cars/bookings (default-deny), so authorization lives
// entirely here, same as auth/index.ts and admin/index.ts.

const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const ALLOWED_DOC_TYPES = new Set(["application/pdf", "image/jpeg", "image/jpg", "image/png", "image/webp"]);
const ALLOWED_IMG_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
const MAX_DOC_BYTES = 10 * 1024 * 1024;
const MAX_IMG_BYTES = 5 * 1024 * 1024;

function extFor(mime: string): string {
  if (mime.includes("pdf")) return "pdf";
  if (mime.includes("png")) return "png";
  if (mime.includes("webp")) return "webp";
  return "jpg";
}

async function getHost(req: Request): Promise<string | null> {
  const token = getHostToken(req);
  if (!token) return null;
  try {
    const payload = await verifyJwt(token, Deno.env.get("JWT_SECRET")!);
    return (payload.hostId as string) ?? null;
  } catch { return null; }
}

function mapHost(h: Record<string, unknown>) {
  return {
    id: h.id, name: h.name, phone: h.phone, email: h.email, city: h.city,
    program: h.program, commissionPct: h.commission_pct, status: h.status,
    bankAccountHolder: h.bank_account_holder ?? "",
    bankAccountNumber: h.bank_account_number ?? "",
    bankIfsc: h.bank_ifsc ?? "",
    upiId: h.upi_id ?? "",
    pan: h.pan ?? "",
    gstin: h.gstin ?? "",
    referralCode: h.referral_code ?? null,
    createdAt: h.created_at,
  };
}

function generateReferralCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

// Hosts who signed up before the referral program shipped have no code —
// generate one lazily on their next dashboard load instead of a backfill.
async function ensureReferralCode(host: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (host.referral_code) return host;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateReferralCode();
    const { data, error } = await sb.from("hosts").update({ referral_code: code }).eq("id", host.id as string).select("*").maybeSingle();
    if (!error && data) return data as Record<string, unknown>;
    if ((error as { code?: string } | null)?.code !== "23505") break;
  }
  return host;
}

async function signPath(path: string | null | undefined): Promise<string | null> {
  if (!path) return null;
  const { data } = await sb.storage.from("host-docs").createSignedUrl(path, 15 * 60);
  return data?.signedUrl ?? null;
}
async function signPaths(paths: string[]): Promise<string[]> {
  return (await Promise.all(paths.map(signPath))).filter((u): u is string => !!u);
}

async function mapHostCar(c: Record<string, unknown>) {
  const [rcDocUrl, rcBackDocUrl, insuranceDocUrl, pucDocUrl] = await Promise.all(
    ["rc_doc_url", "rc_back_doc_url", "insurance_doc_url", "puc_doc_url"].map(async (col) => {
      const path = c[col] as string | null;
      if (!path) return null;
      const { data } = await sb.storage.from("host-docs").createSignedUrl(path, 15 * 60);
      return data?.signedUrl ?? null;
    }),
  );

  // Photos are split into named categories (cover / exterior / interior /
  // license plate), mirroring how guest-facing marketplaces like Zoomcar
  // structure a host's car-photo set. `photoUrls` below stays as a flattened
  // union purely so older "does this car have any photos at all" checks
  // (profile-completeness nudge, missing-docs count) keep working unchanged.
  const [coverPhotoUrl, exteriorPhotoUrls, interiorPhotoUrls, licensePlatePhotoUrl] = await Promise.all([
    signPath(c.cover_photo_url as string | null),
    signPaths((c.exterior_photo_urls as string[] | null) ?? []),
    signPaths((c.interior_photo_urls as string[] | null) ?? []),
    signPath(c.license_plate_photo_url as string | null),
  ]);
  const photoUrls = [coverPhotoUrl, ...exteriorPhotoUrls, ...interiorPhotoUrls, licensePlatePhotoUrl]
    .filter((u): u is string => !!u);

  const listedCarId = (c.listed_car_id as string | null) ?? null;
  let pauses: { id: unknown; from: unknown; to: unknown; note: unknown }[] = [];
  let rating: number | null = null;
  let reviewCount = 0;
  let cancellationRate90d: number | null = null;
  if (listedCarId) {
    const { data: pauseRows } = await sb.from("car_pauses").select("*").eq("car_id", listedCarId)
      .gt("to_date", new Date().toISOString()).order("from_date", { ascending: true });
    pauses = (pauseRows ?? []).map((p) => {
      const pp = p as Record<string, unknown>;
      return { id: pp.id, from: pp.from_date, to: pp.to_date, note: pp.note };
    });

    const { data: reviewRows } = await sb.from("car_reviews").select("rating").eq("car_id", listedCarId);
    const ratings = (reviewRows ?? []).map((r) => (r as Record<string, unknown>).rating as number);
    reviewCount = ratings.length;
    rating = reviewCount ? Math.round((ratings.reduce((s, r) => s + r, 0) / reviewCount) * 10) / 10 : null;

    const since90 = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const { data: bkRows } = await sb.from("bookings").select("status").eq("car_id", listedCarId).gte("created_at", since90);
    const rows90 = bkRows ?? [];
    const cancelled90 = rows90.filter((b) => {
      const s = (b as Record<string, unknown>).status;
      return s === "cancelled" || s === "no_show";
    }).length;
    cancellationRate90d = rows90.length ? Math.round((cancelled90 / rows90.length) * 1000) / 10 : 0;
  }

  return {
    id: c.id, name: c.name, category: c.category ?? null, vehicleType: c.vehicle_type ?? "car", fuel: c.fuel,
    seats: c.seats, transmission: c.transmission, status: c.status,
    registrationNumber: c.registration_number ?? null,
    rcDocUrl, rcBackDocUrl, insuranceDocUrl, pucDocUrl, photoUrls, listedCarId, pauses,
    coverPhotoUrl, exteriorPhotoUrls, interiorPhotoUrls, licensePlatePhotoUrl,
    unlistRequestedAt: c.unlist_requested_at ?? null,
    pickupAddress: c.pickup_address ?? null,
    rating, reviewCount, cancellationRate90d,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return preflight(req);

  const url  = new URL(req.url);
  const path = url.pathname.replace("/host-portal", "") || "/";

  try {
    const hostId = await getHost(req);
    if (!hostId) return json({ error: "Unauthorized" }, 401);

    // GET /me — host profile + all their host_cars
    if (req.method === "GET" && path === "/me") {
      await pauseExpiredHostCars(sb);
      const [{ data: host, error: hostErr }, { data: cars, error: carsErr }] = await Promise.all([
        sb.from("hosts").select("*").eq("id", hostId).maybeSingle(),
        sb.from("host_cars").select("*").eq("host_id", hostId).order("created_at", { ascending: false }),
      ]);
      if (hostErr) throw hostErr;
      if (carsErr) throw carsErr;
      if (!host) return json({ error: "Host not found" }, 404);
      const hostWithCode = await ensureReferralCode(host as Record<string, unknown>);
      return json({
        host: mapHost(hostWithCode),
        cars: await Promise.all((cars ?? []).map((c) => mapHostCar(c as Record<string, unknown>))),
      });
    }

    // PUT /bank — update payout details (either a bank account or a UPI ID —
    // the host picks one via a payout-method dropdown on the frontend) plus
    // PAN/GSTIN (both optional — most hosts are individuals without a
    // GSTIN, and some sign up before they have their PAN handy).
    if (req.method === "PUT" && path === "/bank") {
      const body = await req.json() as Record<string, unknown>;
      const accountHolder = body.accountHolder ? String(body.accountHolder).trim() : "";
      const accountNumber = body.accountNumber ? String(body.accountNumber).trim() : "";
      const ifsc = body.ifsc ? String(body.ifsc).trim().toUpperCase() : "";
      const upiId = body.upiId ? String(body.upiId).trim() : "";
      const pan = body.pan ? String(body.pan).trim().toUpperCase() : null;
      const gstin = body.gstin ? String(body.gstin).trim().toUpperCase() : null;

      const wantsBank = !!(accountHolder || accountNumber || ifsc);
      if (!wantsBank && !upiId) return json({ error: "Enter your bank account details or a UPI ID" }, 400);
      if (wantsBank) {
        if (!accountHolder) return json({ error: "Account holder name is required" }, 400);
        if (!/^\d{9,18}$/.test(accountNumber)) return json({ error: "Enter a valid account number (9-18 digits)" }, 400);
        if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return json({ error: "Enter a valid IFSC code" }, 400);
      }
      if (pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) return json({ error: "Enter a valid 10-character PAN" }, 400);
      if (gstin && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) return json({ error: "Enter a valid 15-character GSTIN" }, 400);

      const { error } = await sb.from("hosts").update({
        bank_account_holder: accountHolder || null, bank_account_number: accountNumber || null,
        bank_ifsc: ifsc || null, upi_id: upiId || null, pan, gstin, updated_at: new Date().toISOString(),
      }).eq("id", hostId);
      if (error) throw error;
      return json({ success: true });
    }

    // POST /cars — a host already on the platform lists another car under
    // their existing identity (no new hosts row, unlike the public signup
    // lead form). Starts at status "draft", same as a fresh signup.
    if (req.method === "POST" && path === "/cars") {
      const body = await req.json() as Record<string, unknown>;
      const name = String(body.name ?? "").trim();
      if (!name) return json({ error: "Car name is required" }, 400);
      const seats = Number(body.seats);

      const { data: car, error } = await sb.from("host_cars").insert({
        host_id: hostId,
        name,
        vehicle_type: body.vehicleType === "bike" ? "bike" : "car",
        category: body.category ? String(body.category) : null,
        fuel: body.fuel ? String(body.fuel) : "Petrol",
        seats: Number.isFinite(seats) && seats > 0 ? seats : 5,
        transmission: body.transmission ? String(body.transmission) : "Manual",
        status: "draft",
      }).select("*").maybeSingle();
      if (error) throw error;
      return json(await mapHostCar(car as Record<string, unknown>), 201);
    }

    // PUT /cars/:id — edit a car's own details. Pickup address is always
    // editable (host-only info, never shown to guests). Name/category/
    // fuel/seats/transmission are only editable before the car has a real
    // public listing — once it's live those changes need to go through
    // admin, since guests may already be looking at the listed version.
    const carEditMatch = path.match(/^\/cars\/([^/]+)$/);
    if (req.method === "PUT" && carEditMatch) {
      const hostCarId = carEditMatch[1];
      const { data: hc } = await sb.from("host_cars").select("listed_car_id").eq("id", hostCarId).eq("host_id", hostId).maybeSingle();
      if (!hc) return json({ error: "Listing not found" }, 404);
      const listedCarId = (hc as Record<string, unknown>).listed_car_id as string | null;

      const body = await req.json() as Record<string, unknown>;
      const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (body.pickupAddress !== undefined) upd.pickup_address = body.pickupAddress ? String(body.pickupAddress).trim() : null;

      const wantsIdentityChange = ["name", "category", "fuel", "seats", "transmission"].some((k) => body[k] !== undefined);
      if (wantsIdentityChange) {
        if (listedCarId) return json({ error: "This car is already listed — contact support to change these details." }, 400);
        if (body.name !== undefined) {
          const name = String(body.name).trim();
          if (!name) return json({ error: "Car name is required" }, 400);
          upd.name = name;
        }
        if (body.category !== undefined) upd.category = body.category ? String(body.category) : null;
        if (body.fuel !== undefined) upd.fuel = String(body.fuel);
        if (body.transmission !== undefined) upd.transmission = String(body.transmission);
        if (body.seats !== undefined) {
          const seats = Number(body.seats);
          upd.seats = Number.isFinite(seats) && seats > 0 ? seats : 5;
        }
      }

      const { data, error } = await sb.from("host_cars").update(upd).eq("id", hostCarId).select("*").maybeSingle();
      if (error) throw error;
      return json(await mapHostCar(data as Record<string, unknown>));
    }

    // POST /cars/:id/pause, DELETE /cars/:id/pause/:pauseId — only once a
    // host_cars row has a live listed_car_id (set by admin's "Approve &
    // List") is there an actual public `cars` row to pause.
    const pauseMatch = path.match(/^\/cars\/([^/]+)\/pause$/);
    if (req.method === "POST" && pauseMatch) {
      const hostCarId = pauseMatch[1];
      const { data: hc } = await sb.from("host_cars").select("listed_car_id").eq("id", hostCarId).eq("host_id", hostId).maybeSingle();
      if (!hc) return json({ error: "Listing not found" }, 404);
      const listedCarId = (hc as Record<string, unknown>).listed_car_id as string | null;
      if (!listedCarId) return json({ error: "This car isn't listed yet — nothing to pause." }, 400);

      const body = await req.json() as Record<string, unknown>;
      const from = new Date(String(body.from ?? ""));
      const to = new Date(String(body.to ?? ""));
      if (isNaN(from.getTime()) || isNaN(to.getTime()) || to <= from)
        return json({ error: "Enter a valid date range." }, 400);

      const { error } = await sb.from("car_pauses").insert({
        id: crypto.randomUUID(), car_id: listedCarId,
        from_date: from.toISOString(), to_date: to.toISOString(), note: body.note ? String(body.note) : "",
      });
      if (error) throw error;
      return json({ success: true }, 201);
    }

    const unpauseMatch = path.match(/^\/cars\/([^/]+)\/pause\/([^/]+)$/);
    if (req.method === "DELETE" && unpauseMatch) {
      const [, hostCarId, pauseId] = unpauseMatch;
      const { data: hc } = await sb.from("host_cars").select("listed_car_id").eq("id", hostCarId).eq("host_id", hostId).maybeSingle();
      if (!hc) return json({ error: "Listing not found" }, 404);
      const listedCarId = (hc as Record<string, unknown>).listed_car_id as string | null;
      if (!listedCarId) return json({ error: "This car isn't listed." }, 400);

      const { error } = await sb.from("car_pauses").delete().eq("id", pauseId).eq("car_id", listedCarId);
      if (error) throw error;
      return json({ success: true });
    }

    // POST /cars/:id/unlist-request — host asks to have their own listed car
    // taken down. Doesn't delete anything itself (that stays an admin-only
    // action in the admin panel) — just flags the row so admin sees it and
    // can confirm or dismiss the request.
    const unlistReqMatch = path.match(/^\/cars\/([^/]+)\/unlist-request$/);
    if (req.method === "POST" && unlistReqMatch) {
      const hostCarId = unlistReqMatch[1];
      const { data: hc } = await sb.from("host_cars").select("status, listed_car_id, unlist_requested_at")
        .eq("id", hostCarId).eq("host_id", hostId).maybeSingle();
      if (!hc) return json({ error: "Listing not found" }, 404);
      const h = hc as Record<string, unknown>;
      if (h.status !== "active" || !h.listed_car_id) return json({ error: "This car isn't listed." }, 400);
      if (h.unlist_requested_at) return json({ error: "You've already requested this — our team will review it shortly." }, 400);

      const { data: updated, error } = await sb.from("host_cars")
        .update({ unlist_requested_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", hostCarId).select("*").maybeSingle();
      if (error) throw error;
      return json(await mapHostCar(updated as Record<string, unknown>));
    }

    // POST /cars/:id/rc, /rcBack, /insurance, /puc, /photos — document uploads,
    // either deferred at signup or added/replaced later from the host's Profile tab.
    const docMatch = path.match(/^\/cars\/([^/]+)\/(rc|rcBack|insurance|puc)$/);
    if (req.method === "POST" && docMatch) {
      const [, hostCarId, docType] = docMatch;
      const { data: car } = await sb.from("host_cars").select("id").eq("id", hostCarId).eq("host_id", hostId).maybeSingle();
      if (!car) return json({ error: "Listing not found" }, 404);

      const fd = await req.formData();
      const file = fd.get("file") as File | null;
      if (!file) return json({ error: "file is required" }, 400);
      if (!ALLOWED_DOC_TYPES.has(file.type)) return json({ error: "Only PDF, JPEG, PNG, or WEBP accepted" }, 400);
      if (file.size > MAX_DOC_BYTES) return json({ error: "File must be smaller than 10 MB" }, 400);

      const storagePath = `${hostCarId}/${docType}.${extFor(file.type)}`;
      const buf = new Uint8Array(await file.arrayBuffer());
      const { error: upErr } = await sb.storage.from("host-docs").upload(storagePath, buf, { contentType: file.type, upsert: true });
      if (upErr) throw upErr;

      const colMap: Record<string, string> = {
        rc: "rc_doc_url", rcBack: "rc_back_doc_url", insurance: "insurance_doc_url", puc: "puc_doc_url",
      };
      await sb.from("host_cars").update({ [colMap[docType]]: storagePath, updated_at: new Date().toISOString() }).eq("id", hostCarId);
      return json({ success: true });
    }

    // POST /cars/:id/photos/:category — category is one of cover, exterior,
    // interior, plate (exterior-with-license-plate). cover/plate hold a
    // single photo each (re-uploading replaces it); exterior/interior are
    // arrays, capped at 6 photos, new uploads appended.
    const PHOTO_CATEGORY_COL: Record<string, string> = {
      cover: "cover_photo_url", exterior: "exterior_photo_urls",
      interior: "interior_photo_urls", plate: "license_plate_photo_url",
    };
    const photosMatch = path.match(/^\/cars\/([^/]+)\/photos\/(cover|exterior|interior|plate)$/);
    if (req.method === "POST" && photosMatch) {
      const [, hostCarId, category] = photosMatch;
      const col = PHOTO_CATEGORY_COL[category];
      const single = category === "cover" || category === "plate";
      const { data: car } = await sb.from("host_cars").select(col).eq("id", hostCarId).eq("host_id", hostId).maybeSingle();
      if (!car) return json({ error: "Listing not found" }, 404);

      const fd = await req.formData();
      const newPaths: string[] = [];
      const maxFiles = single ? 1 : 6;
      for (let i = 0; i < maxFiles; i++) {
        const file = fd.get("photo" + i) as File | null;
        if (!file) break;
        if (!ALLOWED_IMG_TYPES.has(file.type)) return json({ error: `photo${i}: only JPEG, PNG, or WEBP accepted` }, 400);
        if (file.size > MAX_IMG_BYTES) return json({ error: `photo${i}: must be smaller than 5 MB` }, 400);
        const storagePath = `${hostCarId}/${category}_${i}_${Date.now()}.${extFor(file.type)}`;
        const buf = new Uint8Array(await file.arrayBuffer());
        const { error: upErr } = await sb.storage.from("host-docs").upload(storagePath, buf, { contentType: file.type, upsert: true });
        if (upErr) throw upErr;
        newPaths.push(storagePath);
      }
      if (!newPaths.length) return json({ error: "At least one photo is required" }, 400);

      if (single) {
        await sb.from("host_cars").update({ [col]: newPaths[0], updated_at: new Date().toISOString() }).eq("id", hostCarId);
      } else {
        const current = ((car as Record<string, unknown>)[col] as string[]) ?? [];
        const combined = [...current, ...newPaths].slice(0, 6);
        await sb.from("host_cars").update({ [col]: combined, updated_at: new Date().toISOString() }).eq("id", hostCarId);
      }
      return json({ success: true, uploaded: newPaths.length });
    }

    // GET /bookings — every booking against a cars row this host owns, with
    // the host's share computed server-side (never trust a client figure).
    if (req.method === "GET" && path === "/bookings") {
      const { data: host, error: hostErr } = await sb.from("hosts").select("commission_pct").eq("id", hostId).maybeSingle();
      if (hostErr) throw hostErr;
      const commissionPct = Number((host as Record<string, unknown> | null)?.commission_pct ?? 20);

      const { data: myCars, error: carsErr } = await sb.from("cars").select("id").eq("host_id", hostId);
      if (carsErr) throw carsErr;
      const carIds = (myCars ?? []).map((c) => (c as Record<string, unknown>).id as string);
      if (!carIds.length) return json([]);

      const { data: bookings, error: bkErr } = await sb.from("bookings")
        .select("id, booking_id, car_id, car_name, customer, pickup_date, drop_date, days, total, status, host_payout_status, created_at")
        .in("car_id", carIds).order("pickup_date", { ascending: false });
      if (bkErr) throw bkErr;

      // Guest's real phone number is intentionally never sent here — hosts
      // and guests are kept off each other's direct contact to stop repeat
      // bookings moving off-platform. Anything that needs a call goes
      // through DriveDilSe's own number instead (see contactNumber below).
      return json((bookings ?? []).map((b) => {
        const row = b as Record<string, unknown>;
        const total = Number(row.total ?? 0);
        return {
          id: row.id, bookingId: row.booking_id, carId: row.car_id, carName: row.car_name,
          customer: row.customer, contactNumber: "+917709209765",
          pickupDate: row.pickup_date, dropDate: row.drop_date, days: row.days,
          status: row.status,
          hostEarning: Math.round(total * (100 - commissionPct) / 100),
          payoutStatus: row.host_payout_status ?? "pending",
          createdAt: row.created_at,
        };
      }));
    }

    // GET /reviews — every guest review left on the host's own cars, plus
    // each car's average rating, so they can see how they're doing without
    // being able to see any other host's data.
    if (req.method === "GET" && path === "/reviews") {
      const { data: myCars, error: carsErr } = await sb.from("cars").select("id, name").eq("host_id", hostId);
      if (carsErr) throw carsErr;
      const carIds = (myCars ?? []).map((c) => (c as Record<string, unknown>).id as string);
      if (!carIds.length) return json({ cars: [], reviews: [] });
      const carNameById: Record<string, string> = {};
      for (const c of (myCars ?? []) as Record<string, unknown>[]) carNameById[c.id as string] = c.name as string;

      const { data: reviews, error: revErr } = await sb.from("car_reviews")
        .select("id, car_id, customer_name, rating, review_text, created_at")
        .in("car_id", carIds).order("created_at", { ascending: false });
      if (revErr) throw revErr;

      const byCarCount: Record<string, { sum: number; count: number }> = {};
      for (const r of (reviews ?? []) as Record<string, unknown>[]) {
        const cid = r.car_id as string;
        byCarCount[cid] = byCarCount[cid] ?? { sum: 0, count: 0 };
        byCarCount[cid].sum += Number(r.rating ?? 0);
        byCarCount[cid].count += 1;
      }

      return json({
        cars: carIds.map((id) => ({
          carId: id, carName: carNameById[id],
          avgRating: byCarCount[id] ? Math.round((byCarCount[id].sum / byCarCount[id].count) * 10) / 10 : null,
          reviewCount: byCarCount[id]?.count ?? 0,
        })),
        reviews: (reviews ?? []).map((r) => {
          const row = r as Record<string, unknown>;
          return {
            id: row.id, carId: row.car_id, carName: carNameById[row.car_id as string],
            customerName: row.customer_name, rating: row.rating, reviewText: row.review_text,
            createdAt: row.created_at,
          };
        }),
      });
    }

    // GET /support — this host's own support tickets, newest first.
    if (req.method === "GET" && path === "/support") {
      const { data: tickets, error } = await sb.from("support_tickets")
        .select("id, message, status, reply_message, replied_at, created_at")
        .eq("host_id", hostId).order("created_at", { ascending: false });
      if (error) throw error;
      return json((tickets ?? []).map((t) => {
        const row = t as Record<string, unknown>;
        return {
          id: row.id, message: row.message, status: row.status,
          replyMessage: row.reply_message ?? null, repliedAt: row.replied_at ?? null,
          createdAt: row.created_at,
        };
      }));
    }

    // POST /support — raise a new ticket, tagged with this host's id so the
    // admin panel can tell it apart from a guest ticket.
    if (req.method === "POST" && path === "/support") {
      const rl = await checkRateLimit(sb, req, "host-support", 5, 3600);
      if (!rl.allowed) return json({ error: "Too many tickets submitted. Please try again later." }, 429);

      const body = await req.json() as Record<string, unknown>;
      const message = body.message ? String(body.message).trim() : "";
      if (!message) return json({ error: "Please describe your issue" }, 400);

      const { data: host } = await sb.from("hosts").select("name, phone, email").eq("id", hostId).maybeSingle();
      const h = host as Record<string, unknown> | null;
      const { error } = await sb.from("support_tickets").insert({
        host_id: hostId, name: (h?.name as string) ?? "Host", phone: (h?.phone as string) ?? "",
        email: (h?.email as string) ?? null, message,
      });
      if (error) throw error;
      return json({ success: true }, 201);
    }

    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error("[500]", (e as Error).message);
    return json({ error: "Internal server error" }, 500);
  }
});
