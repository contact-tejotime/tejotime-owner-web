import { CardSkeleton } from "@/components/ui/skeletons/CardSkeletons";

/** /mailcrm/campaigns/new: the form. */
export default function NewCampaignLoading() {
  return <CardSkeleton lines={10} />;
}
