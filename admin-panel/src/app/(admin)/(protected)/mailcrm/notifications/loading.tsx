import Skeleton from "@/components/ui/skeletons/Skeleton";
import { CardSkeleton } from "@/components/ui/skeletons/CardSkeletons";

/** /mailcrm/notifications: the tabs, the search and kinds, then the list. */
export default function NotificationsLoading() {
  return (
    <>
      <Skeleton height={36} radius={8} style={{ marginBottom: 14 }} />
      <Skeleton height={36} radius={8} style={{ marginBottom: 14 }} />
      <CardSkeleton lines={8} />
    </>
  );
}
