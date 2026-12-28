import { useEffect, useState } from "react";
import Link from "next/link";
import AuthCard from "../components/AuthCard";
import IntelChrome from "../components/IntelChrome";
import { WORKER_ORIGIN } from "../lib/api";
import {
  authFetch,
  consumeSessionFromHash,
  fetchMe,
  loginWithNostr,
} from "../lib/auth";

const SOURCES = [
  "origin_literature",
  "secrecy_labels",
  "contractor_layer",
  "postwar_record",
  "financial_control",
  "fiction_contamination",
  "disclosure_pressure",
  "epstein_record",
  "declassified_record",
  "shelf",
  "industry_record",
  "wire",
];

async function deskTool(name, args) {
  const res = await authFetch(`${WORKER_ORIGIN}/api/desk/tool`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, arguments: args }),
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

export default function DeskPage() {
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState(null);
  const [quota, setQuota] = useState(null);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("");
  const [hits, setHits] = useState([]);
  const [passage, setPassage] = useState(null);
  const [claim, setClaim] = useState("");
  const [claimOut, setClaimOut] = useState(null);
  const [pattern, setPattern] = useState("");
  const [patternOut, setPatternOut] = useState(null);
  const [actor, setActor] = useState("");
  const [lookupOut, setLookupOut] = useState(null);
  const [snapshotId, setSnapshotId] = useState("");
  const [snapshotOut, setSnapshotOut] = useState(null);
  const [note, setNote] = useState("");
  const [loginErr, setLoginErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    const me = await fetchMe();
    setUser(me);
    if (me?.has_key) {
      const res = await authFetch(`${WORKER_ORIGIN}/api/desk/quota`);
      if (res.ok) setQuota(await res.json());
    } else {
      setQuota(null);
    }
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await consumeSessionFromHash();
      if (!cancelled) {
        try {
          await refresh();
        } catch {
          setUser(null);
        }
        setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function onNostr() {
    setLoginErr("");
    setBusy(true);
    try {
      await loginWithNostr();
      await refresh();
    } catch (err) {
      setLoginErr(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function onSearch(event) {
    event.preventDefault();
    setNote("");
    const args = { query };
    if (source) args.source = source;
    const { res, data } = await deskTool("search", args);
    if (!res.ok) {
      setNote(data.error || "Search failed.");
      return;
    }
    setHits(Array.isArray(data.result?.cites) ? data.result.cites : []);
    if (data.quota) setQuota((prev) => ({ ...(prev || {}), ...data.quota }));
  }

  async function openHit(hit) {
    const { res, data } = await deskTool("get_passage", {
      id: hit.id,
      source: hit.source,
      doc: hit.doc,
    });
    if (!res.ok) {
      setNote(data.error || "Passage failed.");
      return;
    }
    setPassage(data.result);
    if (data.quota) setQuota((prev) => ({ ...(prev || {}), ...data.quota }));
  }

  async function onClaim(event) {
    event.preventDefault();
    const { res, data } = await deskTool("verify_claim", {
      claim,
      id: passage?.id,
      source: passage?.source,
      doc: passage?.doc,
    });
    if (!res.ok) {
      setNote(data.error || "Claim check failed.");
      return;
    }
    setClaimOut(data.result);
    if (data.quota) setQuota((prev) => ({ ...(prev || {}), ...data.quota }));
  }

  async function onPattern(event) {
    event.preventDefault();
    const { res, data } = await deskTool("pattern_query", { query: pattern });
    if (!res.ok) {
      setNote(data.error || "Pattern query failed.");
      return;
    }
    setPatternOut(data.result);
    if (data.quota) setQuota((prev) => ({ ...(prev || {}), ...data.quota }));
  }

  async function onLookup(event) {
    event.preventDefault();
    const { res, data } = await deskTool("corruption_lookup", { actor });
    if (!res.ok) {
      setNote(data.error || "Lookup failed.");
      return;
    }
    setLookupOut(data.result);
    if (data.quota) setQuota((prev) => ({ ...(prev || {}), ...data.quota }));
  }

  async function onSnapshot(event) {
    event.preventDefault();
    const { res, data } = await deskTool("get_snapshot", { id: snapshotId });
    if (!res.ok) {
      setNote(data.error || "Snapshot replay failed.");
      return;
    }
    setSnapshotOut(data.result);
  }

  const paid = Boolean(user?.has_key);

  return (
    <IntelChrome
      title="Research Desk"
      lede={
        quota
          ? `${quota.used} / ${quota.limit}`
          : "Search the index after a paid login."
      }
    >
      {!ready ? (
        <p className="intel-status">Loading.</p>
      ) : !user ? (
        <>
          <AuthCard returnPath="/desk/" onNostr={onNostr} error={loginErr} busy={busy} />
          <p>
            <Link href="/subscribe/?plan=trial">Checkout</Link>
          </p>
        </>
      ) : !paid ? (
        <>
          <p>This login has no paid key yet.</p>
          <p>
            <Link href="/subscribe/?plan=trial">Checkout</Link>
          </p>
        </>
      ) : (
        <>
          <p>
            <Link href="/account/">Account</Link>
          </p>
          {note ? <p className="intel-status">{note}</p> : null}
          <form className="intel-fields" onSubmit={onSearch}>
            <label className="intel-field">
              <span className="intel-panel-label">Search</span>
              <input
                className="intel-input"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <label className="intel-field">
              <span className="intel-panel-label">Source pin</span>
              <select
                className="intel-input"
                value={source}
                onChange={(event) => setSource(event.target.value)}
              >
                <option value="">All documentary sources</option>
                {SOURCES.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="btn btn-primary">
              Search
            </button>
          </form>
          <ul>
            {hits.map((hit) => (
              <li key={hit.id || `${hit.source}-${hit.doc}-${hit.n}`}>
                <button type="button" className="btn btn-secondary" onClick={() => openHit(hit)}>
                  {hit.doc || hit.source}
                </button>
                <p>{hit.excerpt}</p>
              </li>
            ))}
          </ul>
          {passage ? (
            <article>
              <h2>Passage</h2>
              <p>{passage.excerpt || passage.text || JSON.stringify(passage)}</p>
              <form className="intel-fields" onSubmit={onClaim}>
                <label className="intel-field">
                  <span className="intel-panel-label">Claim</span>
                  <input
                    className="intel-input"
                    value={claim}
                    onChange={(event) => setClaim(event.target.value)}
                  />
                </label>
                <button type="submit" className="btn btn-primary">
                  Check claim
                </button>
              </form>
              {claimOut ? <pre>{JSON.stringify(claimOut, null, 2)}</pre> : null}
            </article>
          ) : null}
          <form className="intel-fields" onSubmit={onPattern}>
            <label className="intel-field">
              <span className="intel-panel-label">Pattern query</span>
              <input
                className="intel-input"
                value={pattern}
                onChange={(event) => setPattern(event.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary">
              Run pattern query
            </button>
          </form>
          {patternOut ? <pre>{JSON.stringify(patternOut, null, 2)}</pre> : null}
          <form className="intel-fields" onSubmit={onLookup}>
            <label className="intel-field">
              <span className="intel-panel-label">Corruption lookup</span>
              <input
                className="intel-input"
                value={actor}
                onChange={(event) => setActor(event.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary">
              Look up
            </button>
          </form>
          {lookupOut ? <pre>{JSON.stringify(lookupOut, null, 2)}</pre> : null}
          <form className="intel-fields" onSubmit={onSnapshot}>
            <label className="intel-field">
              <span className="intel-panel-label">Snapshot id</span>
              <input
                className="intel-input"
                value={snapshotId}
                onChange={(event) => setSnapshotId(event.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary">
              Replay snapshot
            </button>
          </form>
          {snapshotOut ? <pre>{JSON.stringify(snapshotOut, null, 2)}</pre> : null}
        </>
      )}
    </IntelChrome>
  );
}
