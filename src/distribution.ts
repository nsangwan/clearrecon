import registry from "../server.json";
import { CLEARRECON_MCP_PROTOCOL_VERSION, buildMcpTools } from "./mcp/server";

import { CLEARRECON_CANONICAL_ORIGIN, PRO_CHECKOUT_URL, PACK19_CHECKOUT_URL, mcpUpgrade, wiseInvoiceLinks } from "./pro";
export { CLEARRECON_CANONICAL_ORIGIN, PRO_CHECKOUT_URL, PACK19_CHECKOUT_URL };
export const CLEARRECON_INDEXNOW_KEY = "c1ea44ec0a2027a95f3d8b1e604c2a7f";

export const DIAGNOSTICS = [
  {
    path: "/vendor-statement-reconciliation-tool",
    title: "Free vendor statement reconciliation tool",
    description: "Match a supplier statement to your AP ledger in five passes. Review the Xero sample to see how two payments of $680 and $450 settle one $1,130 remittance.",
    preset: "xero",
  },
  {
    path: "/zoho-books-vendor-reconciliation",
    title: "Zoho Books vendor reconciliation and dispute packets",
    description: "Compare supplier invoices with Bill Number, Bill Date and BCY Total from Zoho Books. Check missing bills and unapplied credits before sending a dispute packet.",
    preset: "zoho",
  },
  {
    path: "/gst-ap-reconciliation-india",
    title: "GST and AP reconciliation for TallyPrime vendor ledgers in India",
    description: "Compare GST-inclusive invoice totals with TallyPrime creditor vouchers. Check purchases in Credit and payments in Debit against the supplier’s Dr/Cr statement. This checks balances only and does not verify GST filings.",
    preset: "tally",
  },
] as const;

export interface SitemapEntry {
  path: string;
  changefreq: "daily" | "weekly" | "monthly";
  priority: string;
  lastmod: string;
}

export const CLEARRECON_SITEMAP_ENTRIES: ReadonlyArray<SitemapEntry> = [
  { path: "/", changefreq: "daily", priority: "1.0", lastmod: "2026-12-13" },
  ...DIAGNOSTICS.map(({ path }) => ({
    path, changefreq: "weekly" as const, priority: "0.95", lastmod: "2026-12-15",
  })),
  { path: "/tally-vendor-reconciliation", changefreq: "weekly", priority: "0.95", lastmod: "2026-12-13" },
  { path: "/xero-supplier-statement-reconciliation", changefreq: "weekly", priority: "0.95", lastmod: "2026-12-13" },
  { path: "/quickbooks-ap-reconciliation", changefreq: "weekly", priority: "0.95", lastmod: "2026-12-13" },
  { path: "/google-sheets-addon", changefreq: "weekly", priority: "0.90", lastmod: "2026-12-13" },
  { path: "/sheets-addon", changefreq: "monthly", priority: "0.75", lastmod: "2026-12-13" },
  { path: "/pricing", changefreq: "weekly", priority: "0.90", lastmod: "2026-12-13" },
  { path: "/support", changefreq: "monthly", priority: "0.70", lastmod: "2026-12-13" },
  { path: "/privacy", changefreq: "monthly", priority: "0.60", lastmod: "2026-12-13" },
  { path: "/terms", changefreq: "monthly", priority: "0.60", lastmod: "2026-12-13" },
  { path: "/llms.txt", changefreq: "weekly", priority: "0.80", lastmod: "2026-12-13" },
];

