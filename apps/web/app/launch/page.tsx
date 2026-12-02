import type { Metadata } from 'next';
import { LaunchEntry } from '@/components/launch/LaunchEntry';
import { LaunchForm } from '@/components/launch/LaunchForm';
import { plainCoinsOn } from '@/lib/coins/feature';

export const metadata: Metadata = { title: 'Launch', description: 'Launch a coin with an agent that runs it.' };

export default function LaunchPage() {
  // Where coins without an agent are switched on, the page opens with the choice between the two kinds of coin.
  if (plainCoinsOn) return <LaunchEntry />;
  return (
    <div className="mx-auto max-w-[960px]">
      <div className="flex flex-col gap-1 pb-8">
        <h1 className="text-display-lg font-semibold text-ink">Launch</h1>
        <p className="text-sm text-mute">One transaction: the coin, its pool, its agent treasury and a locked fee split.</p>
      </div>
      <LaunchForm />
    </div>
  );
}
