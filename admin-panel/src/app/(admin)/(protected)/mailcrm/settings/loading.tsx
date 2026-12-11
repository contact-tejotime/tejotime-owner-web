import { CardSkeleton } from "@/components/ui/skeletons/CardSkeletons";

/** /mailcrm/settings: one card per section. */
export default function SettingsLoading() {
  return (
    <>
      <CardSkeleton lines={4} />
      <CardSkeleton lines={3} />
      <CardSkeleton lines={6} />
    </>
  );
}
