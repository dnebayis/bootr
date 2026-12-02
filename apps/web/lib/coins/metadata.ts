/**
 * The texts of a coin without an agent. Its description and links live in the coin itself, as the JSON of its `metadata`
 * key (`{description, socialMediaUrls: [{platform, url}], auditUrls}`), which the creator can change on chain while the
 * coin is editable. The coin's `contractURI` is Bootr's hosted document (`/tokens/<launchId>.json`), built from what the
 * indexer has of the coin, so it follows every on-chain edit. No React, no env.
 */
import { LINK_KINDS, NO_LINKS, normalizeLink, type CoinLinks } from '../coin-link-rules';

export const MAX_COIN_DESCRIPTION = 500;

/** The `metadata` key of a new coin: the description as typed (trimmed) and only the links the creator gave. */
export function coinMetadataJson(description: string, links: CoinLinks): string {
  return JSON.stringify({
    description: description.trim(),
    socialMediaUrls: LINK_KINDS.filter((k) => links[k]).map((k) => ({ platform: k, url: links[k]! })),
    auditUrls: [],
  });
}

/** The links in a coin's metadata JSON: the first acceptable one per platform, by the same rules the forms use. */
export function coinLinksOf(json: string | null | undefined): CoinLinks {
  const links = { ...NO_LINKS };
  if (!json) return links;
  try {
    const v = JSON.parse(json) as { socialMediaUrls?: unknown };
    const urls = Array.isArray(v.socialMediaUrls) ? (v.socialMediaUrls as { platform?: unknown; url?: unknown }[]) : [];
    for (const kind of LINK_KINDS) {
      for (const u of urls) {
        if (u?.platform !== kind || links[kind]) continue;
        const ok = normalizeLink(kind, u.url);
        if (ok) links[kind] = ok;
      }
    }
  } catch {
    /* not JSON: no links */
  }
  return links;
}

/** The description in a coin's metadata JSON, or null. */
export function coinDescriptionOf(json: string | null | undefined): string | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as { description?: unknown };
    return typeof v.description === 'string' && v.description.trim() ? v.description.trim() : null;
  } catch {
    return null;
  }
}

/** The launch id inside a coin's `context` (`{"interface":"Bootr","platform":"bootr.fun","id":<uuid>}`), or null. */
export function launchIdOfContext(context: string | null | undefined): string | null {
  if (!context) return null;
  try {
    const id = (JSON.parse(context) as { id?: unknown }).id;
    return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** What the hosted contract URI needs of a coin (the indexer's `coin` row). */
export type ContractUriCoin = { id: string; name: string; symbol: string; image: string; metadata: string };

/**
 * The ERC-7572 document of a coin without an agent (`/tokens/<launchId>.json`): name, symbol, description, image,
 * `external_link` (the creator's website, else the coin's page) and the links, all from the coin as indexed.
 */
export function buildCoinContractMetadata(coin: ContractUriCoin, siteUrl: string) {
  const links = coinLinksOf(coin.metadata);
  return {
    name: coin.name,
    symbol: coin.symbol,
    description: coinDescriptionOf(coin.metadata) ?? `${coin.name}: a coin launched on Bootr.`,
    image: coin.image,
    external_link: links.website || `${siteUrl}/coin/${coin.id}`,
    website: links.website,
    socialMediaUrls: LINK_KINDS.filter((k) => links[k]).map((k) => ({ platform: k, url: links[k]! })),
  };
}
