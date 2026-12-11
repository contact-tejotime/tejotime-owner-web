'use client';

import type { StatusDisplay } from '@wacrm/lib/broadcast-status';

/** The Broadcasts badge, for a campaign, a batch or a store. `label` is already translated. */
export function StatusBadge({ display, label }: { display: StatusDisplay; label: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${display.classes}`}
    >
      {display.pulse && (
        <span className="relative flex h-1.5 w-1.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-yellow-400 opacity-75" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-yellow-400" />
        </span>
      )}
      {label}
    </span>
  );
}
