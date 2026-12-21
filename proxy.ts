import { NextResponse, type NextRequest } from "next/server";

// Next applies the request nonce to its inline bootstrap scripts at render time.
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const dev = process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";
  const bucket = process.env.VOICE_S3_URL;
  const origin =
    bucket?.startsWith("https://") && URL.canParse(bucket)
      ? new URL(bucket).origin
      : "";
  const policy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'${dev}`,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "connect-src 'self' " + origin,
    "media-src 'self' blob:",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'none'",
  ].join("; ");
  const headers = new Headers(request.headers);
  headers.set("Content-Security-Policy", policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

export const config = { matcher: ["/", "/messenger", "/aether"] };