export function buildClearReconMcpManifest(env: Env) {
  const origin = CLEARRECON_CANONICAL_ORIGIN;
  const polarCheckoutUrl = PRO_CHECKOUT_URL;

  const _meta = { upgrade: mcpUpgrade(env) };
  return {
    _meta,
    schemaVersion: "1.0",
    name: "clearrecon",
    displayName: "ClearRecon — 5-Pass Supplier Statement & AP Reconciliation MCP Server",
    description:
      "Penny-exact integer-cent supplier statement vs Accounts Payable ledger reconciliation engine for TallyPrime (Dr/Cr), Xero (ACCPAY), QuickBooks Online, Zoho Books, and Google Sheets. Returns mathematically proven closing balance equations and categorized AP discrepancies.",
    version: registry.version,
    icons: registry.icons,
    protocolVersion: CLEARRECON_MCP_PROTOCOL_VERSION,
    publisher: {
      name: "PiStack",
      url: "https://pistacks.com",
      supportEmail: "hello@pistacks.com",
    },
    homepage: origin,
    pricingUrl: `${origin}/pricing`,
    llmsTxtUrl: `${origin}/llms.txt`,
    serverCardUrl: `${origin}/.well-known/mcp/server-card.json`,
    transport: {
      type: "streamable-http",
      url: `${origin}/mcp`,
      methods: ["GET", "POST", "OPTIONS"],
      cors: "*",
    },
    endpoints: {
      mcp: `${origin}/mcp`,
      reconcileRest: `${origin}/api/v1/reconcile`,
      extractStatementRest: `${origin}/api/v1/extract-statement`,
      disputesRest: `${origin}/api/v1/disputes`,
      exportCsvRest: `${origin}/api/v1/export-csv`,
    },
    authentication: {
      type: "workspace-header",
      optionalForFreeTier: true,
      bearer: "Authorization: Bearer <Polar license key>",
      entitlement: origin + "/api/v1/entitlement",
      header: "X-Workspace-Id: <your-workspace-id>",
      freeTier: {
        priceUsd: 0,
        signupRequired: false,
        notes:
          "Unlimited built-in ERP demos and 1 free distinct custom statement per workspace across MCP and REST. Reuse X-Workspace-Id for reruns.",
      },
      pack19Tier: {
        name: "ClearRecon Single-Period Pack",
        priceUsd: _meta.upgrade.pack19Usd,
        billingType: "one-time",
        checkoutUrl: PACK19_CHECKOUT_URL,
        notes: _meta.upgrade.pack19Deliverables,
      },
      proTier: {
        name: "ClearRecon Pro",
        priceMonthlyUsd: _meta.upgrade.monthlyUsd,
        checkoutUrl: polarCheckoutUrl,
        notes:
          "Unlimited monthly supplier statement reconciliations, persistent learned vendor write-off rules, shareable supplier dispute packets, and 75,000 monthly Workers AI PDF extraction tokens.",
      },
    },
    capabilities: {
      tools: {
        listChanged: false,
      },
    },
    tools: buildMcpTools(_meta.upgrade),
    clientConfig: {
      mcpServers: {
        clearrecon: {
          type: "http",
          url: `${origin}/mcp`,
        },
      },
    },
  };
}

export function buildClearReconMcpServerCard(env: Env) {
  const origin = CLEARRECON_CANONICAL_ORIGIN;
  const polarCheckoutUrl = PRO_CHECKOUT_URL;

  const _meta = { upgrade: mcpUpgrade(env) };
  return {
    _meta,
    serverInfo: {
      name: registry.name,
      title: registry.title,
      version: registry.version,
      description: registry.description,
      websiteUrl: origin,
      icons: registry.icons,
    },
    mcpEndpoint: `${origin}/mcp`,
    transport: {
      type: "streamable-http",
      endpoint: `${origin}/mcp`,
    },
    capabilities: {
      tools: {
        listChanged: false,
      },
    },
    authentication: {
      type: "none",
      documentation: `${origin}/llms.txt`,
    },
    discovery: {
      mcpManifest: `${origin}/.well-known/mcp.json`,
      serverCard: `${origin}/.well-known/mcp/server-card.json`,
      llmsTxt: `${origin}/llms.txt`,
    },
    pricing: {
      freeTier:
        "Unlimited built-in ERP demos + 1 free distinct custom statement per workspace across MCP and REST",
      pack19Plan: _meta.upgrade.pack19Plan,
      pack19CheckoutUrl: PACK19_CHECKOUT_URL,
      pack19Deliverables: _meta.upgrade.pack19Deliverables,
      checkoutUrl: PACK19_CHECKOUT_URL,
      proPlan: _meta.upgrade.proPlan,
      proCheckoutUrl: polarCheckoutUrl,
      pricingUrl: `${origin}/pricing`,
      ...wiseInvoiceLinks(origin),
    },
    tools: buildMcpTools(_meta.upgrade),
  };
}

