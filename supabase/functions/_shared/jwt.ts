import { create, verify as djwtVerify, getNumericDate } from "https://deno.land/x/djwt@v3.0.2/mod.ts";

async function makeKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signJwt(
  payload: Record<string, unknown>,
  secret: string,
  expirySeconds: number,
): Promise<string> {
  const key = await makeKey(secret);
  return create(
    { alg: "HS256", typ: "JWT" },
    { ...payload, exp: getNumericDate(expirySeconds) },
    key,
  );
}

export async function verifyJwt(
  token: string,
  secret: string,
): Promise<Record<string, unknown>> {
  const key = await makeKey(secret);
  return djwtVerify(token, key) as Promise<Record<string, unknown>>;
}

export function getBearer(req: Request): string | null {
  const auth = req.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : null;
}

// Returns user JWT from x-user-token header or Authorization Bearer.
// Never from URL query params — tokens in URLs end up in server logs and browser history.
export function getUserToken(req: Request): string | null {
  return req.headers.get("x-user-token") || getBearer(req);
}

// Host JWT, kept in its own header so a browser can hold a guest session and
// a host session at the same time without either overwriting the other.
export function getHostToken(req: Request): string | null {
  return req.headers.get("x-host-token");
}
