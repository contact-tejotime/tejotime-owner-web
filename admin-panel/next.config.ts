import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Pin the workspace root to this project (multiple lockfiles exist above it).
  turbopack: {
    root: __dirname,
  },
  // Same monorepo-root problem, for the standalone build's file tracer instead
  // of the dev bundler — without this it can trace outside this project.
  outputFileTracingRoot: __dirname,
  // Minimal self-contained server for the Docker runtime image (see Dockerfile).
  output: "standalone",
  experimental: {
    // Client Router Cache: reuse an already-visited page's data on back/forward
    // and quick re-navigation instead of refetching. `dynamic` covers our
    // cookie-gated (dynamically rendered) pages. A mutation's router.refresh()
    // still busts this, so edits are never hidden by it.
    staleTimes: { dynamic: 30, static: 180 },
    // Two root layouts — app/(admin) (the panel) and app/(wacrm) (WACRM, docs/wacrm.md, with its
    // own Tailwind CSS) — so an unmatched URL has no layout to render in: app/global-not-found.tsx.
    globalNotFound: true,
  },
  // MailCRM's Inbox lived at /mailcrm/unibox (Quickly's name) until the owner renamed it on 2026-12-11
  // (docs/mailcrm.md §1). Old bookmarks and links land on the new page; the query (?thread=) is kept.
  // Not permanent, so a browser doesn't remember it if the name ever changes again.
  async redirects() {
    return [{ source: "/mailcrm/unibox", destination: "/mailcrm/inbox", permanent: false }];
  },
};

export default nextConfig;
