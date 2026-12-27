import { createClient } from "npm:@supabase/supabase-js@2";
import { json, preflight } from "../_shared/cors.ts";
import { verifyJwt, getHostToken } from "../_shared/jwt.ts";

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
    createdAt: h.created_at,
  };
}

async function mapHostCar(c: Record<string, unknown>) {
  const [rcDocUrl, insuranceDocUrl] = await Promise.all(
    ["rc_doc_url", "insurance_doc_url"].map(async (col) => {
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
    id: c.id, name: c.name, category: c.category ?? null, fuel: c.fuel,
    seats: c.seats, transmission: c.transmission, status: c.status,
    rcDocUrl, insuranceDocUrl, photoUrls,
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
      const [{ data: host, error: hostErr }, { data: cars, error: carsErr }] = await Promise.all([
        sb.from("hosts").select("*").eq("id", hostId).maybeSingle(),
        sb.from("host_cars").select("*").eq("host_id", hostId).order("created_at", { ascending: false }),
      ]);
      if (hostErr) throw hostErr;
      if (carsErr) throw carsErr;
      if (!host) return json({ error: "Host not found" }, 404);
      return json({
        host: mapHost(host as Record<string, unknown>),
        cars: await Promise.all((cars ?? []).map((c) => mapHostCar(c as Record<string, unknown>))),
      });
    }

    // PUT /bank — update payout bank details
    if (req.method === "PUT" && path === "/bank") {
      const body = await req.json() as Record<string, unknown>;
      const accountHolder = String(body.accountHolder ?? "").trim();
      const accountNumber = String(body.accountNumber ?? "").trim();
      const ifsc = String(body.ifsc ?? "").trim().toUpperCase();
      const upiId = body.upiId ? String(body.upiId).trim() : null;

      if (!accountHolder) return json({ error: "Account holder name is required" }, 400);
      if (!/^\d{9,18}$/.test(accountNumber)) return json({ error: "Enter a valid account number (9-18 digits)" }, 400);
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return json({ error: "Enter a valid IFSC code" }, 400);

      const { error } = await sb.from("hosts").update({
        bank_account_holder: accountHolder, bank_account_number: accountNumber,
        bank_ifsc: ifsc, upi_id: upiId, updated_at: new Date().toISOString(),
      }).eq("id", hostId);
      if (error) throw error;
      return json({ success: true });
    }

    // POST /cars/:id/rc, /insurance, /photos — finish uploads deferred at signup
    const docMatch = path.match(/^\/cars\/([^/]+)\/(rc|insurance)$/);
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

      const col = docType === "rc" ? "rc_doc_url" : "insurance_doc_url";
      await sb.from("host_cars").update({ [col]: storagePath, updated_at: new Date().toISOString() }).eq("id", hostCarId);
      return json({ success: true });
    }

    const photosMatch = path.match(/^\/cars\/([^/]+)\/photos$/);
    if (req.method === "POST" && photosMatch) {
      const hostCarId = photosMatch[1];
      const { data: car } = await sb.from("host_cars").select("photo_urls").eq("id", hostCarId).eq("host_id", hostId).maybeSingle();
      if (!car) return json({ error: "Listing not found" }, 404);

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

      const current = ((car as Record<string, unknown>).photo_urls as string[]) ?? [];
      await sb.from("host_cars").update({
        photo_urls: [...current, ...newPaths], updated_at: new Date().toISOString(),
      }).eq("id", hostCarId);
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
        .select("id, booking_id, car_id, car_name, customer, phone, pickup_date, drop_date, days, total, status, created_at")
        .in("car_id", carIds).order("pickup_date", { ascending: false });
      if (bkErr) throw bkErr;

      return json((bookings ?? []).map((b) => {
        const row = b as Record<string, unknown>;
        const total = Number(row.total ?? 0);
        return {
          id: row.id, bookingId: row.booking_id, carName: row.car_name,
          customer: row.customer, phone: row.phone,
          pickupDate: row.pickup_date, dropDate: row.drop_date, days: row.days,
          total, status: row.status,
          hostEarning: Math.round(total * (100 - commissionPct) / 100),
          createdAt: row.created_at,
        };
      }));
    }

    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error("[500]", (e as Error).message);
    return json({ error: "Internal server error" }, 500);
  }
});
