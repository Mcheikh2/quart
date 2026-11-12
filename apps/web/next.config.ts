import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  serverExternalPackages: ['@electric-sql/pglite', '@node-rs/argon2'],
  transpilePackages: ['@quart/shared', '@quart/ui-tokens'],
  /**
   * The seller area is never shown inside another site's frame (no clickjacking of its buttons).
   * Its cookie is sameSite strict already; these say it to the browser for the page itself too.
   * `/admin/:path*` also matches `/admin`.
   */
  async headers() {
    return [
      {
        source: '/admin/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
        ],
      },
    ];
  },
};

export default nextConfig;
