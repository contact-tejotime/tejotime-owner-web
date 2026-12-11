/** A filter choice with an optional count. `hideZero` hides it while unselected and empty. */
export default function FilterPill({
  on,
  onClick,
  label,
  n,
  hideZero = false,
}: {
  on: boolean;
  onClick: () => void;
  label: string;
  n?: number;
  hideZero?: boolean;
}) {
  if (hideZero && !on && !n) return null;
  return (
    <button type="button" className={`pill-choice ${on ? "selected" : ""}`} aria-pressed={on} onClick={onClick}>
      {label}
      {n !== undefined && <span className="mc-pill-count">{n}</span>}
    </button>
  );
}
