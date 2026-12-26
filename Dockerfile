FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build
RUN node scripts/build-private-release.mjs --build
RUN node -e "try { const fs=require('node:fs'),p='/app/.next/standalone/node_modules/typescript',s=fs.lstatSync(p,{throwIfNoEntry:false}); if(s) { if(!s.isDirectory()||s.isSymbolicLink()||fs.realpathSync(p)!==p) throw 0; fs.rmSync(p,{recursive:true,force:false}); } } catch { console.error('runner_compiler_cleanup_refused'); process.exit(1); }"

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
RUN addgroup -S nodejs && adduser -S nextjs -G nodejs
COPY --from=builder /app/public ./public
COPY --from=builder /app/scripts/migrate-deployment.mjs /app/scripts/migrate.mjs /app/scripts/migrate-workbench.mjs /app/scripts/arm-owner-claim.mjs ./scripts/
COPY --from=builder /app/docs ./docs
COPY --from=builder /app/data/README.md ./data/README.md
COPY --from=builder /app/src/lib/workbench/schema-sql.mjs ./src/lib/workbench/schema-sql.mjs
COPY --from=builder --chown=root:root /app/var/private-release-bundle ./release
COPY --from=builder --chown=root:root /app/scripts/reader-host-status-client.cjs ./release-status/client.cjs
COPY --from=builder --chown=root:root /app/scripts/private-production-runner.sh ./release-production/launcher.sh
COPY --from=builder --chown=root:root /app/config/release-trust ./release-production/trust
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
RUN find /app/release -type d -exec chmod 0555 {} \; && find /app/release -type f -exec chmod 0444 {} \;
RUN mkdir -p /app/var/media && chown -R nextjs:nodejs /app/var
USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
CMD ["node", "server.js"]
