import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  serverExternalPackages: ['@electric-sql/pglite'],
  transpilePackages: ['@quart/shared', '@quart/ui-tokens'],
  /**
   * The seller area is never shown inside another site's frame (no clickjacking of its buttons).
   * `/admin/:path*` also matches `/admin`. Its `frame-ancestors 'none'` is in the Content-Security-
   * Policy the request proxy sends with every page (src/server/csp.ts): one policy per response, so
   * this header and the proxy's never compete. X-Frame-Options stays for older browsers.
   */
  async headers() {
    return [
      {
        source: '/admin/:path*',
        headers: [{ key: 'X-Frame-Options', value: 'DENY' }],
      },
    ];
  },
};

export default nextConfig;
