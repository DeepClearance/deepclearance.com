import advances from "./card-assets/advances.json" with { type: "json" };

const WIDTH = 1200;
const HEIGHT = 630;
const MAX_LINE = 1020;
const encode = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;",
})[c]);
const cleanHeadline = (value) => String(value || "").normalize("NFC").replace(/\p{C}/gu, " ").replace(/\s+/gu, " ").trim();
const measure = (line, size) => [...line].reduce((sum, ch) => sum + (advances[ch] ?? 1), 0) * size;
const trimToFit = (value, size, suffix = "…") => {
  const chars = [...value];
  while (chars.length && measure(chars.join("") + suffix, size) > MAX_LINE) chars.pop();
  return chars.join("").trimEnd() + suffix;
};
function wrap(title, size) {
  const lines = [];
  let line = "";
  for (const word of title.split(" ")) {
    const next = line ? line + " " + word : word;
    if (measure(next, size) <= MAX_LINE) line = next;
    else {
      if (line) lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export function layoutHeadline(input) {
  const title = cleanHeadline(input);
  if (!title) throw new Error("A saved headline is required to generate a Dispatch card.");
  for (const size of [84, 76, 68, 60, 54, 48]) {
    const lines = wrap(title, size);
    if (lines.length <= 4 && size * 1.06 + (lines.length - 1) * Math.round(size * 1.13) <= 296
        && lines.every((line) => measure(line, size) <= MAX_LINE)) return { title, lines, size };
  }
  const size = 48;
  const raw = wrap(title, size);
  const lines = raw.slice(0, 4).map((line, i) => measure(line, size) > MAX_LINE || (i === 3 && raw.length > 4) ? trimToFit(line, size) : line);
  return { title, lines, size };
}

export function dispatchCardSvg(article, lockupBase64) {
  const { title, lines, size } = layoutHeadline(article.title);
  const leading = Math.round(size * 1.13);
  const first = Math.round(365 + size * 0.29 - (lines.length - 1) * leading / 2);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(article.date) ? article.date : "";
  const headline = lines.map((line, i) => `<text x="72" y="${first + i * leading}">${encode(line)}</text>`).join("");
  const art = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#09090B"/><stop offset="1" stop-color="#17171B"/></linearGradient>
    <linearGradient id="steel" x1="1" y1="0" x2="0" y2="1"><stop stop-color="#B0B0BB" stop-opacity=".22"/><stop offset="1" stop-color="#1C1C21" stop-opacity="0"/></linearGradient>
    <linearGradient id="red" x1="0" y1="1" x2="1" y2="0"><stop stop-color="#FF0033" stop-opacity="0"/><stop offset=".68" stop-color="#FF0033" stop-opacity=".36"/><stop offset="1" stop-color="#FF0033" stop-opacity=".92"/></linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <path d="M1200 0V328L762 630H613Z" fill="url(#steel)"/>
  <path d="M1200 120V321L756 630H709Z" fill="#09090B" opacity=".41"/>
  <path d="M788 630L1200 351" stroke="url(#red)" stroke-width="2"/>
  <path d="M820 630L1200 373M851 630L1200 395M883 630L1200 417" stroke="#90909A" stroke-opacity=".13"/>
  <image x="56" y="52" width="295" height="63" xlink:href="data:image/png;base64,${lockupBase64}"/>
  <path d="M72 144H1128" stroke="#9494A1" stroke-opacity=".31"/>
  <path d="M73 173h3l-7 17h-3z" fill="#FF0033"/>
  <text x="84" y="189" font-family="Inter" font-size="18" letter-spacing="2.9" fill="#E3E3E8">DISPATCH</text>
  <g fill="#FFFFFF" font-family="Inter" font-size="${size}">${headline}</g>
  <path d="M72 538H1128" stroke="#9494A1" stroke-opacity=".31"/>
  <text x="72" y="581" font-family="Inter" font-size="17" letter-spacing="2.1" fill="#D4D4DD">DEEPCLEARANCE.COM</text>
  <text x="1128" y="581" text-anchor="end" font-family="Inter" font-size="17" letter-spacing="2.1" fill="#D4D4DD">${date}</text>
  </svg>`;
  return { svg: art, alt: `Deep Clearance Dispatch: ${title}${date ? ` (${date})` : ""}.` };
}

export async function renderDispatchCard(article, { font, lockup, Resvg }) {
  const lockupBase64 = btoa(String.fromCharCode(...new Uint8Array(lockup)));
  const { svg, alt } = dispatchCardSvg(article, lockupBase64);
  const renderer = new Resvg(svg, { font: { fontBuffers: [new Uint8Array(font)], loadSystemFonts: false, defaultFontFamily: "Inter" } });
  let rendered;
  try {
    rendered = renderer.render();
    return { bytes: new Uint8Array(rendered.asPng()), alt };
  } finally {
    rendered?.free();
    renderer.free();
  }
}
