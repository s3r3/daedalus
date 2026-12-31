/**
 * Penjaga akses untuk server lokal Dae Captain.
 *
 * Masalah yang ditutup: server hanya di-bind ke loopback, tetapi BROWSER di mesin yang sama bisa
 * menembak 127.0.0.1 atas nama situs mana pun. Dengan CORS `*` dan body JSON yang diparse tanpa
 * cek content-type, sebuah halaman web bisa mengirim `POST /tasks {auto_approve:true}` sebagai
 * "simple request" (tanpa preflight) dan membuat agen menjalankan perintah. WebSocket tak terkena
 * CORS sama sekali, sehingga situs lain juga bisa menyadap semua event. Browser SELALU mengirim
 * header `Origin` pada request lintas-origin dan header `Host` aslinya (anti DNS-rebinding), jadi
 * keduanya dicek di sini. Klien non-browser (curl, CLI, Tauri via tauri://localhost) tetap lolos.
 *
 * Lapis kedua (2026-12-31, keputusan Farid membalik penghapusan token 2026-11-13): auth token
 * daemon. Token acak 256-bit dibuat tiap server start (rotasi), disimpan di `daemon.json`
 * (mode 0600), dan wajib dibawa sebagai `Authorization: Bearer <token>` di semua endpoint API
 * (WebSocket: query `?token=` karena browser tidak bisa memasang header WS; resource GET yang
 * dimuat browser sebagai img/iframe/download memakai cookie HttpOnly yang diterbitkan endpoint
 * bootstrap, atau `?token=`). Klien resmi tidak pernah meminta pengguna mengetik token: CLI dan
 * Tauri/island membaca `daemon.json`, Web UI mengambil token dari `GET /auth/bootstrap` yang
 * hanya menjawab request loopback ber-Origin terizinkan — situs lintas-origin tidak bisa
 * membacanya (Origin ditolak + tidak ada header CORS untuk origin asing). Proses lokal
 * sesama pengguna memang bisa membaca `daemon.json` (0600); token ini menutup serangan dari
 * browser/situs lain dan proses pengguna lain, bukan dari proses milik pengguna sendiri.
 */

import { createHash, timingSafeEqual } from "node:crypto";

const ORIGIN_PATTERNS: RegExp[] = [
  /^tauri:\/\/localhost$/,
  /^https?:\/\/tauri\.localhost$/,
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/,
];

function extraOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.DAEDALUS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** True bila server di-bind hanya ke loopback (guard Host hanya bermakna di kasus ini). */
export function isLoopbackBind(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** Anti DNS-rebinding: header Host harus nama loopback. */
export function hostAllowed(host: string | undefined): boolean {
  return !!host && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host.trim());
}

/** Tanpa header Origin (curl, CLI, navigasi same-origin) = diizinkan. */
export function originAllowed(origin: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (origin === undefined || origin === "") return origin === undefined;
  return extraOrigins(env).includes(origin) || ORIGIN_PATTERNS.some((p) => p.test(origin));
}

/** Gabungan keputusan untuk satu request/upgrade. */
export function requestAllowed(input: { origin: string | undefined; host: string | undefined; bindHost: string }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!originAllowed(input.origin, env)) return false;
  if (isLoopbackBind(input.bindHost) && !hostAllowed(input.host)) return false;
  return true;
}

/** Nama cookie HttpOnly pembawa token untuk resource GET yang dimuat browser (img/iframe/download). */
export const DAEMON_TOKEN_COOKIE = "daedalus_daemon_token";

/**
 * Perbandingan token konstan-waktu. Kedua sisi di-hash SHA-256 dulu supaya
 * `timingSafeEqual` selalu membandingkan buffer sama panjang dan panjang
 * token tidak bocor lewat timing.
 */
export function tokenMatches(provided: string | undefined | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Ambil token dari header `Authorization: Bearer <token>`; undefined bila tidak ada/format salah. */
export function bearerToken(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const value = authorization.trim();
  if (value.length <= 7 || value.slice(0, 6).toLowerCase() !== "bearer") return undefined;
  let i = 6;
  if (!/\s/.test(value[i]!)) return undefined;
  while (i < value.length && /\s/.test(value[i]!)) i += 1;
  return value.slice(i).trim() || undefined;
}

/** Ambil token daemon dari header Cookie; undefined bila tidak ada. */
export function cookieToken(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === DAEMON_TOKEN_COOKIE) {
      const value = part.slice(eq + 1).trim();
      return value || undefined;
    }
  }
  return undefined;
}

/** True bila alamat remote adalah loopback (syarat endpoint bootstrap token). */
export function isLoopbackRemote(remoteAddress: string | undefined): boolean {
  return remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress === "::ffff:127.0.0.1";
}

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Sec-Fetch-Site: browser modern menandai request dari situs lain sebagai
 * `cross-site`. Untuk metode state-changing itu selalu ditolak, apa pun
 * Origin-nya. Header absen (curl/CLI/browser lama) diizinkan — token tetap wajib.
 */
export function secFetchSiteAllowed(method: string, secFetchSite: string | undefined): boolean {
  if (!STATE_CHANGING_METHODS.has(method.toUpperCase())) return true;
  return secFetchSite === undefined || secFetchSite.trim().toLowerCase() !== "cross-site";
}

/**
 * Header CORS untuk satu request: origin hanya direfleksikan bila terizinkan
 * (pola yang sama dengan guard Origin). Origin asing/absen tidak menerima
 * `access-control-allow-origin` sama sekali — tidak ada lagi `*`.
 */
export function corsHeadersFor(origin: string | undefined, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const headers: Record<string, string> = {
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    vary: "Origin",
  };
  if (origin && originAllowed(origin, env)) {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-credentials"] = "true";
  }
  return headers;
}
