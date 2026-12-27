import { createClient } from "npm:@supabase/supabase-js@2";
import { json, preflight } from "../_shared/cors.ts";
import { signJwt } from "../_shared/jwt.ts";
import { checkRateLimit } from "../_shared/ratelimit.ts";
import { sendEmail, escapeHtml } from "../_shared/email.ts";

// Host login — same email-OTP + custom-JWT pattern as guest auth
// (supabase/functions/auth/index.ts), scoped to the `hosts` table instead of
// `profiles`. This only ever logs an EXISTING host in; it never creates one —
// a host identity is created by host-signup's /lead route.

const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

function generateOtp(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(100000 + (buf[0] % 900000));
}

async function sendHostOtpEmail(email: string, otp: string) {
  await sendEmail(email, `${otp} is your DriveDilSe Host login code`, `
    <div style="font-family:sans-serif;max-width:480px;margin:0 auto">
      <h2 style="color:#161616">DriveDilSe Host Dashboard</h2>
      <p>Your login code is:</p>
      <p style="font-size:28px;font-weight:800;letter-spacing:4px">${escapeHtml(otp)}</p>
      <p style="color:#666;font-size:13px">This code expires in 10 minutes. If you didn't request this, you can ignore this email.</p>
    </div>`);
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return preflight(req);

  const url  = new URL(req.url);
  const path = url.pathname.replace("/host-auth", "") || "/";

  try {
    // POST /send-otp — body: {email}. 404s if no host account exists for it.
    if (req.method === "POST" && path === "/send-otp") {
      const rl = await checkRateLimit(sb, req, "host-otp", 5, 600);
      if (!rl.allowed) return json({ error: "Too many requests. Please try again later." }, 429);

      const { email } = await req.json();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return json({ error: "Invalid email address" }, 400);
      const emailLc = String(email).trim().toLowerCase();

      const { data: existing, error: lookupErr } = await sb
        .from("hosts").select("id, otp_expiry").ilike("email", emailLc).maybeSingle();
      if (lookupErr) throw lookupErr;
      if (!existing) return json({ error: "No host account found for this email" }, 404);

      const ex = existing as Record<string, unknown>;
      if (ex.otp_expiry) {
        const sentAt = new Date(ex.otp_expiry as string).getTime() - 10 * 60 * 1000;
        if (Date.now() - sentAt < 60 * 1000)
          return json({ error: "Please wait a moment before requesting another code" }, 429);
      }

      const otp       = generateOtp();
      const otpExpiry = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const { error: updErr } = await sb.from("hosts").update({
        otp, otp_expiry: otpExpiry, otp_attempts: 0, otp_attempts_locked_until: null,
      }).eq("id", ex.id as string);
      if (updErr) throw updErr;

      await sendHostOtpEmail(emailLc, otp);
      return json({ success: true, message: "OTP sent" });
    }

    // POST /verify-otp — body: {email, otp}. Locked after 5 fails for 15 min.
    if (req.method === "POST" && path === "/verify-otp") {
      const { email, otp } = await req.json();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return json({ error: "Invalid email address" }, 400);
      const emailLc = String(email).trim().toLowerCase();

      const { data: host, error: hostErr } = await sb.from("hosts").select("*").ilike("email", emailLc).maybeSingle();
      if (hostErr) throw hostErr;
      const h = host as Record<string, unknown> | null;
      if (!h) return json({ error: "No host account found for this email" }, 404);

      if (h.otp_attempts_locked_until && new Date(h.otp_attempts_locked_until as string) > new Date())
        return json({ error: "Too many failed attempts. Please try again in 15 minutes." }, 429);

      const otpValid = h.otp === otp && !!h.otp_expiry && new Date(h.otp_expiry as string) >= new Date();

      if (!otpValid) {
        const attempts = ((h.otp_attempts as number) || 0) + 1;
        const lockedUntil = attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
        await sb.from("hosts").update({
          otp_attempts: attempts, otp_attempts_locked_until: lockedUntil,
        }).eq("id", h.id as string);
        return json({ error: "Invalid or expired OTP" }, 400);
      }

      await sb.from("hosts").update({
        otp: "", otp_expiry: null, otp_attempts: 0, otp_attempts_locked_until: null,
      }).eq("id", h.id as string);

      const JWT_SECRET = Deno.env.get("JWT_SECRET")!;
      const token = await signJwt({ hostId: h.id, role: "host" }, JWT_SECRET, 30 * 24 * 60 * 60);
      return json({ token, host: mapHost({ ...h, otp: "", otp_expiry: null }) });
    }

    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error("[500]", (e as Error).message);
    return json({ error: "Internal server error" }, 500);
  }
});
