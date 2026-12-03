import type { NextConfig } from 'next';

const config: NextConfig = {
  skipTrailingSlashRedirect: true,
  poweredByHeader: false,
  serverExternalPackages: ['better-sqlite3', 'sharp'],
  outputFileTracingRoot: process.cwd(),
  async headers() {
    return [{ source: '/:path*', headers: [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'same-origin' },
      { key: 'Content-Security-Policy', value: "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'" },
    ] }];
  },
};
export default config;
