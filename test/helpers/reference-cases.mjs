// Public Testnet channels whose outcomes were checked by hand against finalized chain data.
export const REFERENCE_WALLET = '5GHL7Djr8S2pMuZTkZ6hSnULioTaqCouTUVsZP98E1xZU1o6';

export const REFERENCE_CASES = [
  { name: 'closed-settled-recent', state: 'Closed', block: '757492', outcome: 'CHANNEL_SETTLED_CONFIRMED',
    channelId: '0x9c53dab1227ed20567f9cd8ca2ed14dfeb1fca7bfdab9a75cb0fda5ed5f992f4', address: REFERENCE_WALLET,
    alsoExpect: ['VOUCHER_MINT_CONFIRMED'] },
  { name: 'closed-settled-old', state: 'Closed', block: '502331', outcome: 'CHANNEL_SETTLED_CONFIRMED',
    channelId: '0x8595812e82b27ce684763c3419483756551d425e71b8966f34699ae6b29f929c' },
  { name: 'closed-force-open-expired', state: 'Closed', block: '758221', outcome: 'CHANNEL_FORCE_OPEN_EXPIRED_CONFIRMED',
    channelId: '0x7ea973d1f083277c4514f19e5cdd46a9076630ba0a091207ec0fab1abed3de7d' },
  { name: 'closed-timeout-refund', state: 'Closed', block: '760584', outcome: 'CHANNEL_REFUNDED_CONFIRMED',
    channelId: '0x890375e27018e20a864db55054b0a260b8c045c67900742c69f7c2a6eaf7b309' },
  { name: 'open-past-deadline', state: 'Open', block: null, outcome: 'CHANNEL_STUCK_TIMEOUT_ELIGIBLE',
    channelId: '0x2340568a8e98147f1d517a10126d6c72582429dc0f83e2c0760206136732fa98' },
  { name: 'pending-ack-expired', state: 'PendingAck', block: null, outcome: 'CHANNEL_FORCE_OPEN_EXPIRABLE',
    channelId: '0x5d93148ee2eac1420921387ca837fb5407e600bb956f855ed72171d967573ffb' },
  { name: 'not-found', state: 'Absent', block: null, outcome: 'CHANNEL_NOT_FOUND',
    channelId: '0x' + '00'.repeat(32) },
];

// One model's offers from the official mailbox, priced with the SDK worst-case bound.
export const REFERENCE_OFFERS = { modelFilter: 'qwen/qwen2.5-7b-instruct', budgetFlop: '5', quoteOpen: true,
  promptBytes: 1024, maxTokens: 640 };

// A small census prefix keeps the capture small while exercising paged key reads.
// A pinned block keeps the replayed census reproducible: the same block hash fixes the sampling offset.
export const REFERENCE_CENSUS = { maxRecords: 500, atBlock: 770000n };
