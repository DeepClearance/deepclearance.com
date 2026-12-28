import { useEffect, useState } from "react";
import Link from "next/link";
import { WORKER_ORIGIN } from "../lib/api";
import { consumeSessionFromHash, fetchMe } from "../lib/auth";

export default function DispatchLoop({ slug }) {
  const [paid, setPaid] = useState(false);
  const [email, setEmail] = useState("");
  const [note, setNote] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await consumeSessionFromHash();
      try {
        const me = await fetchMe();
        if (!cancelled) setPaid(Boolean(me?.has_key));
      } catch {
        if (!cancelled) setPaid(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function onDigest(event) {
    event.preventDefault();
    setNote("");
    try {
      const res = await fetch(`${WORKER_ORIGIN.replace(/\/$/, "")}/api/digest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, source_slug: slug }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setNote("Could not save that email.");
        return;
      }
      setNote("You are on the dispatch digest list.");
    } catch {
      setNote("Could not save that email.");
    }
  }

  return (
    <section className="dc-dispatch-loop">
      <p>
        <Link href={paid ? "/desk/" : "/subscribe/?plan=trial"}>
          Search this in the Research Desk
        </Link>
      </p>
      <form className="intel-fields" onSubmit={onDigest}>
        <label className="intel-field">
          <span className="intel-panel-label">Dispatch digest</span>
          <input
            className="intel-input"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
        </label>
        <button type="submit" className="btn btn-secondary">
          Get the digest
        </button>
      </form>
      {note ? <p className="intel-status">{note}</p> : null}
    </section>
  );
}
