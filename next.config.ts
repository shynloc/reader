import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  distDir: process.env.WB_BUILD_DIR || '.next',
  output: "standalone",
  poweredByHeader: false,
  outputFileTracingRoot: process.cwd(),
  outputFileTracingExcludes: {
    '*': ['./var/**/*', './qa/**/*', './tests/**/*', './.env', './.env.*'],
  },
  serverExternalPackages: ['@electric-sql/pglite'],
  experimental: { optimizePackageImports: ['@phosphor-icons/react'] },
  webpack(config) {
    // The package's browser export uses document.createElement, which is not
    // available inside a Web Worker. Its official worker/default export uses
    // the same HTML entity table and works in both the page and the worker.
    config.resolve.alias = {
      ...config.resolve.alias,
      'decode-named-character-reference$': require.resolve('decode-named-character-reference'),
    };
    config.module.rules.push({ test: /\.(frag|vert)$/, type: 'asset/source' });
    return config;
  },
};

export default nextConfig;
