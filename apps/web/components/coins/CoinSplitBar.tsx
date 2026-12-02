import { pctLabel } from '@/lib/fee-split';

export type SplitPartKey = 'creator' | 'dividend' | 'burn' | 'platform' | 'protocol';
/** One destination of the tax, in percent of trading volume. */
export type SplitPart = { key: SplitPartKey; label: string; pct: number };
export type SplitSide = { label: string | null; taxPct: number; parts: SplitPart[] };

const FILL: Record<SplitPartKey, string> = {
  creator: 'bg-chart-2',
  dividend: 'bg-chart-3',
  burn: 'bg-ink',
  platform: 'bg-chart-4',
  protocol: 'bg-hairline-strong',
};

/**
 * The tax of a coin without an agent as shares of trading volume: creator funds, holder dividends, the burn, the
 * platform's locked share, and the protocol fee. One bar per side when the buy and sell taxes differ. Shared by the
 * launch summary and the coin page. Every part carries its label and its figure, so colour is never the only signal.
 */
export function CoinSplitBar({ sides, asset, note }: { sides: SplitSide[]; asset: string; note?: string }) {
  return (
    <div className="flex flex-col gap-3" data-testid="coin-split">
      {sides.map(({ label, taxPct, parts }) => (
        <div key={label ?? 'both'} className="flex flex-col gap-2">
          {label ? (
            <span className="text-caption text-mute">
              {label}: {pctLabel(taxPct)} tax
            </span>
          ) : null}
          <div className="flex h-2 w-full overflow-hidden rounded-xs" role="img" aria-label={label ? `${label} tax split` : 'Tax split'}>
            {parts
              .filter((p) => p.pct > 0)
              .map((p) => (
                <div key={p.key} className={`h-full ${FILL[p.key]} border-r border-canvas last:border-r-0`} style={{ width: `${(p.pct / taxPct) * 100}%` }} />
              ))}
          </div>
          <dl className="flex flex-wrap gap-x-5 gap-y-1">
            {parts
              .filter((p) => p.pct > 0)
              .map((p) => (
                <div key={p.key} className="flex items-center gap-2">
                  <dt className="flex items-center gap-1.5 text-caption text-mute">
                    <span className={`size-2 rounded-[2px] ${FILL[p.key]}`} aria-hidden="true" />
                    {p.label}
                  </dt>
                  <dd className="font-mono text-caption text-ink tabular">{pctLabel(p.pct)}</dd>
                </div>
              ))}
          </dl>
        </div>
      ))}
      <p className="text-caption text-mute" data-testid="coin-split-note">
        Of trading volume. The protocol fee and the platform&rsquo;s share go to Bootr; the rest goes to the recipients above. Everything is paid in {asset}, except a burn share, which is
        taken in the coin itself and sent to the dead address.{note ? ` ${note}` : ''}
      </p>
    </div>
  );
}
