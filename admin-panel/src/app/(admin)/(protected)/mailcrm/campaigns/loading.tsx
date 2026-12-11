import Skeleton from "@/components/ui/skeletons/Skeleton";
import TableSkeleton from "@/components/ui/skeletons/TableSkeleton";

/** /mailcrm/campaigns: the toolbar, the strategy note, then the table. */
export default function CampaignsLoading() {
  return (
    <>
      <Skeleton width={320} height={34} radius={8} style={{ marginBottom: 14 }} />
      <Skeleton height={44} radius={10} style={{ marginBottom: 18 }} />
      <TableSkeleton rows={5} cols={5} numCols={1} />
    </>
  );
}
