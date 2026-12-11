import Skeleton from "@/components/ui/skeletons/Skeleton";
import { CardSkeleton } from "@/components/ui/skeletons/CardSkeletons";

/** /mailcrm/leads: the two tabs, the toolbar and filters, then the table. */
export default function LeadsLoading() {
  return (
    <>
      <Skeleton height={38} radius={8} style={{ marginBottom: 14 }} />
      <Skeleton height={36} radius={8} style={{ marginBottom: 14 }} />
      <Skeleton height={72} radius={12} style={{ marginBottom: 16 }} />
      <CardSkeleton lines={10} />
    </>
  );
}
