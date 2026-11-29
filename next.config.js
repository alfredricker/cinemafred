/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  // webpack's file tracing doesn't pick up Prisma's native query engine (Turbopack did),
  // so copy it into .next/standalone explicitly or every DB call fails in production.
  outputFileTracingIncludes: {
    '/**': ['./node_modules/.prisma/client/libquery_engine-*.so.node'],
  },
  images: {
    minimumCacheTTL: 31536000,
    formats: ['image/webp'],
  },
  typescript: {
    ignoreBuildErrors: false
  },
  reactStrictMode: true
}

export default nextConfig
