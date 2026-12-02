'use client';

/* eslint-disable @next/next/no-img-element */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useConnection, useWriteContract } from 'wagmi';
import { toast } from 'sonner';
import { coinLauncherAbi } from '@/lib/abi/coinLauncher.abi';
import { builderDataSuffix } from '@/lib/attribution';
import { appChain } from '@/lib/chains';
import { coinLaunchProblem } from '@/lib/coins/errors';
import { coinKeys } from '@/lib/coins/indexer';
import { coinDescriptionOf, MAX_COIN_DESCRIPTION } from '@/lib/coins/metadata';
import { mockCoins } from '@/lib/coins/mock';
import type { Coin } from '@/lib/coins/types';
import { env } from '@/lib/env';
import { editProblem } from '@/lib/token-settings';
import { useTxRunner } from '@/lib/tx';
import { withDescription } from '@/lib/v5-metadata';
import { ConnectButton } from '@/components/shell/ConnectButton';
import { Button } from '@/components/ui/Button';
import { Input, Label, Textarea } from '@/components/ui/Field';
import { TokenImage } from '@/components/ui/TokenImage';

const IMAGE_URL = /^https:\/\/[^\s"<>]{1,500}$/;

/**
 * "Image and description" of a coin without an agent that was launched editable: its creator wallet, and nobody else,
 * changes the coin's own image and the description in its metadata through the launcher (`updateImage`,
 * `updateMetadata`), and can lock both for good (`lockMetadata`, after a confirmation). The same shape as the form an
 * agent coin's creator has; name, ticker and the tax recipients never change. Absent on a coin launched fixed.
 */
export function CoinMetadataForm({ coin }: { coin: Coin }) {
  const { address } = useConnection();
  const write = useWriteContract();
  const { run, pending } = useTxRunner();
  const queryClient = useQueryClient();
  const [image, setImage] = useState('');
  const [description, setDescription] = useState<string | null>(null);
  const [confirmLock, setConfirmLock] = useState(false);
  // Launched editable (still editable, or locked by its creator since): the indexer turns `metadataEditable` off at the lock.
  if (!coin.metadataEditable && !coin.metadataLocked) return null;

  const editable = coin.metadataEditable && !coin.metadataLocked;
  const isCreator = env.useMock || (!!address && address.toLowerCase() === coin.creator.toLowerCase());
  const current = coinDescriptionOf(coin.metadata);
  const shownDescription = description ?? current ?? '';
  const imageOk = image.trim() === '' || IMAGE_URL.test(image.trim());
  const imageChanged = image.trim() !== '' && image.trim() !== coin.image;
  const descriptionChanged = description !== null && description.trim() !== (current ?? '');
  const descriptionOk = shownDescription.trim().length > 0 && shownDescription.length <= MAX_COIN_DESCRIPTION;
  // The launcher's byte caps, checked before signing: 512 bytes for the image, 4096 for the whole metadata.
  const imageCap = imageChanged ? editProblem('image', image.trim()) : null;
  const metadataCap = descriptionChanged && descriptionOk ? editProblem('metadata', withDescription(coin.metadata, shownDescription.trim())) : null;
  const canSave = editable && isCreator && imageOk && !imageCap && !metadataCap && (imageChanged || (descriptionChanged && descriptionOk));
  const runOpts = { describeError: (e: unknown) => coinLaunchProblem(e)?.message ?? null };
  const refresh = () => void queryClient.invalidateQueries({ queryKey: coinKeys.coin(coin.id) });

  const save = async () => {
    if (!canSave) return;
    const nextJson = descriptionChanged ? withDescription(coin.metadata, shownDescription.trim()) : null;
    if (env.useMock) {
      mockCoins.update(coin.id, { ...(imageChanged ? { image: image.trim() } : {}), ...(nextJson ? { metadata: nextJson } : {}) });
      toast.success('Mock: the coin’s image and description were updated.');
    } else {
      // One transaction per key, as the launcher forwards them: the image, then the metadata.
      if (imageChanged) {
        const r = await run('Update the coin image', () => write.mutateAsync({ address: coin.launcher, abi: coinLauncherAbi, functionName: 'updateImage', args: [coin.id, image.trim()], chainId: appChain.id, dataSuffix: builderDataSuffix }), runOpts);
        if (!r) return;
      }
      if (nextJson) {
        const r = await run('Update the coin description', () => write.mutateAsync({ address: coin.launcher, abi: coinLauncherAbi, functionName: 'updateMetadata', args: [coin.id, nextJson], chainId: appChain.id, dataSuffix: builderDataSuffix }), runOpts);
        if (!r) return;
      }
    }
    setImage('');
    setDescription(null);
    refresh();
  };

  const lock = async () => {
    if (env.useMock) {
      mockCoins.update(coin.id, { lock: true });
      toast.success('Mock: the coin’s image and description are locked for good.');
    } else {
      const r = await run('Lock the coin metadata', () => write.mutateAsync({ address: coin.launcher, abi: coinLauncherAbi, functionName: 'lockMetadata', args: [coin.id], chainId: appChain.id, dataSuffix: builderDataSuffix }), runOpts);
      if (!r) return;
    }
    setConfirmLock(false);
    refresh();
  };

  return (
    <form
      data-testid="coin-metadata-form"
      data-locked={coin.metadataLocked ? 'true' : 'false'}
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p className="text-caption text-mute">
        {editable
          ? 'Changes the image and description stored in the coin itself, which wallets and explorers read. Only your wallet can do this; the name, ticker and tax recipients never change.'
          : 'Locked for good: the coin’s image and description can no longer change.'}
      </p>
      <div className="flex items-center gap-3">
        {imageChanged && imageOk ? (
          <img src={image.trim()} alt="The new image" width={56} height={56} className="size-14 shrink-0 rounded-sm border border-hairline object-cover" />
        ) : (
          <TokenImage src={coin.image} symbol={coin.symbol} size={56} className="rounded-sm" />
        )}
        <p className="min-w-0 text-caption text-body" data-testid="coin-metadata-current">
          {current ?? 'No description yet.'}
        </p>
      </div>
      {editable ? (
        <>
          <div>
            <Label htmlFor="coin-edit-image" hint="https">
              New image URL
            </Label>
            <Input id="coin-edit-image" inputMode="url" placeholder="https://…" value={image} onChange={(e) => setImage(e.target.value)} aria-invalid={!imageOk || !!imageCap} disabled={!isCreator} />
            {imageCap ? <p className="mt-1 text-caption text-danger">{imageCap}</p> : null}
          </div>
          <div>
            <Label htmlFor="coin-edit-description" hint={`${shownDescription.length}/${MAX_COIN_DESCRIPTION}`}>
              Description
            </Label>
            <Textarea id="coin-edit-description" rows={3} maxLength={MAX_COIN_DESCRIPTION} value={shownDescription} onChange={(e) => setDescription(e.target.value)} disabled={!isCreator} aria-invalid={!!metadataCap} />
            {metadataCap ? <p className="mt-1 text-caption text-danger">{metadataCap}</p> : null}
          </div>
          {!isCreator ? (
            address ? (
              <p className="text-caption text-mute">Only the wallet that launched this coin can change it.</p>
            ) : (
              <ConnectButton className="w-full" block />
            )
          ) : (
            <div className="flex flex-col gap-2">
              <Button type="submit" variant="secondary" size="md" className="w-full" disabled={!canSave} loading={pending === 'Update the coin image' || pending === 'Update the coin description'} loadingLabel="Saving on chain…">
                Save on chain
              </Button>
              {confirmLock ? (
                <div role="alertdialog" aria-labelledby="coin-lock-title" className="flex flex-col gap-2 rounded-sm border border-warning p-3" data-testid="coin-lock-confirm">
                  <p id="coin-lock-title" className="text-caption text-ink">
                    Lock the image and description for good? Nobody, you included, can change them afterwards. This cannot be undone.
                  </p>
                  <div className="flex gap-2">
                    <Button type="button" variant="ink" size="sm" onClick={() => void lock()} loading={pending === 'Lock the coin metadata'}>
                      Lock for good
                    </Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmLock(false)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : (
                <Button type="button" variant="ghost" size="sm" className="w-full" onClick={() => setConfirmLock(true)}>
                  Lock image and description
                </Button>
              )}
            </div>
          )}
        </>
      ) : null}
    </form>
  );
}
