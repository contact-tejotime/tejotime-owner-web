import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // WACRM's vendored, minified opus-recorder voice-note worker (served as a static file; the CRM
    // ignores it the same way).
    "public/wacrm-static/opus/**",
  ]),
  // WACRM (docs/wacrm.md) is the CRM's client-rendered UI, copied with its data calls ported. It
  // loads data in effects throughout, written against eslint-plugin-react-hooks 7.0.1. This panel
  // has 7.1.1, whose React Compiler rules flag that pattern at sites 7.0.1 did not (the CRM's own
  // eslint-disable comments for it now sit on lines 7.1.1 no longer flags). They stay visible as
  // warnings rather than errors, for WACRM's code only; the rest of the panel keeps them as errors.
  {
    files: ["src/wacrm/**", "src/app/(wacrm)/**"],
    rules: {
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/preserve-manual-memoization": "warn",
    },
  },
]);

export default eslintConfig;
