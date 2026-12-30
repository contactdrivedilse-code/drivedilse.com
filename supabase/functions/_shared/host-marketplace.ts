import { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { sendHostCarPausedEmail } from "./email.ts";

// Finds every listed host car whose RC/insurance/PUC has expired, pulls it
// off the public site, and emails the host. Cheap enough to run on every
// admin Hosts-tab load and every host dashboard load — there's no cron job
// in this project, so piggybacking on those two natural touchpoints is how
// an expired document actually gets caught in practice.
export async function pauseExpiredHostCars(sb: SupabaseClient): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const { data: rows } = await sb.from("host_cars")
    .select("id, host_id, name, listed_car_id, rc_expiry, insurance_expiry, puc_expiry")
    .eq("status", "active").not("listed_car_id", "is", null)
    .or(`rc_expiry.lt.${today},insurance_expiry.lt.${today},puc_expiry.lt.${today}`);

  for (const row of (rows ?? []) as Record<string, unknown>[]) {
    const expired: string[] = [];
    if (row.rc_expiry && (row.rc_expiry as string) < today) expired.push("RC");
    if (row.insurance_expiry && (row.insurance_expiry as string) < today) expired.push("Insurance");
    if (row.puc_expiry && (row.puc_expiry as string) < today) expired.push("PUC");
    if (!expired.length) continue;

    await sb.from("cars").update({ active: false }).eq("id", row.listed_car_id as string);
    await sb.from("host_cars").update({ status: "paused", updated_at: new Date().toISOString() }).eq("id", row.id as string);

    const { data: host } = await sb.from("hosts").select("email, name").eq("id", row.host_id as string).maybeSingle();
    const h = host as Record<string, unknown> | null;
    if (h?.email) {
      sendHostCarPausedEmail({ to: h.email as string, hostName: (h.name as string) ?? "", carName: row.name as string, expiredDocs: expired })
        .catch((e) => console.error("Host car-paused email failed", (e as Error).message));
    }
  }
}
