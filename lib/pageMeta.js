export const SITE_ORIGIN = "https://deepclearance.com";
export const SITE_NAME = "Deep Clearance";
export const DEFAULT_TITLE = "Deep Clearance";
export const DEFAULT_DESCRIPTION =
  "Institutional intelligence from public documents. 2,130,079 passages from company files, courts, and released government files, each returned with its source. Pay with Lightning. Search in the Research Desk or over MCP.";
export const OG_IMAGE = `${SITE_ORIGIN}/assets/og.png`;
export const ORG_LOGO = `${SITE_ORIGIN}/assets/logo.png`;

const PAGES = {
  "/": {
    title: "Deep Clearance · Primary-source research on institutional power",
    description:
      "Deep Clearance. Understand the system. Challenge the narrative. Primary-source research on institutional power. Every answer comes with the source attached.",
  },
  "/about": {
    title: "About · Deep Clearance",
    description:
      "Deep Clearance equips independent thinkers with the evidence to understand the institutions, incentives, and decisions shaping our economic and political world.",
  },
  "/docs": {
    title: "Research Desk and MCP · Deep Clearance",
    description:
      "Sign in with email, GitHub, or Nostr, pay with Lightning, then open the Research Desk or connect MCP. A call without a paid key fails.",
  },
  "/methodology": {
    title: "Evidence standards · Deep Clearance",
    description:
      "How Deep Clearance separates documentation from inference. S1 to S4 is what a passage can support. T1 to T4 is how far the writeup goes.",
  },
  "/pricing": {
    title: "Plans and pricing · Deep Clearance",
    description:
      "Trial is 15,000 sats for 7 days and 50 queries a day. Researcher is 250 a day. Control is 500. Same index on every plan. Pay with Lightning.",
  },
  "/subscribe": {
    title: "Lightning checkout · Deep Clearance",
    description:
      "Sign in with email, GitHub, or Nostr and pay a Lightning invoice. The key lands on that login. An upgrade keeps the same key.",
  },
  "/account": {
    title: "Account · Deep Clearance",
    description: "Sign in, manage your plan, and copy connector fields.",
    robots: "noindex, follow",
  },
  "/desk": {
    title: "Research Desk · Deep Clearance",
    description:
      "Search the Deep Clearance index after a paid login. The raw key stays off this page.",
    robots: "noindex, follow",
  },
  "/samples": {
    title: "Sample cards · Deep Clearance",
    description:
      "Four frozen public cards. They print no unpublished index excerpt and they do not search.",
  },
  "/terms": {
    title: "Terms · Deep Clearance",
    description:
      "Institutional intelligence from public documents. Lightning payment, key handling, and the daily query cap.",
  },
  "/privacy": {
    title: "Privacy · Deep Clearance",
    description:
      "What Deep Clearance stores on a login. An email, GitHub, or Nostr identifier, a hashed key, the plan, query counts, and Lightning invoices. Account data is not sold.",
  },
  "/security": {
    title: "Security · Deep Clearance",
    description:
      "Paid keys only. Search returns stored passages and does not fetch the live web. Classified material is outside the index.",
  },
  "/third-party": {
    title: "Third-party services · Deep Clearance",
    description:
      "Email, GitHub, Nostr, OpenNode, Cloudflare, and Resend. What each one sees when you use Deep Clearance.",
  },
  "/dispatches": {
    title: "Deep Clearance Dispatch",
    description: "New documents and what they change.",
  },
  "/support": {
    title: "Help and contact",
    description:
      "Billing, keys, and checkout. Write support@deepclearance.com or use the form.",
  },
};

export function pageMeta(pathname, dispatch) {
  const path = (pathname || "/").replace(/\/$/, "") || "/";
  const page = dispatch ? {
    title: `${dispatch.title} · Deep Clearance`,
    description: dispatch.summary,
  } : PAGES[path] || {
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
  };
  const url = path === "/" ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}${path}/`;
  return { ...page, url, path };
}
