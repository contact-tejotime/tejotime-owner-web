import Skeleton from "@/components/ui/skeletons/Skeleton";
import { CardSkeleton } from "@/components/ui/skeletons/CardSkeletons";

/** /mailcrm/unibox: the conversation list beside the open conversation. */
export default function UniboxLoading() {
  return (
    <div className="mc-unibox">
      <div>
        <Skeleton height={96} radius={12} style={{ marginBottom: 12 }} />
        <CardSkeleton lines={10} />
      </div>
      <CardSkeleton lines={12} />
    </div>
  );
}
