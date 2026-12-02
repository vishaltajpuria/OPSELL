import { redirect } from "next/navigation";
import { isConnected } from "@/lib/session";
import { getLatestStrategy3Signals, type StoredStrategy3Signal } from "@/lib/kv";
import RunStrategy3Button from "@/components/RunStrategy3Button";

export const dynamic = "force-dynamic";

function fmt(n: number) {
  return n.toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

function dateOnly(iso: string): string {
  return iso.slice(0, 10);
}

// Redis holds whatever the last run(s) wrote per-batch — same defensive
// shape check as app/strategy2/page.tsx's own isCurrentShape, for the same
// reason (a deploy landing mid-cron could otherwise merge old- and
// new-shaped objects into "strategy3:latest"). Only the fields that are
// always set synchronously by detectStrategy3Signal are required here;
// gapUp/gapDown/atmOption/volumeAccumulation are all nullable/optional by
// design already, so a missing one just means "not available," not a
// shape mismatch.
function isCurrentShape(s: unknown): s is StoredStrategy3Signal {
  if (typeof s !== "object" || s === null) return false;
  const r = s as Record<string, unknown>;
  return (
    typeof r.symbol === "string" &&
    (r.direction === "long" || r.direction === "short") &&
    typeof r.entryPrice === "number" &&
    typeof r.weeklyStreakBars === "number" &&
    typeof r.dailyStreakBars === "number" &&
    typeof r.fourHourStreakBars === "number"
  );
}

// One tick per timeframe, always shown (every stock on this tab satisfies
// all three by definition — that's the gate itself) — labeled BW/BD/B4H
// for longs ("below" the line) and AW/AD/A4H for shorts ("above"), with
// the streak length appended. Same colors Strategy Tab 2 already uses for
// the equivalent (optional, there) ticks: lime for weekly, fuchsia for
// daily, sky-blue for 4H.
function timeframeTick(label: string, colorClass: string, bars: number, unit: string, title: string) {
  return (
    <span className={`text-[9px] font-semibold uppercase ${colorClass}`} title={`${title}: ${bars} ${unit}${bars === 1 ? "" : "s"}`}>
      {label} {bars}
    </span>
  );
}

function bidAskColorClass(percent: number): string {
  if (percent <= 3) return "text-accent";
  if (percent <= 7) return "text-amber-400";
  return "text-danger";
}

// Whale emoji tick — "whales accumulating" per the request — shown when
// the stock's own near-month FUTURES contract (not cash volume; see
// lib/futuresVolume.ts) has seen its recent few-day average volume at
// least double its trailing 3-month average. Purely informational, same
// as every other tick in this app: it doesn't gate which stocks make this
// tab's list, only decorates one that already qualified on the
// triple-timeframe Supertrend gate.
function volumeAccumulationTick(s: StoredStrategy3Signal) {
  if (!s.volumeAccumulation || s.volumeAccumulation.status !== "confirmed") return null;
  return (
    <span
      className="text-[9px] font-semibold uppercase text-cyan-400"
      title={`Futures volume ${s.volumeAccumulation.ratio.toFixed(1)}x the 3-month daily average over the last few days`}
    >
      🐋 {s.volumeAccumulation.ratio.toFixed(1)}x
    </span>
  );
}

/**
 * Projected % return from buying the direction-relevant ATM/ITM option
 * today and holding until the direction-relevant gap fills, valued at
 * INTRINSIC VALUE ONLY (no time value at all) at that future spot level —
 * per the request: "show what % return if possible if we buy the option
 * today and we achieve the gap fill before the expiry... let's not get
 * into time value, go as per intrinsic value only."
 *
 * This single number is also exactly the combination of the two ranking
 * criteria the request names: a cheaper premium (lower premiumPercentOfStrike)
 * raises it for a fixed gap (bigger numerator AND smaller denominator), and
 * a bigger favorable-side gap raises it for a fixed premium (bigger
 * intrinsic value at the target) — so ranking by this return doubles as
 * ranking by "cheap premium + big gap", not a separate blend.
 *
 * Returns null when there's no ATM option resolved, or no gap on the
 * direction-relevant side (gapUp for longs, gapDown for shorts) to target.
 */
function gapFillReturnPercent(s: StoredStrategy3Signal): number | null {
  if (!s.atmOption) return null;
  const gap = s.direction === "long" ? s.gapUp : s.gapDown;
  if (!gap) return null;
  const { premium, strike, optionType } = s.atmOption;
  if (premium <= 0) return null;
  const intrinsicAtGap = optionType === "CE" ? Math.max(0, gap.price - strike) : Math.max(0, strike - gap.price);
  return ((intrinsicAtGap - premium) / premium) * 100;
}

/**
 * Ranks by the projected gap-fill return above, highest first — the
 * single metric that already captures "cheaper premium + bigger favorable
 * gap = max return" per the request. A signal with no computable return
 * (missing ATM option or missing direction-relevant gap) sorts to the
 * bottom rather than being guessed at, same "missing data never helps
 * ranking" convention used everywhere else in this app.
 */
function sortByGapFillReturn(signals: StoredStrategy3Signal[]): StoredStrategy3Signal[] {
  return [...signals].sort((a, b) => {
    const ra = gapFillReturnPercent(a) ?? -Infinity;
    const rb = gapFillReturnPercent(b) ?? -Infinity;
    return rb - ra;
  });
}

export default async function Strategy3Page() {
  if (!isConnected()) redirect("/settings");

  let latest: Awaited<ReturnType<typeof getLatestStrategy3Signals>> = null;
  let error: string | null = null;
  try {
    latest = await getLatestStrategy3Signals();
  } catch (err) {
    error = err instanceof Error ? err.message : "Failed to load signals.";
  }

  const validSignals = (latest?.signals ?? []).filter(isCurrentShape);
  const longSignals = sortByGapFillReturn(validSignals.filter((s) => s.direction === "long"));
  const shortSignals = sortByGapFillReturn(validSignals.filter((s) => s.direction === "short"));

  return (
    <main className="px-4 pt-6">
      <h1 className="text-xl font-semibold">Strategy Tab 3</h1>
      <p className="mt-1 text-sm text-muted">
        Tracks every F&amp;O stock whose Supertrend trend agrees on the weekly, daily, AND 4H chart at once — below
        all three for longs (BW/BD/B4H), above all three for shorts (AW/AD/A4H), regardless of WaveTrend. Each tick
        shows how many bars that timeframe's trend has held. Ranked by projected return: buy the ATM/ITM option today,
        hold until the nearest favorable-side gap fills (gap up for longs, gap down for shorts), value the option at
        INTRINSIC VALUE ONLY at that target (no time value) — cheaper premium and a bigger gap both push this higher,
        so it's the one number combining both. Both the nearest gap up and gap down are still shown either way, and
        🐋 flags a stock whose own futures contract has seen a recent few-day volume buildup at least double its
        3-month average. The Supertrend + SMA crossover strategy and Strategy Tab 2's WT gate play no part here.
      </p>

      <div className="mt-4">
        <RunStrategy3Button />
      </div>

      {error && (
        <p className="mt-4 rounded-lg border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{error}</p>
      )}

      {!error && (!latest || validSignals.length === 0) && (
        <div className="mt-6 rounded-xl border border-border bg-surface p-5 text-center">
          <p className="text-3xl">🔭</p>
          <p className="mt-3 text-sm text-muted">
            {latest
              ? `No stocks tracked from the last run (${new Date(latest.runAt).toLocaleString("en-IN", {
                  timeZone: "Asia/Kolkata",
                  day: "numeric",
                  month: "short",
                  hour: "numeric",
                  minute: "2-digit",
                })} IST).`
              : "No signals yet — run the strategy above, or wait for the daily routine after market close."}
          </p>
        </div>
      )}

      {!error && latest && validSignals.length > 0 && (
        <>
          <p className="mt-4 text-xs text-muted">
            Last run{" "}
            {new Date(latest.runAt).toLocaleString("en-IN", {
              timeZone: "Asia/Kolkata",
              day: "numeric",
              month: "short",
              hour: "numeric",
              minute: "2-digit",
            })}{" "}
            IST
          </p>

          <div className="mt-4 grid grid-cols-2 gap-3">
            {([
              { label: "Long", rows: longSignals },
              { label: "Short", rows: shortSignals },
            ] as const).map(({ label, rows }) => (
              <div key={label}>
                <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">
                  {label} ({rows.length})
                </h2>
                <ul className="mt-2 space-y-2">
                  {rows.length === 0 && <li className="text-xs text-muted">No signals</li>}
                  {rows.map((s, i) => (
                    <li key={`${s.symbol}-${i}`} className="rounded-lg border border-border bg-surface p-2.5">
                      <p className="text-xs font-medium">{s.symbol}</p>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {timeframeTick(
                          s.direction === "long" ? "BW" : "AW",
                          "text-lime-400",
                          s.weeklyStreakBars,
                          "week",
                          "Weekly streak"
                        )}
                        {timeframeTick(
                          s.direction === "long" ? "BD" : "AD",
                          "text-fuchsia-400",
                          s.dailyStreakBars,
                          "day",
                          "Daily streak"
                        )}
                        {timeframeTick(
                          s.direction === "long" ? "B4H" : "A4H",
                          "text-sky-400",
                          s.fourHourStreakBars,
                          "4H bar",
                          "4H streak"
                        )}
                        {volumeAccumulationTick(s)}
                      </div>
                      <p className={`text-[10px] font-semibold uppercase ${s.direction === "short" ? "text-danger" : "text-accent"}`}>
                        {s.direction === "short" ? "Short" : "Long"}
                      </p>
                      <p className="mt-1 text-[11px] text-muted">
                        LTP {fmt(s.entryPrice)}
                        {s.gapUp && (
                          <>
                            <br />
                            Gap ↑ {fmt(s.gapUp.price)} (+{s.gapUp.percent.toFixed(1)}%)
                          </>
                        )}
                        {s.gapDown && (
                          <>
                            <br />
                            Gap ↓ {fmt(s.gapDown.price)} ({s.gapDown.percent.toFixed(1)}%)
                          </>
                        )}
                      </p>
                      {s.atmOption && (
                        <p className="mt-1 text-[11px] text-muted">
                          {s.atmOption.optionType} {fmt(s.atmOption.strike)} · {dateOnly(s.atmOption.expiry)}
                          <br />
                          Premium {fmt(s.atmOption.premium)} ({s.atmOption.premiumPercentOfStrike.toFixed(2)}% of strike)
                          {" · "}
                          {s.atmOption.bidAskSpreadPercent !== null ? (
                            <span className={`font-semibold ${bidAskColorClass(s.atmOption.bidAskSpreadPercent)}`}>
                              spread {s.atmOption.bidAskSpreadPercent.toFixed(1)}%
                            </span>
                          ) : (
                            <span className="italic">no live bid/ask</span>
                          )}
                        </p>
                      )}
                      {(() => {
                        const gapFillReturn = gapFillReturnPercent(s);
                        if (gapFillReturn === null) return null;
                        return (
                          <p
                            className={`mt-1 text-[11px] font-semibold ${gapFillReturn >= 0 ? "text-accent" : "text-danger"}`}
                            title="Intrinsic value only at the gap target, no time value — (intrinsic at gap - premium paid) / premium paid"
                          >
                            Gap-fill return (intrinsic only) {gapFillReturn >= 0 ? "+" : ""}
                            {gapFillReturn.toFixed(0)}%
                          </p>
                        );
                      })()}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </>
      )}
    </main>
  );
}
