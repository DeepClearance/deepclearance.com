import advances from "./card-assets/advances.json" with { type: "json" };

const WIDTH = 1200;
const HEIGHT = 630;
const MAX_LINE = 680;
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
  for (const size of [69, 62, 56, 49, 44, 39]) {
    const lines = wrap(title, size);
    if (lines.length <= 4 && size * 1.06 + (lines.length - 1) * Math.round(size * 1.13) <= 237
        && lines.every((line) => measure(line, size) <= MAX_LINE)) return { title, lines, size };
  }
  const size = 39;
  const raw = wrap(title, size);
  const lines = raw.slice(0, 4).map((line, i) => measure(line, size) > MAX_LINE || (i === 3 && raw.length > 4) ? trimToFit(line, size) : line);
  return { title, lines, size };
}

// Original Dispatch visual language: steel split, bright red seam and halftone wave.
// The right-hand area is either approved story artwork or decorative source geometry.
const seam = "M-8 576 C150 508 244 509 365 507 S588 466 728 482 931 425 1208 295";

function wave() {
  const dots = [];
  for (let row = 0; row < 17; row++) {
    for (let col = 0; col < 106; col++) {
      const x = col * 11.7 + (row % 2) * 4.4 - 8;
      const y = 563 - 103 * (x / 1200) + 17 * Math.sin(x / 80 + row * .29)
        + 13 * Math.cos(x / 143 - row * .25) + row * 8.2;
      if (y < 417 || y > 637) continue;
      const intensity = (1 - row / 19) * (.66 + .31 * Math.sin(col * .2 + row * .4) ** 2);
      dots.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(1.12 + row * .014).toFixed(2)}" opacity="${intensity.toFixed(2)}"/>`);
    }
  }
  return dots.join("");
}
const waveform = wave();

function displayDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const date = new Date(value + "T12:00:00Z");
  return Number.isFinite(+date) ? new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC", day: "numeric", month: "long", year: "numeric",
  }).format(date).toUpperCase() : "";
}

function creditLabel(article) {
  const source = article.sources?.find(source => {
    try { return /^https?:$/.test(new URL(source.url).protocol); } catch { return false; }
  });
  if (!source) return "";
  const title = cleanHeadline(source.title).split(" · ")[0];
  return title || new URL(source.url).hostname.replace(/^www\./, "");
}

