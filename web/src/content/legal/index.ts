export type LegalDoc = {
  slug: 'privacy-policy' | 'cookie-policy' | 'terms-conditions';
  title: string;
  eyebrow: string;
  date: string;
  /** Sections flagged for legal review before the full terms are published. */
  review: boolean;
  sections: { heading: string; body: string }[];
};

const DATE = 'Interim notice • December 3, 2026';

export const LEGAL: LegalDoc[] = [
  {
    slug: 'privacy-policy',
    title: 'Privacy Policy',
    eyebrow: 'Interim notice',
    date: DATE,
    review: true,
    sections: [
      {
        heading: 'Information in the design',
        body: 'The Spindle design describes node keys, GPU capability, signed work receipts, earnings records and claim status. This website uses illustrative interface records to explain that design. Unless you connect a wallet to the dashboard, it does not display a personal account, earnings ledger or payout history.',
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
        body: 'The sealed lane is designed for eligible confidential GPUs and attested execution, with encrypted prompts inside a defined TDX environment, and is in testing. The open lane is not private from the operator. Attestation has disclosed limits, and receipts evidence execution rather than output correctness.',
      },
      {
        heading: 'Third-party payout programs',
        body: 'The payout design includes a third-party card program and stock tokens. Their availability, regions, eligibility and program conditions apply independently of this website. No endorsement or completed production integration is implied.',
      },
      {
        heading: 'Future policy publication',
        body: 'A finalized privacy policy must describe the live service, its data practices and the applicable rights process. This page is an interim notice based on technical design material, not a claim that those arrangements are complete.',
      },
    ],
  },
  {
    slug: 'cookie-policy',
    title: 'Cookie Policy',
    eyebrow: 'Interim notice',
    date: DATE,
    review: true,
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
        body: 'External hosts and media providers may have their own policies. A complete production inventory of services and storage behavior is not established by the Spindle technical documents.',
      },
      {
        heading: 'Future policy publication',
        body: 'Cookie practices and consent controls must reflect the live site. A finalized policy will replace this interim notice.',
      },
    ],
  },
  {
    slug: 'terms-conditions',
    title: 'Terms & Conditions',
    eyebrow: 'Interim terms notice',
    date: DATE,
    review: true,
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
        body: 'Earnings depend on buyer demand and verified completed work. Open-lane compute is not confidential. Stock tokens have issuer eligibility conditions and no shareholder rights. Card regions, limits and verification requirements are set by the card program.',
      },
      {
        heading: 'Service terms',
        body: 'Full service terms for the dashboard and API have not been published yet. This interim notice explains the product and its limits; it does not promise availability, uptime or earnings.',
      },
    ],
  },
];

export const LEGAL_BY_SLUG = Object.fromEntries(LEGAL.map((d) => [d.slug, d]));
