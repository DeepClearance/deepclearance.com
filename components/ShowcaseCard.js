export const SHOWCASE_CARDS = [
  {
    heading: "A filing figure and a press release are not the same strength.",
    body: "S1 means the page shows the act. The dollar figure in a filing is S1 for that figure. S4 means they said it about themselves. A press release, an official statement, or testimony about their own plans shows that they said it.",
    source: "Already public on /methodology/.",
    href: "/methodology/",
  },
  {
    heading: "A reply is a stored excerpt with the source attached.",
    body: "A stored passage and the source it came from.",
    quote:
      "The Department of Homeland Security awarded a $41.1M sole-source contract to Battelle National Biodefense Institute.",
    source:
      "Already public on /dispatches/dhs-awards-41-1m-contract-to-battelle-national-biodefense-institute/.",
    href: "/dispatches/dhs-awards-41-1m-contract-to-battelle-national-biodefense-institute/",
  },
  {
    heading: "A conclusion keeps the weakest passage it needs.",
    body: "A conclusion that needs several passages is only as strong as the weakest one it needs.",
    source: "Already public on /methodology/.",
    href: "/methodology/",
  },
  {
    heading: "A missing passage stays missing.",
    body: "If the index has no passage, the tool says so.",
    source: "Already public in the homepage FAQ What comes back from a search?",
    href: "/#dc-faq-heading",
  },
];

export default function ShowcaseCard({ card }) {
  return (
    <article className="dc-showcase">
      <h2>{card.heading}</h2>
      <p>{card.body}</p>
      {card.quote ? <blockquote>{card.quote}</blockquote> : null}
      <p className="dc-showcase__source">
        <a href={card.href}>{card.source}</a>
      </p>
    </article>
  );
}
