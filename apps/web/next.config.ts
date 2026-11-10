import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  serverExternalPackages: ['@electric-sql/pglite', '@node-rs/argon2'],
  transpilePackages: ['@quart/shared', '@quart/ui-tokens'],
};

export default nextConfig;
