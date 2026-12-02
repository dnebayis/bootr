/**
 * The switch of coins without an agent ("plain coins", docs/design/private-launches.md section 2.4): one public
 * address, `NEXT_PUBLIC_COIN_LAUNCHER_ADDRESS`, the launcher they launch through. While it is unset the site is what it
 * was: no second choice on the launch page, no list of these coins, and their page answers "not found". Nothing is built
 * in: no address of Bootr's own launch factory is deployed yet, so none is written here.
 */
import type { Address } from 'viem';
import { env } from '../env';

/** True when `value` names a launcher: a 20-byte address that is not the zero address. The one test of the switch. */
export function plainCoinsEnabled(value: string | undefined | null): value is Address {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) && BigInt(value) !== 0n;
}

/** The launcher of coins without an agent, or undefined while the switch is off. */
export const coinLauncher: Address | undefined = plainCoinsEnabled(env.coinLauncherAddress) ? env.coinLauncherAddress : undefined;

/** Whether this deployment shows coins without an agent at all. */
export const plainCoinsOn: boolean = coinLauncher !== undefined;
