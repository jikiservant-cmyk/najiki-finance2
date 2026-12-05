import type { NextConfig } from "next";

const isNetlify = !!process.env.NETLIFY
const isVercel = !!process.env.VERCEL

// Origins allowed to frame the dashboard. The localhost entries exist so the
// dev server and the AI-Studio-style preview harnesses can embed it; shipping
// them to production would let any page served from the operator's own machine
// frame a logged-in session. Dev-only, decided at config-parse time.
const frameAncestors = [
  "'self'",
  'https://*.google.com',
  'https://*.run.app',
  'https://aistudio.google.com',
  ...(process.env.NODE_ENV === 'production'
    ? []
    : ['http://localhost:*', 'https://localhost:*']),
].join(' ')
const nextConfig: NextConfig = {
  distDir: process.env.NODE_ENV === 'development' ? '.next-dev' : '.next',
  // Standalone is for Docker/self-hosted (node .next/standalone/server.js).
  // On Netlify/Vercel the platform provides its own Next.js adapter and
  // standalone breaks API routes (they return HTML 500 instead of JSON).
  // Only enable it for explicit self-hosted builds.
  ...(process.env.OUTPUT_STANDALONE === 'true' ? { output: 'standalone' as const } : {}),
  /* config options here */
  typescript: {
    ignoreBuildErrors: false,
  },
  // Don't advertise the framework/version in responses.
  poweredByHeader: false,
  // Enabled. Disabling StrictMode opts out of React's double-invoke checks,
  // which exist to surface exactly the kind of stale-closure and
  // double-effect bugs this dashboard's polling hooks are prone to. It affects
  // development only — production builds are unchanged.
  reactStrictMode: true,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-DNS-Prefetch-Control",
            value: "on",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            // The dashboard is served over HTTPS only, and this is the header
            // that tells the browser to remember it. Without it the first
            // request of a session is downgradable on a hostile network, which
            // for a finance app means a stolen session cookie rather than a
            // defaced page.
            //
            // `includeSubDomains` is deliberately NOT set: the apex also fronts
            // partner and webhook hostnames, and committing every subdomain to
            // HTTPS from a header the app cannot verify is how an unrelated
            // HTTP-only host becomes unreachable. Add it once that is confirmed.
            key: "Strict-Transport-Security",
            value: "max-age=63072000",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            // Explicitly disable powerful browser features this app never uses.
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), usb=(), magnetometer=(), gyroscope=(), interest-cohort=()",
          },
          {
            key: "X-Permitted-Cross-Domain-Policies",
            value: "none",
          },
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
              // Tailwind and framer-motion set inline styles at runtime.
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob:",
              "font-src 'self' data:",
              "connect-src 'self' https://*.supabase.co wss://*.supabase.co ws: wss:",
              "object-src 'none'",
              "base-uri 'self'",
              "form-action 'self'",
              `frame-ancestors ${frameAncestors}`,
              "worker-src 'self' blob:",
            ].join('; '),
          },
        ],
      },
      {
        // Auth responses and API payloads must never be cached by a proxy.
        source: "/api/:path*",
        headers: [{ key: "Cache-Control", value: "no-store, max-age=0" }],
      },
    ];
  },
};

export default nextConfig;
