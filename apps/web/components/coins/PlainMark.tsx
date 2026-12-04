import { CoinsIcon } from '@/components/ui/GlyphIcons';

/** The small mark of a coin launched without an agent, where both kinds are listed together: the same chip as `PrivacyMark`. */
export function PlainMark({ className }: { className?: string }) {
  return (
    <span
      className={`inline-flex h-5 items-center gap-1 rounded-xs border border-hairline bg-canvas-soft px-1.5 text-micro font-medium text-body ${className ?? ''}`}
      data-testid="plain-mark"
      title="A coin launched on its own, without an agent. It has its own page and trades on its own pool."
    >
      <CoinsIcon size={11} />
      Plain coin
    </span>
  );
}
