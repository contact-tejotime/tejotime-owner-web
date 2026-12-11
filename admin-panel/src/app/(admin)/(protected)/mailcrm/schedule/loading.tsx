import Skeleton from "@/components/ui/skeletons/Skeleton";
import { KpiGridSkeleton, CardSkeleton } from "@/components/ui/skeletons/CardSkeletons";

/** /mailcrm/schedule: the status bar, the totals, the filters, then the lists. */
export default function ScheduleLoading() {
  return (
    <>
      <Skeleton height={56} radius={12} style={{ marginBottom: 16 }} />
      <KpiGridSkeleton count={4} />
      <Skeleton height={36} radius={8} style={{ margin: "16px 0" }} />
      <CardSkeleton lines={8} />
    </>
  );
}
