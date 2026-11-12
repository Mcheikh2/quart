import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  serverExternalPackages: ['@electric-sql/pglite'],
  transpilePackages: ['@quart/shared', '@quart/ui-tokens'],
  /**
   * The seller area is never shown inside another site's frame (no clickjacking of its buttons).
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
