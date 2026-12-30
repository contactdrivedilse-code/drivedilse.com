// Owner addresses that receive a copy of every booking confirmation.
const OWNER_EMAILS = ["pavanmarkad180@gmail.com", "contact.drivedilse@gmail.com"];

// Fleet manager email (set via FLEET_EMAIL env var, fallback to owner)
function getFleetEmail(): string {
  return Deno.env.get("FLEET_EMAIL") || "pavanmarkad180@gmail.com";
}

// Thin wrapper around the Resend API, shared by every function that sends transactional email.
export async function sendEmail(to: string | string[], subject: string, html: string): Promise<void> {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  const recipients = Array.isArray(to) ? to : [to];
  if (!apiKey) { console.log(`[EMAIL] ${recipients.join(", ")} → ${subject}`); return; }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "DriveDilSe <info@drivedilse.com>", to: recipients, subject, html }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Failed to send email (${res.status}): ${body}`);
  }
}

export const SUPPORT_INBOX = "info@drivedilse.com";

// Fired the instant a booking actually becomes "confirmed" — either right
// at checkout (KYC already verified) or later when admin approves KYC for
// a pending_kyc booking. Always called best-effort/non-blocking by callers.
export async function sendBookingConfirmationEmail(opts: {
  to: string; customerName: string; bookingId: string; carName: string;
  pickupDate: string; dropDate: string; pickupLocation: string; total: number;
  customerPhone?: string;
}): Promise<void> {
  const fmt = (iso: string) => new Date(iso).toLocaleString("en-IN", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata",
  });

  // ── Customer email ────────────────────────────────────────────────────────
  const customerHtml = `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
    <h2 style="color:#161616">DriveDilSe</h2>
    <p>Hi ${escapeHtml(opts.customerName || "there")}, your booking is confirmed! 🎉</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
      <tr><td style="color:#888;padding:4px 0">Booking ID</td><td style="text-align:right;font-weight:700">${escapeHtml(opts.bookingId)}</td></tr>
      <tr><td style="color:#888;padding:4px 0">Car</td><td style="text-align:right;font-weight:700">${escapeHtml(opts.carName)}</td></tr>
      <tr><td style="color:#888;padding:4px 0">Pickup</td><td style="text-align:right">${fmt(opts.pickupDate)}</td></tr>
      <tr><td style="color:#888;padding:4px 0">Drop</td><td style="text-align:right">${fmt(opts.dropDate)}</td></tr>
      <tr><td style="color:#888;padding:4px 0">Location</td><td style="text-align:right">${escapeHtml(opts.pickupLocation)}</td></tr>
      <tr><td style="color:#888;padding:4px 0;border-top:1px solid #eee">Total Paid</td><td style="text-align:right;font-weight:800;border-top:1px solid #eee">₹${Number(opts.total).toLocaleString("en-IN")}</td></tr>
    </table>
    <p style="color:#666;font-size:13px">Check-in opens 30 minutes before pickup from the My Trips page on drivedilse.com. See you soon!</p>
  </div>`;
  await sendEmail(opts.to, `Booking Confirmed — ${opts.bookingId} | DriveDilSe`, customerHtml);

  // ── Owner notification (both owner addresses in one email) ────────────────
  const ownerHtml = `<div style="font-family:sans-serif;max-width:520px;margin:0 auto">
    <h2 style="color:#161616;margin-bottom:4px">New Booking Confirmed 🚗</h2>
    <p style="color:#555;font-size:13px;margin-top:0">DriveDilSe — ${new Date().toLocaleString("en-IN",{dateStyle:"medium",timeStyle:"short",timeZone:"Asia/Kolkata"})}</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
      <tr style="background:#f5f5f5"><td style="padding:8px 10px;font-weight:700;color:#333">Booking ID</td><td style="padding:8px 10px;font-weight:800;color:#d4a000">${escapeHtml(opts.bookingId)}</td></tr>
      <tr><td style="padding:8px 10px;color:#555">Customer</td><td style="padding:8px 10px;font-weight:600">${escapeHtml(opts.customerName || "—")}</td></tr>
      ${opts.customerPhone ? `<tr style="background:#f5f5f5"><td style="padding:8px 10px;color:#555">Phone</td><td style="padding:8px 10px;font-weight:600">${escapeHtml(opts.customerPhone)}</td></tr>` : ""}
      <tr${opts.customerPhone ? "" : ' style="background:#f5f5f5"'}><td style="padding:8px 10px;color:#555">Car</td><td style="padding:8px 10px;font-weight:600">${escapeHtml(opts.carName)}</td></tr>
      <tr style="background:#f5f5f5"><td style="padding:8px 10px;color:#555">Pickup</td><td style="padding:8px 10px">${fmt(opts.pickupDate)}</td></tr>
      <tr><td style="padding:8px 10px;color:#555">Drop</td><td style="padding:8px 10px">${fmt(opts.dropDate)}</td></tr>
      <tr style="background:#f5f5f5"><td style="padding:8px 10px;color:#555">Location</td><td style="padding:8px 10px">${escapeHtml(opts.pickupLocation)}</td></tr>
      <tr style="border-top:2px solid #f5c518"><td style="padding:10px;font-weight:700">Total Paid</td><td style="padding:10px;font-weight:900;font-size:16px;color:#161616">₹${Number(opts.total).toLocaleString("en-IN")}</td></tr>
    </table>
    <p style="color:#888;font-size:12px">This is an automated alert from drivedilse.com</p>
  </div>`;
  await sendEmail(OWNER_EMAILS, `[New Booking] ${opts.bookingId} — ${escapeHtml(opts.customerName || "Guest")} | DriveDilSe`, ownerHtml);
}

// Sent when admin creates a booking manually — goes to customer (if email known)
// + fleet manager + both owner addresses.
export async function sendManualBookingAlert(opts: {
  customerEmail?: string; customerName: string; bookingId: string; carName: string;
  pickupDate: string; dropDate: string; pickupLocation: string; total: number;
  customerPhone?: string; depositPaid: boolean; depositAmount: number;
  paymentMode: string; notes?: string;
}): Promise<void> {
  const fmt = (iso: string) => new Date(iso).toLocaleString("en-IN", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata",
  });
  const now = new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" });

  // ── Customer email (if email available) ────────────────────────────────────
  if (opts.customerEmail) {
    const customerHtml = `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
      <h2 style="color:#161616">DriveDilSe</h2>
      <p>Hi ${escapeHtml(opts.customerName || "there")}, your booking has been confirmed by our team! 🎉</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
        <tr><td style="color:#888;padding:4px 0">Booking ID</td><td style="text-align:right;font-weight:700">${escapeHtml(opts.bookingId)}</td></tr>
        <tr><td style="color:#888;padding:4px 0">Car</td><td style="text-align:right;font-weight:700">${escapeHtml(opts.carName)}</td></tr>
        <tr><td style="color:#888;padding:4px 0">Pickup</td><td style="text-align:right">${fmt(opts.pickupDate)}</td></tr>
        <tr><td style="color:#888;padding:4px 0">Drop</td><td style="text-align:right">${fmt(opts.dropDate)}</td></tr>
        <tr><td style="color:#888;padding:4px 0">Location</td><td style="text-align:right">${escapeHtml(opts.pickupLocation)}</td></tr>
        <tr><td style="color:#888;padding:4px 0">Payment</td><td style="text-align:right">${escapeHtml(opts.paymentMode)}</td></tr>
        <tr><td style="color:#888;padding:4px 0;border-top:1px solid #eee">Total Paid</td><td style="text-align:right;font-weight:800;border-top:1px solid #eee">₹${Number(opts.total).toLocaleString("en-IN")}</td></tr>
        ${opts.depositPaid ? `<tr><td style="color:#888;padding:4px 0">Security Deposit</td><td style="text-align:right">₹${Number(opts.depositAmount).toLocaleString("en-IN")} (included above)</td></tr>` : `<tr><td style="color:#888;padding:4px 0">Security Deposit</td><td style="text-align:right;color:#c0392b">₹${Number(opts.depositAmount).toLocaleString("en-IN")} — to be collected separately</td></tr>`}
      </table>
      <p style="color:#666;font-size:13px">Check-in opens 30 minutes before pickup from the My Trips page on drivedilse.com. See you soon!</p>
    </div>`;
    await sendEmail(opts.customerEmail, `Booking Confirmed — ${opts.bookingId} | DriveDilSe`, customerHtml).catch(() => {});
  }

  // ── Fleet manager + owner notification ────────────────────────────────────
  const tag = opts.notes ? `<tr style="background:#fffbeb"><td style="padding:8px 10px;color:#555">Internal Notes</td><td style="padding:8px 10px;font-style:italic">${escapeHtml(opts.notes)}</td></tr>` : "";
  const alertHtml = `<div style="font-family:sans-serif;max-width:520px;margin:0 auto">
    <h2 style="color:#161616;margin-bottom:4px">⚡ Manual Booking Added</h2>
    <p style="color:#555;font-size:13px;margin-top:0">Added by admin at ${now}</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
      <tr style="background:#f5f5f5"><td style="padding:8px 10px;font-weight:700;color:#333">Booking ID</td><td style="padding:8px 10px;font-weight:800;color:#d4a000">${escapeHtml(opts.bookingId)}</td></tr>
      <tr><td style="padding:8px 10px;color:#555">Customer</td><td style="padding:8px 10px;font-weight:600">${escapeHtml(opts.customerName || "—")}</td></tr>
      ${opts.customerPhone ? `<tr style="background:#f5f5f5"><td style="padding:8px 10px;color:#555">Phone</td><td style="padding:8px 10px;font-weight:600">${escapeHtml(opts.customerPhone)}</td></tr>` : ""}
      ${opts.customerEmail ? `<tr><td style="padding:8px 10px;color:#555">Email</td><td style="padding:8px 10px">${escapeHtml(opts.customerEmail)}</td></tr>` : ""}
      <tr style="background:#f5f5f5"><td style="padding:8px 10px;color:#555">Car</td><td style="padding:8px 10px;font-weight:600">${escapeHtml(opts.carName)}</td></tr>
      <tr><td style="padding:8px 10px;color:#555">Pickup</td><td style="padding:8px 10px">${fmt(opts.pickupDate)}</td></tr>
      <tr style="background:#f5f5f5"><td style="padding:8px 10px;color:#555">Drop</td><td style="padding:8px 10px">${fmt(opts.dropDate)}</td></tr>
      <tr><td style="padding:8px 10px;color:#555">Location</td><td style="padding:8px 10px">${escapeHtml(opts.pickupLocation)}</td></tr>
      <tr style="background:#f5f5f5"><td style="padding:8px 10px;color:#555">Payment Mode</td><td style="padding:8px 10px">${escapeHtml(opts.paymentMode)}</td></tr>
      <tr><td style="padding:8px 10px;color:#555">Deposit</td><td style="padding:8px 10px">${opts.depositPaid ? "✅ Paid (₹"+Number(opts.depositAmount).toLocaleString("en-IN")+")" : "⏳ To collect separately (₹"+Number(opts.depositAmount).toLocaleString("en-IN")+")"}</td></tr>
      ${tag}
      <tr style="border-top:2px solid #f5c518"><td style="padding:10px;font-weight:700">Total Collected</td><td style="padding:10px;font-weight:900;font-size:16px;color:#161616">₹${Number(opts.total).toLocaleString("en-IN")}</td></tr>
    </table>
    <p style="color:#888;font-size:12px">Manual booking created via DriveDilSe Admin Panel — drivedilse.com</p>
  </div>`;

  const recipients = [...new Set([getFleetEmail(), ...OWNER_EMAILS])];
  await sendEmail(recipients, `[Manual Booking] ${opts.bookingId} — ${escapeHtml(opts.customerName || "Customer")} | DriveDilSe`, alertHtml).catch(() => {});
}

// ── Host marketplace emails ──────────────────────────────────────────────
// Sent when admin's "Approve & List" action turns a verified host car into
// a real, guest-bookable listing.
export async function sendHostCarApprovedEmail(opts: {
  to: string; hostName: string; carName: string;
}): Promise<void> {
  const html = `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
    <h2 style="color:#161616">DriveDilSe</h2>
    <p>Hi ${escapeHtml(opts.hostName || "there")}, great news — your car <strong>${escapeHtml(opts.carName)}</strong> has been approved and is now live on drivedilse.com! 🎉</p>
    <p>Guests can now discover and book it. You'll get an email the moment it's booked, and you can track every booking and your earnings any time from your Host Dashboard.</p>
  </div>`;
  await sendEmail(opts.to, `Your car is live on DriveDilSe — ${opts.carName}`, html).catch(() => {});
}

// Sent to the host whenever one of their listed cars gets booked.
export async function sendHostNewBookingEmail(opts: {
  to: string; hostName: string; carName: string;
  pickupDate: string; dropDate: string; estimatedEarning: number;
}): Promise<void> {
  const fmt = (iso: string) => new Date(iso).toLocaleString("en-IN", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata",
  });
  const html = `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
    <h2 style="color:#161616">DriveDilSe</h2>
    <p>Hi ${escapeHtml(opts.hostName || "there")}, your car <strong>${escapeHtml(opts.carName)}</strong> just got booked! 🚗</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
      <tr><td style="color:#888;padding:4px 0">Pickup</td><td style="text-align:right">${fmt(opts.pickupDate)}</td></tr>
      <tr><td style="color:#888;padding:4px 0">Drop</td><td style="text-align:right">${fmt(opts.dropDate)}</td></tr>
      <tr><td style="color:#888;padding:4px 0;border-top:1px solid #eee">Your estimated earning</td><td style="text-align:right;font-weight:800;color:#1a7a3c;border-top:1px solid #eee">₹${Number(opts.estimatedEarning).toLocaleString("en-IN")}</td></tr>
    </table>
    <p style="color:#666;font-size:13px">See full details any time from your Host Dashboard on drivedilse.com.</p>
  </div>`;
  await sendEmail(opts.to, `New booking for ${opts.carName} — DriveDilSe`, html).catch(() => {});
}

// Sent when admin marks a booking's host payout as paid.
export async function sendHostPayoutEmail(opts: {
  to: string; hostName: string; carName: string; amount: number;
}): Promise<void> {
  const html = `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
    <h2 style="color:#161616">DriveDilSe</h2>
    <p>Hi ${escapeHtml(opts.hostName || "there")}, your payout for the booking on <strong>${escapeHtml(opts.carName)}</strong> has been sent.</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
      <tr><td style="color:#888;padding:4px 0;border-top:1px solid #eee">Amount paid out</td><td style="text-align:right;font-weight:800;color:#1a7a3c;border-top:1px solid #eee">₹${Number(opts.amount).toLocaleString("en-IN")}</td></tr>
    </table>
    <p style="color:#666;font-size:13px">It should reflect in your account shortly. You can track every payout from your Host Dashboard on drivedilse.com.</p>
  </div>`;
  await sendEmail(opts.to, `Payout sent — ${opts.carName} | DriveDilSe`, html).catch(() => {});
}

// Sent (at most once a day, triggered on host login) as a nudge when a
// host car still has required documents missing days after signup.
export async function sendHostDocReminderEmail(opts: {
  to: string; hostName: string; carName: string; missingDocs: string[];
}): Promise<void> {
  const html = `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
    <h2 style="color:#161616">DriveDilSe</h2>
    <p>Hi ${escapeHtml(opts.hostName || "there")}, your car <strong>${escapeHtml(opts.carName)}</strong> is still missing: <strong>${escapeHtml(opts.missingDocs.join(", "))}</strong>.</p>
    <p>We can't list it for bookings until these are uploaded. It only takes a minute from your Host Dashboard on drivedilse.com.</p>
  </div>`;
  await sendEmail(opts.to, `Action needed: finish listing ${opts.carName} — DriveDilSe`, html).catch(() => {});
}

// Sent when a listed host car gets auto-paused because its RC/insurance/
// PUC expiry date has passed — a real liability risk, so this one fires the
// moment it's detected rather than waiting on any schedule.
export async function sendHostCarPausedEmail(opts: {
  to: string; hostName: string; carName: string; expiredDocs: string[];
}): Promise<void> {
  const html = `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
    <h2 style="color:#161616">DriveDilSe</h2>
    <p>Hi ${escapeHtml(opts.hostName || "there")}, your car <strong>${escapeHtml(opts.carName)}</strong> has been taken off the site because its <strong>${escapeHtml(opts.expiredDocs.join(", "))}</strong> has expired.</p>
    <p>Upload a valid, current document from your Host Dashboard on drivedilse.com and we'll relist it right away.</p>
  </div>`;
  await sendEmail(opts.to, `Action needed: ${opts.carName} removed from DriveDilSe — expired document`, html).catch(() => {});
}

// Sent when admin cancels a confirmed booking because the host backed out.
// The guest always gets a full refund (handled separately) — this is the
// host-facing notice of the penalty withheld from their payouts instead.
export async function sendHostCancellationPenaltyEmail(opts: {
  to: string; hostName: string; carName: string; penaltyAmount: number; hoursNotice: number;
}): Promise<void> {
  const html = `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
    <h2 style="color:#161616">DriveDilSe</h2>
    <p>Hi ${escapeHtml(opts.hostName || "there")}, a confirmed booking on <strong>${escapeHtml(opts.carName)}</strong> was cancelled because the car wasn't available, with about ${Math.round(opts.hoursNotice)} hours' notice before pickup.</p>
    <p>Per our Host &amp; Guest Marketplace terms, a cancellation penalty of <strong style="color:#c0392b">₹${Number(opts.penaltyAmount).toLocaleString("en-IN")}</strong> has been applied and will be deducted from your upcoming payouts. The guest has been given a full refund.</p>
    <p style="color:#666;font-size:13px">Repeated cancellations affect your reliability score and may lead to your listing being reviewed. Please keep your car's availability accurate to avoid this going forward.</p>
  </div>`;
  await sendEmail(opts.to, `Cancellation penalty applied — ${opts.carName} | DriveDilSe`, html).catch(() => {});
}

// Sent to the owner addresses the instant a new host lead comes in, so
// admin knows to review and verify documents without having to poll the panel.
export async function sendHostLeadAlertEmail(opts: {
  name: string; phone: string; email?: string; carName: string; category: string; program: string;
}): Promise<void> {
  const html = `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">
    <h2 style="color:#161616;margin-bottom:4px">New Host Lead 🏠</h2>
    <p style="color:#555;font-size:13px;margin-top:0">DriveDilSe — ${new Date().toLocaleString("en-IN",{dateStyle:"medium",timeStyle:"short",timeZone:"Asia/Kolkata"})}</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
      <tr style="background:#f5f5f5"><td style="padding:8px 10px;color:#555">Name</td><td style="padding:8px 10px;font-weight:600">${escapeHtml(opts.name)}</td></tr>
      <tr><td style="padding:8px 10px;color:#555">Phone</td><td style="padding:8px 10px;font-weight:600">${escapeHtml(opts.phone)}</td></tr>
      ${opts.email ? `<tr style="background:#f5f5f5"><td style="padding:8px 10px;color:#555">Email</td><td style="padding:8px 10px;font-weight:600">${escapeHtml(opts.email)}</td></tr>` : ""}
      <tr${opts.email ? "" : ' style="background:#f5f5f5"'}><td style="padding:8px 10px;color:#555">Car</td><td style="padding:8px 10px;font-weight:600">${escapeHtml(opts.carName)}</td></tr>
      <tr><td style="padding:8px 10px;color:#555">Category</td><td style="padding:8px 10px">${escapeHtml(opts.category)}</td></tr>
      <tr style="background:#f5f5f5"><td style="padding:8px 10px;color:#555">Program</td><td style="padding:8px 10px">${escapeHtml(opts.program)}</td></tr>
    </table>
    <p style="color:#888;font-size:12px">Review and verify documents in the admin panel's Hosts tab.</p>
  </div>`;
  await sendEmail(OWNER_EMAILS, `[New Host Lead] ${opts.name} — ${opts.carName} | DriveDilSe`, html).catch(() => {});
}

// Escape user-supplied text before interpolating into email HTML —
// ticket name/message/reply text all originate from public, unauthenticated input.
export function escapeHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
