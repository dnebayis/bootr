import { LockIcon } from '@/components/ui/GlyphIcons';

/** The small mark of a coin with privacy, the same on the list card and on the coin's page. */
export function PrivacyMark({ className, label = 'Privacy' }: { className?: string; label?: string }) {
  return (
    <span className={`inline-flex h-5 items-center gap-1 rounded-xs border border-hairline bg-canvas-soft px-1.5 text-micro font-medium text-body ${className ?? ''}`} data-testid="privacy-mark" title="Holders can keep a private balance of this coin">
      <LockIcon size={11} />
      {label}
    </span>
  );
}
