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

/** The account menu's link to the wallet page. Its own export, so the header (on every page) takes this line and no more of this file. */
export const WALLET_MENU_LABEL = 'Private balances';

/**
 * A holder's own controls (the coin page's privacy block and the wallet page, sections 3.3 and 4): the private balance,
 * Keep private, Take out, Send privately, each step while it runs and what stays public. Plain words only: a private
 * balance, keeping coins private, taking them out, sending privately. The service is named once where it matters: Inco.
 */
export const HOLDER_COPY = {
  experiment: 'Private balances are an experiment.',
  mock: 'Mock mode: the balances and confirmations here are fake.',
  connect: 'Connect a wallet to keep coins private, take them out or send them privately.',
  wrongChain: (chain: string) => `Switch your wallet to ${chain} to use private balances.`,
  paused: 'Inco has paused private balances. Nothing can move in, out or between wallets until it resumes.',
  blocked: 'Inco refuses this wallet address, so it cannot hold or move a private balance.',

  balanceTitle: 'Your private balance',
  balanceHidden: 'Hidden',
  balanceShow: 'Show',
  balanceAsking: 'Sign in your wallet…',
  balanceReading: 'Reading…',
  balanceHow: 'Showing it asks your wallet for one signature, which lasts four hours while this page stays open.',
  balanceWhoSees: 'Inco, the service that keeps private balances, can see it too.',

  tabs: { wrap: 'Keep private', unwrap: 'Take out', send: 'Send privately' },
  amount: 'Amount',
  recipient: 'Recipient',
  recipientPlaceholder: '0x…',
  inWallet: (amount: string, symbol: string) => `In your wallet: ${amount} $${symbol}`,
  inPrivate: (amount: string, symbol: string) => `Private balance: ${amount} $${symbol}`,
  max: 'Max',

  wrapPublic: 'The amount you move in is public on chain. Once it is in, your private balance is hidden.',
  unwrapPublic: 'The amount you take out is public on chain.',
  unwrapWait: 'Inco’s signers check your private balance before your wallet is asked. It usually takes a few seconds.',
  sendPublic: 'The amount stays hidden. Your address and the recipient’s are public.',
  fee: (eth: string) => `Inco’s fee for hiding the amount: ${eth} ETH, plus the network fee.`,
  feeUnread: 'Inco’s fee for hiding the amount is read from the chain before you send.',

  recipientInvalid: 'Enter a wallet address that starts with 0x.',
  recipientSelf: 'That is your own address.',

  steps: {
    checking: 'Checking with the chain…',
    approve: (symbol: string) => `Step 1 of 2: approve $${symbol} in your wallet`,
    approveConfirming: 'Step 1 of 2: waiting for the approval to confirm',
    walletAfterApprove: 'Step 2 of 2: confirm in your wallet',
    wallet: 'Confirm in your wallet',
    confirming: 'Waiting for the chain to confirm…',
    session: 'Sign in your wallet so Inco can read your private balance',
    inco: 'Waiting for Inco’s signers to check your private balance…',
    incoSlow: 'Inco’s service is slow to answer. Nothing has left your private balance yet. Keep this page open: your wallet asks once they answer.',
    encrypting: 'Hiding the amount…',
  },

  done: {
    wrap: (amount: string, symbol: string) => `${amount} $${symbol} moved into your private balance.`,
    unwrap: (amount: string, symbol: string) => `${amount} $${symbol} taken out to your wallet.`,
    send: (amount: string, symbol: string, to: string) => `${amount} $${symbol} sent privately to ${to}.`,
  },
  viewTx: 'View the transaction',

  problems: {
    rejected: 'You declined in your wallet.',
    blockedSelf: 'Inco refuses your wallet address, so it cannot hold or move a private balance.',
    blockedRecipient: 'Inco refuses the recipient’s address, so it cannot receive a private balance.',
    blockedOther: (who: string) => `Inco refuses the address ${who}, so this cannot go through.`,
    paused: 'Inco has paused private balances. Try again once it resumes.',
    incoDown: 'Inco’s service did not answer. Try again in a few minutes.',
    pending: 'Inco is still recording your last change. Try again in a moment.',
    balanceLow: 'Your private balance is lower than that amount.',
    changed: 'Your private balance changed while this was being prepared. Try again.',
    noBalance: 'This wallet has no private balance of this coin yet.',
    fee: 'Inco’s fee changed while this was being prepared. Try again.',
    gas: 'Your wallet does not have enough ETH for the network fee.',
    walletLow: (symbol: string) => `Your wallet holds less $${symbol} than that.`,
    allowance: 'The approval does not cover this amount. Try again to approve it.',
    zero: 'Enter an amount above zero.',
    badRecipient: 'That address cannot receive a private balance.',
    wrongChain: (chain: string) => `Switch your wallet to ${chain} and try again.`,
    network: 'The network did not answer. Try again.',
    unknownRevert: (name: string) => `The chain refuses this (${name}).`,
    failedOnChain: 'The transaction failed on chain.',
    nothingSent: 'Nothing was sent.',
    unchanged: 'Your balances did not change.',
  },

  wallet: {
    title: 'Private balances',
    subtitle: 'Coins with privacy this address has used, and what the chain shows of it.',
    publicNote: 'Everything here is public on chain, except a private balance, which only its owner can show.',
    connect: 'Connect a wallet to see its private balances.',
    empty: 'This address has not used a private balance yet.',
    movedIn: 'Moved in',
    takenOut: 'Taken out',
    privateSends: 'Private sends',
    sendsCount: (sent: number, received: number) => `${sent} sent · ${received} received`,
    publicBalance: 'In the wallet',
    privateBalance: 'Private balance',
    historyTitle: 'Public history',
    historyEmpty: 'Nothing yet.',
    hidden: 'hidden',
    madePublic: 'made public later',
    menu: WALLET_MENU_LABEL,
    showAll: 'Show private balances',
    invalid: 'That is not a valid wallet address.',
  },

  history: {
    keptPrivate: 'Kept private',
    keptPrivateBy: (who: string) => `Moved into this private balance by ${who}`,
    paidFor: (who: string) => `Moved into ${who}’s private balance`,
    tookOut: 'Took out',
    tookOutTo: (who: string) => `Took out to ${who}`,
    takenOutBy: (who: string) => `Taken out to this wallet by ${who}`,
    sent: (who: string) => `Sent privately to ${who}`,
    received: (who: string) => `Received privately from ${who}`,
  },
} as const;
