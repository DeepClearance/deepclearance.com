import { useEffect, useState } from "react";
import Link from "next/link";
import { PLANS, activeSku, isUpgradeSku } from "../lib/api";
import { usdApprox, useBtcUsd } from "../lib/btcUsd";
import IntelChrome from "../components/IntelChrome";
import { consumeSessionFromHash, fetchMe } from "../lib/auth";

function PlanCard({ plan, btcUsd, current }) {
  const [sku, setSku] = useState(plan.options[0].id);
  const opt = plan.options.find((o) => o.id === sku) || plan.options[0];
  const many = plan.options.length > 1;
  const usd = usdApprox(opt.sats, btcUsd);
  const isCurrent = current && current === sku;
  const canUpgrade = current ? isUpgradeSku(current, sku) : true;
  const cta = isCurrent
    ? "Current plan"
    : current && canUpgrade
      ? `Upgrade to ${plan.label}`
      : current && !canUpgrade
        ? "Included"
        : `Get ${plan.label}`;
  return (
    <article
      className={`intel-plan${plan.featured ? " intel-plan--featured" : ""}`}
    >
      {isCurrent ? (
        <p className="intel-plan-badge">Your plan</p>
      ) : plan.featured ? (
        <p className="intel-plan-badge">Higher cap</p>
      ) : (
        <p className="intel-plan-badge intel-plan-badge--quiet" aria-hidden="true">
          &nbsp;
        </p>
      )}
      <h3>{plan.label}</h3>
      <p className="intel-plan-blurb">{plan.blurb}</p>
      <p className="intel-plan-price">
        <span className="intel-plan-sats">{opt.sats.toLocaleString()}</span>
        <span className="intel-plan-unit"> sats</span>
      </p>
      <p className="intel-plan-meta">
        {opt.days} days{usd ? ` · ${usd}` : ""}
      </p>
      {many ? (
        <div className="intel-plan-toggle" role="group" aria-label="Term">
          {plan.options.map((o) => (
            <button
              key={o.id}
              type="button"
              className={o.id === sku ? "is-on" : ""}
              onClick={() => setSku(o.id)}
            >
              {o.days}d
            </button>
          ))}
        </div>
      ) : (
        <div className="intel-plan-toggle intel-plan-toggle--spacer" />
      )}
      <ul className="intel-plan-list">
        {plan.includes.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      {isCurrent || (current && !canUpgrade) ? (
        <Link href="/account/" className="btn btn-secondary">
          {cta}
        </Link>
      ) : (
        <Link
          href={`/subscribe/?plan=${encodeURIComponent(sku)}`}
          className="btn btn-primary"
        >
          {cta}
        </Link>
      )}
    </article>
  );
}

export default function PricingPage() {
  const btcUsd = useBtcUsd();
  const [user, setUser] = useState(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await consumeSessionFromHash();
      try {
        const me = await fetchMe();
        if (!cancelled) setUser(me);
      } catch {
        if (!cancelled) setUser(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const current = activeSku(user);
  return (
    <IntelChrome title="Plans">
      <p className="intel-lede">
        {current
          ? "You already have a plan. Checkout will not sell you the same one again. An upgrade keeps the key and charges the difference in sats."
          : "Every plan searches the same index. Plans differ only in days and daily queries. Trial is 15,000 sats for 7 days and 50 queries a day. Researcher is 250 queries a day. Control is 500. Sign in with email, GitHub, or Nostr, pay with Lightning, then open the Research Desk or connect MCP. An upgrade keeps your key, and the invoice is the difference in sats."}
      </p>
      <div className="intel-plan-grid">
        {PLANS.map((plan) => (
          <PlanCard key={plan.id} plan={plan} btcUsd={btcUsd} current={current} />
        ))}
      </div>
      <section className="intel-usage">
        <h2>How usage works</h2>
        <p>
          You buy days on the index, and an included set of queries each day.
          Trial is 50 a day. Researcher is 250. Control is 500. The index is
          the same on every plan.
        </p>
        <p>
          A search, a stored passage, a claim check, a corruption lookup, or a
          pattern query spends one. A snapshot replay is free. Each day starts
          full at midnight UTC. After that set is used, sats on the key pay
          for more queries. A Lightning top up adds those sats.
        </p>
        <p>
          A longer term costs less per day. Moving up keeps your key, and the
          invoice is the difference in sats.
        </p>
      </section>
    </IntelChrome>
  );
}
