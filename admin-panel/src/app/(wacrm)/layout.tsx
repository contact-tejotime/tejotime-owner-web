import type { Metadata, Viewport } from "next";
import { notFound, redirect } from "next/navigation";
import { Inter } from "next/font/google";
import Script from "next/script";
import "./wacrm.css";
import { getMe } from "@/lib/server-api";
import { getAdminToken, readSession } from "@/lib/session";
import { ThemeProvider } from "@wacrm/hooks/use-theme";
import { ThemedToaster } from "@wacrm/components/themed-toaster";
import { WacrmIntlProvider } from "@wacrm/i18n/provider";
import { DEFAULT_MODE, DEFAULT_THEME, MODE_STORAGE_KEY, MODES, STORAGE_KEY, THEME_IDS } from "@wacrm/lib/themes";

/**
 * WACRM's root layout (docs/wacrm.md): the CRM's own src/app/layout.tsx, with its <html>, Inter,
 * theme boot script, translations and toaster. A root layout of its own so the CRM's Tailwind
 * stylesheet never shares a document with the panel's globals.css.
 *
 * Platform owner only. src/proxy.ts already answers an employee with a 403 before anything renders;
 * this is the same rule again for the case the proxy lets through (backend down, a role check that
 * failed open): no session → /login, anything but a clear "owner" → not found. Every API call
 * behind it is owner-only on the backend too (`requireOwner` on /admin/wacrm).
 */

const inter = Inter({ variable: "--font-sans", subsets: ["latin"] });

export const metadata: Metadata = {
  title: { default: "WACRM", template: "%s — WACRM" },
  robots: { index: false, follow: false },
  formatDetection: { email: false, address: false, telephone: false },
};

// WACRM opens in light mode (lib/themes.ts DEFAULT_MODE), so the browser's bar matches the light
// background (wacrm.css, html[data-mode="light"] --background: the admin panel's page colour).
export const viewport: Viewport = {
  themeColor: "#f8fafc",
  colorScheme: "light dark",
};

// The CRM's boot script, unchanged: puts the saved accent and light/dark mode on <html> before
// first paint, so a page load never flashes the defaults. A string, not code, so no imports. The
// accent has one value now (lib/themes.ts); a saved "violet" is unknown and falls back to it.
const THEME_BOOT_SCRIPT = `
(function(){
  var d = document.documentElement;
  try {
    var THEME_KEY = ${JSON.stringify(STORAGE_KEY)};
    var THEME_DEFAULT = ${JSON.stringify(DEFAULT_THEME)};
    var THEMES = ${JSON.stringify(THEME_IDS)};
    var savedTheme = localStorage.getItem(THEME_KEY);
    d.dataset.theme = THEMES.indexOf(savedTheme) !== -1 ? savedTheme : THEME_DEFAULT;

    var MODE_KEY = ${JSON.stringify(MODE_STORAGE_KEY)};
    var MODE_DEFAULT = ${JSON.stringify(DEFAULT_MODE)};
    var MODES = ${JSON.stringify(MODES)};
    var savedMode = localStorage.getItem(MODE_KEY);
    d.dataset.mode = MODES.indexOf(savedMode) !== -1 ? savedMode : MODE_DEFAULT;
  } catch (_e) {
    d.dataset.theme = ${JSON.stringify(DEFAULT_THEME)};
    d.dataset.mode = ${JSON.stringify(DEFAULT_MODE)};
  }
})();
`;

export default async function WacrmRootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  if (!readSession(await getAdminToken())) redirect("/login");
  const me = await getMe();
  if (me?.role !== "owner") notFound();

  return (
    <html
      lang="en"
      data-theme={DEFAULT_THEME}
      data-mode={DEFAULT_MODE}
      className={`${inter.variable} h-full antialiased`}
      // The boot script rewrites data-theme / data-mode from localStorage before hydration, so a
      // non-default choice differs from the server render on purpose. This covers only <html>'s
      // own attributes; real mismatches below still surface.
      suppressHydrationWarning
    >
      <head>
        <Script id="theme-boot" strategy="beforeInteractive" dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      </head>
      <body className="min-h-full bg-background text-foreground font-sans">
        <WacrmIntlProvider>
          <ThemeProvider>
            {children}
            <ThemedToaster />
          </ThemeProvider>
        </WacrmIntlProvider>
      </body>
    </html>
  );
}
