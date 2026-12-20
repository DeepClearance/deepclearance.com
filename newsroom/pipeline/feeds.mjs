// Minimal RSS 2.0 / RSS 1.0 (RDF) / Atom reader (plus USASpending sole-source JSON feed) for the
// Worker runtime (no DOM parser there).
const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decode(text) {
  return String(text ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, code) => code[0] === "#"
      ? String.fromCodePoint(code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1)))
      : entities[code.toLowerCase()] ?? all)
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function tag(block, names) {
  for (const name of names) {
    const match = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
    if (match) return decode(match[1]);
  }
  return "";
}

export function parseFeed(xml, maxItems = 25) {
  const blocks = [...String(xml).matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].slice(0, maxItems);
  return blocks.map(([, , block]) => {
    const atomLink = block.match(/<link[^>]*href="([^"]+)"[^>]*\/?>/i)?.[1];
    const link = tag(block, ["link"]) || atomLink || tag(block, ["guid", "id"]);
    const when = tag(block, ["pubDate", "dc:date", "published", "updated"]);
    const parsed = when ? new Date(when) : null;
    return {
      title: tag(block, ["title"]),
      url: decode(link),
      summary: tag(block, ["description", "summary", "content"]).slice(0, 1000),
      publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null,
    };
  }).filter((item) => item.title && /^https?:\/\//.test(item.url));
}

function formatUsd(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (num >= 1e9) return `$${(num / 1e9).toFixed(2).replace(/\.00$/, "")}B`;
  if (num >= 1e6) return `$${(num / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  return `$${Math.round(num).toLocaleString("en-US")}`;
}

export function parseUsaspendingAwards(payload, maxItems = 15) {
  const rows = Array.isArray(payload?.results) ? payload.results.slice(0, maxItems) : [];
  return rows.map((row) => {
    const id = String(row.generated_internal_id || "").trim();
    const recipient = String(row["Recipient Name"] || "").trim();
    const agency = String(row["Awarding Agency"] || "").trim();
    const amount = formatUsd(row["Award Amount"]);
    const desc = String(row["Description"] || "").replace(/\s+/g, " ").trim();
    const start = String(row["Start Date"] || "").trim();
    const parsed = start ? new Date(start) : null;
    if (!id || !recipient) return null;
    const title = [
      agency || "Federal agency",
      amount ? `awards ${amount} sole-source contract to` : "awards sole-source contract to",
      recipient,
    ].join(" ");
    const summary = [
      row["Award ID"] ? `Award ${row["Award ID"]}` : "",
      amount ? `Obligation ${amount} (sole-source / not competed)` : "Sole-source / not competed",
      desc,
    ].filter(Boolean).join(" — ").slice(0, 1000);
    return {
      title,
      url: `https://www.usaspending.gov/award/${encodeURIComponent(id)}`,
      summary,
      publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null,
    };
  }).filter(Boolean);
}

export async function fetchFeed(source, now = () => new Date()) {
  if (source.format === "usaspending-sole-source") {
    const endDate = now().toISOString().slice(0, 10);
    const startDate = new Date(now().getTime() - 30 * 86400_000).toISOString().slice(0, 10);
    const response = await fetch(source.url, {
      method: "POST",
      headers: {
        "user-agent": "DeepClearance-Newsroom/1.0 (+https://deepclearance.com)",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        fields: ["Award ID", "Recipient Name", "Award Amount", "Awarding Agency", "Description", "Start Date", "generated_internal_id"],
        filters: {
          award_type_codes: ["A", "B", "C", "D"],
          extent_competed_type_codes: ["C", "G"],
          time_period: [{ start_date: startDate, end_date: endDate }],
          award_amounts: [{ lower_bound: Number(source.minAmount) || 10_000_000 }],
        },
        limit: source.maxItems || 15,
        sort: "Start Date",
        order: "desc",
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`${source.id} returned ${response.status}`);
    return parseUsaspendingAwards(await response.json(), source.maxItems || 15);
  }
  const response = await fetch(source.url, {
    headers: { "user-agent": "DeepClearance-Newsroom/1.0 (+https://deepclearance.com)", accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`${source.id} returned ${response.status}`);
  return parseFeed(await response.text(), source.maxItems || 25);
}
