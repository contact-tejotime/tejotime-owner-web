import type { Metadata } from "next";
import Link from "next/link";
import { Inter } from "next/font/google";
import { t } from "@/i18n";
import "./(admin)/globals.css";

/**
 * The 404 for a URL that matches no route at all.
 *
 * The admin panel has two root layouts — `(admin)` (the panel) and `(wacrm)` (WACRM, which brings
 * its own Tailwind CSS and must never share a document with globals.css) — so there is no single
 * layout to render a not-found page inside. Next renders this file on its own instead
 * (`experimental.globalNotFound` in next.config.ts); it carries its own <html> and styles.
 * A page that calls notFound() still gets `(admin)/(protected)/not-found.tsx` inside the sidebar.
 */

const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });

export const metadata: Metadata = {
  title: t.notFound.title,
  robots: { index: false, follow: false },
};

export default function GlobalNotFound() {
  return (
    <html lang="en" className={inter.variable}>
      <body>
        <div className="wrap" style={{ maxWidth: 560, margin: "80px auto" }}>
          <div className="page-head">
            <h1>{t.notFound.title}</h1>
            <p>{t.notFound.body}</p>
          </div>
          <div className="actions" style={{ display: "flex", gap: 10 }}>
            <Link href="/stores" className="btn-primary">
              {t.notFound.allStores}
            </Link>
            <Link href="/dashboard" className="btn-ghost">
              {t.notFound.dashboard}
            </Link>
          </div>
        </div>
      </body>
    </html>
  );
}
