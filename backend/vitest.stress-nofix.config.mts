// TEMPORARY (stress check of 2026-12-11, deleted after the run): vitest.config.mts without the
// loopback setup file, to show the stray answers it prevents. Everything else is the real config.
import { defineConfig } from 'vitest/config';
import base from './vitest.config.mts';
export default defineConfig({ ...base, test: { ...base.test, setupFiles: [] } });
