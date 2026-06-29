/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ["@repo/crdt", "@repo/common", "@repo/ui"],
};

export default nextConfig;
