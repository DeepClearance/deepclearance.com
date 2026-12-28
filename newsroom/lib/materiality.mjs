const CEREMONY = [
  /wright brothers day/i,
  /presidential message on /i,
];

const STREET_CRIME = [
  /man sentenced to \d+ years/i,
  /sentenced to \d+ years in prison for distributing/i,
];

const EMPTY_INDEX = [
  /daily press briefing by the office of the spokesperson/i,
  /european commission press corner/i,
  /regulatory notices rn/i,
  /covid-19 not mentioned/i,
];

export function materialityProblem(article) {
  const text = [article?.title, article?.slug, article?.summary].filter(Boolean).join(" ");
  if (CEREMONY.some((pattern) => pattern.test(text))) {
    return "This item is a ceremony notice, outside institutional-power materiality.";
  }
  if (STREET_CRIME.some((pattern) => pattern.test(text))) {
    return "This item is a street-crime notice, outside institutional-power materiality.";
  }
  if (EMPTY_INDEX.some((pattern) => pattern.test(text))) {
    return "This item is an empty agency index page, outside institutional-power materiality.";
  }
  return null;
}
