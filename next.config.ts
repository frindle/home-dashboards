import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  // Lets client components show the Rivian window that DEMAND_CHARGE selects (lib/peakPlan.ts).
  env: { DEMAND_CHARGE: process.env.DEMAND_CHARGE ?? '' },
  async rewrites() {
    return [
      {
        source: '/.well-known/appspecific/com.tesla.3p.public-key.pem',
        destination: '/api/tesla-public-key',
      },
    ];
  },
};

export default nextConfig;
