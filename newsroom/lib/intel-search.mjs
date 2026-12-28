const MCP_URL = "https://mcp.deepclearance.com/mcp";

function queryFor(article) {
  const parts = [article?.title, ...(article?.sources || []).map((source) => source.title)];
  return parts.filter(Boolean).join(" ").slice(0, 300);
}

function hasRelated(payload) {
  const result = payload?.result;
  const structured = result?.structuredContent || result;
  const cites = structured?.cites || structured?.results || [];
  if (Array.isArray(cites) && cites.length) return true;
  const text = Array.isArray(result?.content)
    ? result.content.map((part) => part?.text || "").join("\n")
    : "";
  return /"cites"\s*:\s*\[\s*\{/.test(text);
}

export async function indexHoldsRelated(env, article) {
  const key = String(env.INTEL_MCP_KEY || "").trim();
  if (!key) return false;
  const query = queryFor(article);
  if (!query) return false;
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search", arguments: { query } },
    }),
  });
  if (!response.ok) return false;
  const payload = await response.json().catch(() => ({}));
  return hasRelated(payload);
}
