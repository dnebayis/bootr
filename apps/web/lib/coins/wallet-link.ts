/**
 * The account menu's link to the wallet page of private balances. A file of its own because the header is on every
 * page: importing it from privacy-copy.ts put all of the holder's words in every page's script. Shown only where coins
 * without an agent are switched on (`lib/coins/feature.ts`).
 */
export { plainCoinsOn as walletLinkOn } from './feature';

export const WALLET_MENU_LABEL = 'Private balances';
