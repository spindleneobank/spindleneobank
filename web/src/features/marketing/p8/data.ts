// Generated from the old rendered pages (parity P8). Verbatim except approved rows of docs/plan/parity-text-exceptions.md. Kept page-local, outside content/, so the content copy-rule scans do not see the old wording.
export type ArchComponent = {
  slug: string;
  icon: string;
  title: string;
  lead: string;
  indexLead: string;
  dataFlow: string;
  boundary: string;
  fits: string;
  lifecycle: string;
  category: string;
  records: string;
  flow: string;
  /** Optional external link shown under the facts, e.g. the public repository. */
  link?: { href: string; label: string };
};

export const ARCH_COMPONENTS: ArchComponent[] = [
  {
    slug: 'node-registry',
    icon: 'registry',
    title: 'Node registry',
    lead: 'The node registry links node keys, GPU class and owner wallet on Elysium.',
    indexLead: 'The node registry links node keys, GPU class and owner wallet on Elysium.',
    dataFlow:
      'A node registers a key hash, GPU class, confidential-compute capability and attestation reference. The owner is a wallet address. Linking an ERC-8004 identity is optional and is off on Elysium for now.',
    boundary:
      'Reputation supports routing and accountability; staking is not deployed. Registration is not a guarantee of work, utilization or earnings.',
    fits: 'The Docker node agent benchmarks hardware and builds the registration request for the owner’s wallet.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Registry',
    records: 'Live on Elysium',
    flow: 'Specification',
  },
  {
    slug: 'api-gateway',
    icon: 'gateway',
    title: 'API gateway',
    lead: 'An OpenAI-compatible gateway accepts chat, embedding and image requests.',
    indexLead: 'An OpenAI-compatible gateway accepts chat, embedding and image requests.',
    dataFlow:
      'The API design supports chat completions, embeddings and images. Builders select the compute lane and use a USDC API balance or per-call x402 payment design.',
    boundary:
      'Sealed requests use the eligible confidential stack. Open-lane prompts are not private from the operator.',
    fits: 'Select the compute lane with the X-Spindle-Lane header. The gateway then routes the request to scheduling.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'API gateway',
    records: 'Live on Elysium',
    flow: 'Specification',
  },
  {
    slug: 'receipt-ledger',
    icon: 'ledger',
    title: 'Receipt ledger',
    lead: 'Verified work is recorded as USDC earning events before an hourly root is built.',
    indexLead: 'Verified work is recorded as USDC earning events before an hourly root is built.',
    dataFlow:
      'Signed receipts feed metering, which applies the rate card to verified work. The resulting USDC earning events link an owner, node and job to the cumulative entitlement used for claims.',
    boundary:
      'Receipts evidence work execution and metering; they do not prove that an AI output was correct. The ledger is a component of the specification, not a live balance on this page.',
    fits: 'A verified receipt enters metering. The epoch builder gathers cumulative earnings and publishes the hourly Merkle root.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Work ledger',
    records: 'Live on Elysium',
    flow: 'Specification',
  },
  {
    slug: 'scheduler',
    icon: 'scheduler',
    title: 'Scheduler',
    lead: 'The scheduler matches accepted AI jobs to suitable nodes in the intended compute lane.',
    indexLead: 'The scheduler matches accepted AI jobs to suitable nodes in the intended compute lane.',
    dataFlow:
      'Routing uses compute lane, VRAM fit, latency and reputation. The same scheduler design connects buyer demand to open-lane GPU supply; sealed-lane supply is in testing.',
    boundary:
      'Open-lane jobs must be non-sensitive. Sealed-lane work requires the eligible confidential-compute stack and attestation.',
    fits: 'A request arrives through the gateway. The scheduler checks its lane and requirements before assigning a suitable node.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Job routing',
    records: 'Live on Elysium',
    flow: 'Specification',
  },
  {
    slug: 'node-benchmark',
    icon: 'benchmark',
    title: 'Node benchmark',
    lead: 'The agent checks GPU class, available VRAM and confidential-compute capability.',
    indexLead: 'The agent checks GPU class, available VRAM and confidential-compute capability.',
    dataFlow:
      'Onboarding benchmarks the hardware and detects confidential-compute capability. Periodic benchmark and VRAM probes compare the node with its claimed GPU class.',
    boundary:
      'Consumer GPUs are not confidential. Only eligible attested hardware can serve sealed-lane jobs (in testing).',
    fits: 'Install the Docker agent on suitable hardware. Benchmark results help register the node and choose its compute lane.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Node hardware',
    records: 'Live on Elysium',
    flow: 'Specification',
  },
  {
    slug: 'claim-service',
    icon: 'claim',
    title: 'Claim service',
    lead: 'The claim service builds USDC claims; Stock Token and card steps are separate.',
    indexLead: 'The claim service builds USDC claims; Stock Token and card steps are separate.',
    dataFlow:
      'A shared cumulative entitlement supports all payout routes. The service builds a claim request and presents the route-specific quote, fees or delivery conditions before the owner signs.',
    boundary:
      'Card program terms and Stock Token eligibility govern their routes. Provider earnings depend on buyer demand and verified completed work.',
    fits: 'Choose a payout route and inspect its conditions in the intended dashboard flow. This preview does not send a transaction.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Registry',
    records: 'Live on Elysium',
    flow: 'Specification',
  },
  {
    slug: 'source-code',
    icon: 'github',
    title: 'GitHub',
    lead: 'The source is public on GitHub under the MIT license: backend, contracts, node agent and web app.',
    indexLead:
      'The source is public on GitHub under the MIT license: backend, contracts, node agent and web app.',
    dataFlow:
      'The public GitHub repository holds the API, the contracts deployed on Elysium, the node agent and this website. The deployed contracts were built from public commit 5bc065f.',
    boundary: 'This website does not connect to your GitHub account, read repositories or create issues.',
    fits: 'Read the code, check the deployed contracts with the repository’s verify script, and report security issues privately through GitHub.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Developer tools',
    records: 'Public, MIT license',
    flow: 'Source code',
    link: { href: 'https://github.com/spindleneobank/spindleneobank', label: 'View on GitHub' },
  },
  {
    slug: 'epoch-builder',
    icon: 'merkle',
    title: 'Epoch builder',
    lead: 'Cumulative earnings are grouped into an hourly Merkle tree and posted on-chain.',
    indexLead: 'Cumulative earnings are grouped into an hourly Merkle tree and posted on-chain.',
    dataFlow:
      'The epoch builder gathers cumulative USDC earnings by owner, builds the Merkle tree and publishes its root on Elysium. The proof supports the provider’s next claim.',
    boundary:
      'The contract design checks funding before accepting an epoch root. A shared claimed balance spans all payout routes.',
    fits: 'Verified work enters the ledger. Hourly epochs turn that cumulative record into a root and a retrievable proof.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Epoch records',
    records: 'Live on Elysium',
    flow: 'Specification',
  },
  {
    slug: 'attest-verifier',
    icon: 'attestation',
    title: 'Attest verifier',
    lead: 'Attestation checks the eligible environment, GPU evidence and measured model stack.',
    indexLead: 'Attestation checks the eligible environment, GPU evidence and measured model stack.',
    dataFlow:
      'The verifier checks the TDX quote, GPU evidence and allowlisted image or model measurements for sealed-lane nodes (in testing). The design requires fresh attestation for private jobs.',
    boundary:
      'Attestation is a defined execution boundary. The specification discloses absent TDISP binding and physical attacks outside its scope.',
    fits: 'Eligible confidential nodes attach environment and GPU evidence to the sealed job’s work record.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Attestation',
    records: 'Spec preview',
    flow: 'Specification',
  },
  {
    slug: 'receipt-verifier',
    icon: 'receipt-verifier',
    title: 'Receipt verifier',
    lead: 'Signed job records are checked against node identity, billing and measured work.',
    indexLead: 'Signed job records are checked against node identity, billing and measured work.',
    dataFlow:
      'The receipt verifier checks the COSE signature and the job-to-billing match. Measured token counts are compared with the gateway before metering records USDC earnings.',
    boundary:
      'A valid work receipt does not guarantee that an AI answer is correct. Canary jobs add a separate check in the design.',
    fits: 'A completed node job emits a receipt. The verifier checks it before the record reaches metering and epoch building.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Developer tools',
    records: 'Live on Elysium',
    flow: 'Specification',
  },
  {
    slug: 'card-adapter',
    icon: 'card-adapter',
    title: 'Card adapter',
    lead: 'The card adapter connects a signed claim to the third-party virtual card program.',
    indexLead: 'The card adapter connects a signed claim to the third-party virtual card program.',
    dataFlow:
      'The card step spends claimed USDC on-chain before issuance. An idempotent claim ID ties the provider request to delivery, and the design returns USDC entitlement after issuance failure.',
    boundary:
      'Card regions, limits and any verification requirements belong to the third-party program, which can limit or pause availability.',
    fits: 'The owner chooses a card route, signs the request and follows the intended in-app delivery status.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Card routing',
    records: 'Live on Elysium',
    flow: 'Specification',
  },
  {
    slug: 'stock-list',
    icon: 'database',
    title: 'Canonical registry',
    lead: 'Stock claims use the canonical registry to check the selected Stock Token.',
    indexLead: 'Stock claims use the canonical registry to check the selected Stock Token.',
    dataFlow:
      'The stock route checks whether the selected token is canonical before a swap can execute. A quote presents price and impact, with a minimum-output value in the signed claim.',
    boundary:
      'Stock Tokens have issuer-defined eligibility and no shareholder rights. Available liquidity can limit the route or suggest a smaller claim.',
    fits: 'Choose a Robinhood stock token, review the quote and impact, then sign only if the proposed route is suitable.',
    lifecycle:
      'The same cumulative claimed balance prevents consuming one entitlement again through a different route.',
    category: 'Epoch records',
    records: 'Live on Elysium',
    flow: 'Specification',
  },
];