export function dispatchCardSvg(article, lockupBase64, artwork = null) {
  const { title, lines, size } = layoutHeadline(article.title);
  const leading = Math.round(size * 1.08);
  const first = Math.round(192 + size * .8);
  const dateY = first + (lines.length - 1) * leading + 45;
  const date = displayDate(article.date);
  const source = creditLabel(article);
  const visualLabel = artwork ? artwork.kind === "photo" ? "PHOTO" : "ILLUSTRATION" : "";
  const visualCredit = artwork ? cleanHeadline(artwork.credit).slice(0, 85) : "";
  const creditOnCard = [...visualCredit];
  const maxCreditWidth = 390;
  while (creditOnCard.length && measure(visualLabel + " · " + creditOnCard.join(""), 15) > maxCreditWidth) creditOnCard.pop();
  const visibleCredit = creditOnCard.join("").trimEnd() + (creditOnCard.length < [...visualCredit].length ? "…" : "");
  const headline = lines.map((line, i) => `<text x="74" y="${first + i * leading}">${encode(line)}</text>`).join("");
  const right = artwork
    ? `<image x="718" y="0" width="482" height="422" preserveAspectRatio="xMidYMid slice" clip-path="url(#inset)" xlink:href="${artwork.dataUrl}"/><path d="M718 0H1200V422H718Z" fill="url(#imageFade)"/>`
    : `<g opacity=".34" transform="translate(905 120) rotate(-12)">
        <rect x="27" y="-3" width="133" height="177" rx="4" fill="#161619" stroke="#767681"/>
        <rect x="9" y="12" width="133" height="177" rx="4" fill="#18181C" stroke="#93939B"/>
        <rect x="-10" y="28" width="133" height="177" rx="4" fill="#1E1E23" stroke="#9696A0"/>
        <path d="M10 57H49M10 81H105M10 104H105M10 128H90M10 152H106M10 175H70" stroke="#B1B1BC" stroke-width="3"/>
        <path d="M10 57H49" stroke="#FF0033" stroke-width="4"/>
      </g>`;
  const art = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="steel" x1="1" y1="0" x2=".13" y2="1"><stop stop-color="#A7A7AE" stop-opacity=".16"/><stop offset=".54" stop-color="#E9E9EF" stop-opacity=".36"/><stop offset="1" stop-color="#0C0C10" stop-opacity="0"/></linearGradient>
    <radialGradient id="sheen"><stop stop-color="#FFFFFF" stop-opacity=".72"/><stop offset="1" stop-color="#B9B9C4" stop-opacity="0"/></radialGradient>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#0A0A0C" stop-opacity="0"/><stop offset="1" stop-color="#0A0A0C" stop-opacity=".97"/></linearGradient>
    <linearGradient id="imageFade" x1="0" y1="0" x2="1" y2="0"><stop stop-color="#0A0A0C" stop-opacity=".8"/><stop offset=".42" stop-color="#0A0A0C" stop-opacity=".22"/><stop offset="1" stop-color="#0A0A0C" stop-opacity=".12"/></linearGradient>
    <clipPath id="inset"><path d="M964 0H1200V335L718 418V275Z"/></clipPath>
    <filter id="blur"><feGaussianBlur stdDeviation="8"/></filter>
  </defs>
  <rect width="1200" height="630" fill="#0A0A0C"/>
  ${right}
  <path d="M958 0H1101L615 460 575 475Z" fill="url(#steel)"/>
  <ellipse cx="841" cy="162" rx="203" ry="19" fill="url(#sheen)" transform="rotate(-48 841 162)"/>
  <path d="M958 0L615 460" stroke="#F7F7FF" stroke-opacity=".16"/>
  <g fill="#F1F0FA">${waveform}</g>
  <rect y="515" width="1200" height="115" fill="url(#fade)"/>
  <path d="${seam}" fill="none" stroke="#FF0033" stroke-width="17" stroke-opacity=".78" filter="url(#blur)"/>
  <path d="${seam}" fill="none" stroke="#FF0033" stroke-width="3.5"/>
  <path d="${seam}" fill="none" stroke="#FFF1F5" stroke-width="1.15" stroke-opacity=".9"/>
  <image x="51" y="37" width="424" height="90" xlink:href="data:image/png;base64,${lockupBase64}"/>
  <text x="74" y="177" font-family="Inter" font-size="27" letter-spacing="1.6" fill="#FF0033">DISPATCH</text>
  <g fill="#FFFFFF" font-family="Inter" font-size="${size}">${headline}</g>
  ${date ? `<text x="75" y="${dateY}" font-family="Inter" font-size="19" letter-spacing="1.5" fill="#F2F2F6">${date}</text>` : ""}
  ${source ? `<text x="73" y="597" font-family="Inter" font-size="17" letter-spacing=".65" fill="#F6F6FC">SOURCE: ${encode(source.toUpperCase().slice(0, 70))}</text>` : ""}
  ${visualLabel ? `<text x="1157" y="452" text-anchor="end" font-family="Inter" font-size="15" letter-spacing=".32" fill="#FFF5F7">${visualLabel} · ${encode(visibleCredit)}</text>` : ""}
  </svg>`;
  const visualAlt = artwork ? ` ${artwork.kind === "photo" ? "Photo" : "Illustration"}: ${artwork.description}. Credit: ${visualCredit}.` : "";
  return { svg: art, alt: `Deep Clearance Dispatch: ${title}.${source ? ` Source: ${source}.` : ""}${visualAlt}`.slice(0, 500) };
}

function base64(bytes) {
  let string = "";
  for (let i = 0; i < bytes.length; i += 8192) string += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(string);
}

export async function renderDispatchCard(article, { font, lockup, Resvg, artwork }) {
  const lockupBase64 = base64(new Uint8Array(lockup));
  const inset = artwork && { ...artwork, dataUrl: `data:${artwork.contentType};base64,${base64(new Uint8Array(artwork.bytes))}` };
  const { svg, alt } = dispatchCardSvg(article, lockupBase64, inset);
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
