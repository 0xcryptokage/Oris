import type { NextConfig } from "next"

const nextConfig: NextConfig = {
  // The idle badge otherwise covers the left edge of pool and wallet rows on phones.
  devIndicators: false,
}

export default nextConfig