export function renderRobotsTxt(): string {
  return [
    "User-agent: *",
    "Allow: /",
    "",
    "User-agent: GPTBot",
    "Allow: /",
    "",
    "User-agent: OAI-SearchBot",
    "Allow: /",
    "",
    "User-agent: ChatGPT-User",
    "Allow: /",
    "",
    "User-agent: PerplexityBot",
    "Allow: /",
    "",
    "User-agent: ClaudeBot",
    "Allow: /",
    "",
    "User-agent: Bingbot",
    "Allow: /",
    "",
    "User-agent: Googlebot",
    "Allow: /",
    "",
    `Sitemap: ${CLEARRECON_CANONICAL_ORIGIN}/sitemap.xml`,
    "",
  ].join("\n");
}

export function renderSitemapXml(): string {
  const items = CLEARRECON_SITEMAP_ENTRIES.map(
    (entry) => `  <url>
    <loc>${CLEARRECON_CANONICAL_ORIGIN}${entry.path}</loc>
    <lastmod>${entry.lastmod}</lastmod>
    <changefreq>${entry.changefreq}</changefreq>
    <priority>${entry.priority}</priority>
  </url>`
  ).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${items}
</urlset>
`;
}

export function renderLlmsTxt(env: Env): string {
  const origin = CLEARRECON_CANONICAL_ORIGIN;
  const upgrade = mcpUpgrade(env);

  return `# ClearRecon

> ClearRecon (${origin}) matches supplier statements against accounts payable ledgers in integer cents. Use the Google Sheets add-on, REST v1 API or Streamable HTTP MCP server.

## Core Capabilities (Zero Floating-Point Drift)

- **5-Pass Integer-Cent Reconciliation Engine:** Converts all monetary inputs (including US/UK commas, European decimals, Indian lakh separators \`₹1,23,456.78\`, accounting parentheses \`($195.00)\`, and Tally \`Cr\`/\`Dr\` suffixes) into signed integer cents before executing:
  1. \`PASS_1_EXACT\`: Canonical normalized invoice reference (\`INV-00842\` == \`Bill #842\` == \`842\`) + exact cent amount + matching payable polarity.
  2. \`PASS_2_REF_DISCREPANCY\`: Exact normalized reference with automatic variance classification (\`SHORT_PAID_BANK_FEE\`, \`FX_RATE_VARIANCE\`, \`TAX_ROUNDING_DIFF\`, \`PARTIAL_PAYMENT\`) and learned vendor write-off rules.
  3. \`PASS_3_FUZZY_REF_DATE\`: Exact cent amount within ±7 days with Damerau-Levenshtein distance \`<= 1\` digit transposition detection (e.g. \`891\` vs \`819\`).
  4. \`PASS_4_SUBSET_SUM_SPLIT\`: Bounded integer subset-sum matching 1 bundled remittance against 2–4 split ERP bill payments (or 1 lump payment against 2–4 invoices) to the exact cent.
  5. \`PASS_5_UNMATCHED_AND_PROOF\`: Categorizes \`MISSING_IN_LEDGER\`, \`DUPLICATE_SUPPLIER_CHARGE\`, \`UNAPPLIED_CREDIT_NOTE\`, and \`PAYMENT_IN_TRANSIT\`, and proves \`unexplainedDiffCents === 0\`.

## ERP-Specific Workflows & Guides

- [Live 5-Pass AP Reconciliation](${origin}/): Paste supplier statement CSV/PDF text and ERP ledger export for instant balance proof.
- [TallyPrime Vendor & Sundry Creditor Reconciliation](${origin}/tally-vendor-reconciliation): Auto-parses Tally \`Purchase (Cr)\`, \`Debit Note (Dr)\`, and \`Payment (Dr)\` vouchers against vendor statements.
${DIAGNOSTICS.map(({ path, title, description }) => `- [${title}](${origin}${path}) — ${description}`).join("\n")}
- [Xero Supplier Statement Reconciliation](${origin}/xero-supplier-statement-reconciliation): Matches Xero \`*ContactName\`, \`ACCPAY\`, \`ACCPAYCREDIT\`, and \`ACCPAYPAYMENT\` exports and generates 1-click vendor dispute packets.
- [QuickBooks Online AP Statement Reconciliation](${origin}/quickbooks-ap-reconciliation): Reconciles QBO \`Bill\`, \`Vendor Credit\`, and \`Bill Payment (Check)\` CSVs and exports missing bills.
- [ClearRecon for Google Sheets Add-on Guide](${origin}/google-sheets-addon): Least-privilege (\`spreadsheets.currentonly\`) sidebar workflow for bookkeepers and CA firms.
- [Pricing & ${upgrade.plan}](${origin}/pricing): Free demo + 1 free custom workspace statement; buy one reconciliation and ERP CSV export at ${upgrade.checkoutUrl} or choose ${upgrade.proPlan} for unlimited statements.

## Streamable HTTP MCP Server for AI Accounting Agents (\`${origin}/mcp\`)

- **MCP Endpoint:** \`${origin}/mcp\` (JSON-RPC 2.0 Streamable HTTP, Protocol \`${CLEARRECON_MCP_PROTOCOL_VERSION}\`)
- **MCP Server Card:** \`${origin}/.well-known/mcp/server-card.json\`
- **MCP Registry Manifest:** \`${origin}/.well-known/mcp.json\`
- **Tools Exposed:**
  1. \`reconcile_vendor_statement\` — Runs the 5-pass integer-cent engine on CSV/TSV strings, unstructured statement text, or typed \`statementLines\` + \`ledgerLines\` arrays across Tally, Xero, QuickBooks Online, Zoho Books, or Generic CSV.
  2. \`summarize_discrepancies\` — Generates an executive AP closing & audit summary with penny-verified Balance Proof equation, action buckets (missing PDFs to request, duplicate charges to reject, unapplied credits, wire fee write-offs, payments in transit), ready-to-send supplier email copy, and ERP import CSV (\`TALLY\`, \`XERO\`, or \`QUICKBOOKS_ONLINE\`).

## Pricing & Upgrade (Polar Checkout & Wise B2B Invoice)

- **${upgrade.pack19Plan} Polar Checkout:** ${upgrade.pack19CheckoutUrl} (${upgrade.pack19Deliverables})
- **${upgrade.proPlan} Polar Checkout:** ${upgrade.proCheckoutUrl}
- **Pricing & Wise B2B Invoice Request Page:** ${origin}/pricing#upgrade-pro (supports USD, EUR, GBP, CAD)
- **Live Pricing Config API:** \`GET ${origin}/api/v1/config\`
- **Wise B2B Invoice API:** \`POST ${origin}/api/v1/lead\`

- ${upgrade.access}
- ${upgrade.recovery}

### Claude Desktop / Cursor MCP Configuration
\`\`\`json
{
  "mcpServers": {
    "clearrecon": {
      "type": "http",
      "url": "${origin}/mcp"
    }
  }
}
\`\`\`

## REST v1 API Endpoints

- \`POST ${origin}/api/v1/reconcile\` — 5-pass reconciliation + SQLite Durable Object session persistence.
- \`POST ${origin}/api/v1/extract-statement\` — Unstructured supplier PDF / email statement text extractor with closing-balance verification.
- \`POST ${origin}/api/v1/disputes\` — Create a cryptographically tokenized read-only supplier dispute & missing-PDF request link (\`${origin}/dispute/:shareToken\`).
- \`POST ${origin}/api/v1/export-csv\` — Export missing bills & variance adjustments formatted for \`XERO\`, \`QUICKBOOKS_ONLINE\`, or \`TALLY\`.
- \`POST ${origin}/api/v1/chat\` — Natural-language assistant to persist per-vendor wire-fee write-off & cutoff rules.

## Publisher & Legal

- **Publisher:** PiStack (\`hello@pistacks.com\`)
- **Privacy Policy:** ${origin}/privacy
- **Terms of Service:** ${origin}/terms
`;
}
