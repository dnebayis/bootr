/**
 * The words of the Privacy switch (docs/design/private-launches.md sections 3.1, 3.6 and 4): what it does, what stays
 * public and who can see, that it is one way, and what it costs a holder of a coin with dividends. One place, so the
 * launch form and the coin's page say the same thing.
 */
export const PRIVACY_COPY = {
  what: 'Holders can keep a private balance of this coin and send it privately: the amounts are hidden.',
  stillPublic: 'Wallet addresses, moving coins into or out of a private balance, and every trade in the pool stay public. Inco, the service that keeps the private balances, can see them.',
  oneWay: 'Once on, it cannot be switched off. Leave it off now and you can still switch it on later from the coin’s page.',
  dividends: 'A holder earns no dividend on coins they keep private.',
  closed: 'Privacy is switched off for new coins right now. You can switch it on later from the coin’s page.',
} as const;