export type LegalDoc = {
  pill: string;
  title: string;
  date: string;
  sections: { heading: string; body: string; html?: string }[];
};

export const LEGAL_DOCS: Record<string, LegalDoc> = {
  'privacy-policy': {
    pill: 'Interim notice',
    title: 'Privacy Policy',
    date: 'Interim notice • December 3, 2026',
    sections: [
      {
        heading: 'Information in the design',
        body: 'The Spindle specification describes node keys, GPU capability, signed work receipts, earnings records and claim status. This website uses illustrative interface records to explain that design. Unless you connect a wallet to the dashboard, it does not display a personal account, earnings ledger or payout history.',
      },
      {
        heading: 'Site interactions',
        body: 'Interactions on the marketing pages explain the product flow. A complete data inventory, analytics policy and retention schedule for the live service have not been published yet; they will be stated in the full privacy policy.',
      },
      {
        heading: 'Your choices',
        body: 'You can explore the marketing pages without registering a node or submitting a transaction. Community channels are on Telegram and X. Browser controls can manage local site storage and embedded media behavior.',
      },
      {
        heading: 'Compute privacy boundaries',
        body: 'The sealed lane (in testing) is designed for confidential GPUs and attested execution, with encrypted prompts inside a defined TDX environment. The open lane is not private from the operator. Attestation has disclosed limits, and receipts evidence execution rather than output correctness.',
      },
      {
        heading: 'Third-party payout programs',
        body: 'The payout design includes a third-party virtual card program and Robinhood stock tokens. Their availability, regions, eligibility and program conditions apply independently of this website. No affiliation or completed production integration is implied.',
      },
      {
        heading: 'Future policy publication',
        body: 'A finalized privacy policy must describe the live service, its data practices and the applicable rights process. This page is an interim notice based on technical design material, not a claim that those arrangements are complete.',
      },
      {
        heading: 'View verification',
        body: 'Spindle community channels are Telegram and X',
        html: 'Spindle community channels are <a href="https://t.me/spindleneobank" target="_blank" rel="noopener noreferrer">Telegram</a> and <a href="https://x.com/spindleneobank" target="_blank" rel="noopener noreferrer">X</a>',
      },
    ],
  },
  'cookie-policy': {
    pill: 'Interim notice',
    title: 'Cookie Policy',
    date: 'Interim notice • December 3, 2026',
    sections: [
      {
        heading: 'About this site',
        body: 'This website presents Spindle’s design, illustrative interface and branded media, and hosts the live dashboard. A complete cookie policy has not been published yet; this interim notice describes what the site does today.',
      },
      {
        heading: 'Current website features',
        body: 'The marketing pages include navigation, animation and local interface controls. Community links open Spindle’s Telegram, X and GitHub pages, which have their own terms and privacy policies. The dashboard uses a session cookie after you sign in with a wallet.',
      },
      {
        heading: 'Site storage',
        body: 'Cookie and storage behavior can depend on the website host and embedded media. This notice does not assert a completed analytics or consent implementation. Review the site’s current browser storage controls.',
      },
      {
        heading: 'Browser controls',
        body: 'You can manage cookies and local site storage through your browser settings. These controls may affect saved interface preferences and the behavior of hosted or embedded media.',
      },
      {
        heading: 'Third-party media',
        body: 'External hosts and media providers may have their own policies. A complete production inventory of services and storage behavior is not established by the Spindle technical specification.',
      },
      {
        heading: 'Future policy publication',
        body: 'Cookie practices and consent controls must reflect the live site. A finalized policy will replace this interim notice.',
      },
    ],
  },
  'terms-conditions': {
    pill: 'Interim terms notice',
    title: 'Terms & Conditions',
    date: 'Interim notice • December 3, 2026',
    sections: [
      {
        heading: 'About this site and service',
        body: 'Spindle is an early product, live on Elysium mainnet. The dashboard and the public API are live: wallet sign-in, USDC API payments (including per-call x402), node registration and claims run on-chain, and you approve each transaction in your wallet. The marketing pages explain the design and contain illustrative demonstrations that never sign or send anything.',
      },
      {
        heading: 'Illustrative demonstrations',
        body: 'You can browse the explanatory pages and interact with local interface demonstrations, including the sample dashboard. They use example data and do not create an account, sign a message or submit a transaction. Wallet signatures and transactions happen only in the dashboard, after you connect a wallet and approve them.',
      },
      {
        heading: 'Wallets and nodes',
        body: 'The product uses node keys and wallet signatures. Wallet signatures, node registration and claim or funding transactions belong to the dashboard and the node agent, and you approve each one in your wallet. The illustrative controls on the marketing pages never perform them.',
      },
      {
        heading: 'Early product',
        body: 'Spindle is early and may change. The contracts and code have had internal reviews only, with no outside audit. The availability of a particular compute lane or payout step depends on implementation, eligible hardware, liquidity and third-party program conditions. The sealed lane is in testing and staking is not deployed.',
      },
      {
        heading: 'Known design limits',
        body: 'Earnings depend on buyer demand and verified completed work. Open-lane compute is not confidential. Stock Tokens have issuer eligibility conditions and no shareholder rights. Card regions, limits and verification requirements are set by their program.',
      },
      {
        heading: 'Service terms',
        body: 'Full service terms for the dashboard and API have not been published yet. This interim notice explains the product and its limits; it does not promise availability, uptime or earnings.',
      },
    ],
  },
};
