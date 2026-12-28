import IntelChrome from "../components/IntelChrome";
import ShowcaseCard, { SHOWCASE_CARDS } from "../components/ShowcaseCard";

export default function SamplesPage() {
  return (
    <IntelChrome
      title="Sample cards"
      lede="These cards print frozen public text. They do not search the index."
    >
      {SHOWCASE_CARDS.map((card) => (
        <ShowcaseCard key={card.heading} card={card} />
      ))}
    </IntelChrome>
  );
}
