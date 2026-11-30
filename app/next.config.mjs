import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  outputFileTracingRoot: path.join(appDir, ".."),
  transpilePackages: ["@keyless-trust/ui"],
  serverExternalPackages: ["mcp-handler", "@modelcontextprotocol/server"],
};

export default nextConfig;
