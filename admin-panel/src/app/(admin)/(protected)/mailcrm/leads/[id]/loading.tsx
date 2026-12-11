import Skeleton from "@/components/ui/skeletons/Skeleton";
import { CardSkeleton } from "@/components/ui/skeletons/CardSkeletons";

/** /mailcrm/leads/[id]: the breadcrumb and name, then the campaigns, fields and timeline cards. */
export default function LeadLoading() {
  return (
    <>
      <Skeleton width={220} height={14} radius={6} style={{ marginBottom: 14 }} />
      <Skeleton width={300} height={28} radius={8} style={{ marginBottom: 10 }} />
      <Skeleton width={240} height={14} radius={6} style={{ marginBottom: 20 }} />
      <CardSkeleton lines={4} />
      <CardSkeleton lines={3} />
      <CardSkeleton lines={8} />
    </>
  );
}
