import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { WarningIcon } from "@phosphor-icons/react";
import { GoogleAdsLogo } from "@/client/features/integrations/GoogleProductLogos";
import { getLocalServicesDashboardReport } from "@/serverFunctions/google-ads";
import {
  DashPanel,
  Ghost,
  MetaParts,
  PanelError,
  PanelLink,
  Stat,
} from "./parts";

// Google reports spend in the Ads account's own currency. Intl throws on a
// code that isn't three letters, so anything else falls back to a bare number
// rather than implying dollars.
const CURRENCY_CODE = /^[A-Za-z]{3}$/;

function money(
  microsValue: number | null | undefined,
  currencyCode: string | null,
): string {
  if (typeof microsValue !== "number") return "–";
  const amount = microsValue / 1_000_000;
  if (!currencyCode || !CURRENCY_CODE.test(currencyCode)) {
    return amount.toFixed(2);
  }
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: currencyCode,
  }).format(amount);
}

/** Fork: Local Services Ads spend, leads and budget pacing over the last 28
 *  days. Rendered only when the Google Ads connection exists; the connect
 *  flow lives on the integrations settings page, not the dashboard. */
export function LocalServicesCard({ projectId }: { projectId: string }) {
  const reportQuery = useQuery({
    queryKey: ["dashboardLocalServicesReport", projectId],
    queryFn: () => getLocalServicesDashboardReport({ data: { projectId } }),
  });
  const report = reportQuery.data;
  const manageLink = {
    to: "/p/$projectId/settings/integrations",
    params: { projectId },
    hash: "google-ads",
  } as const;

  return (
    <DashPanel
      id="local-services"
      wide
      title="Local Services Ads"
      icon={<GoogleAdsLogo className="size-4" />}
      meta={<MetaParts parts={["Google Ads", "last 28 days"]} />}
      action={<PanelLink {...manageLink}>Manage</PanelLink>}
    >
      {reportQuery.isError ? (
        <PanelError
          title="Couldn't load Local Services data"
          error={reportQuery.error}
          icon={WarningIcon}
          retrying={reportQuery.isFetching}
          onRetry={() => void reportQuery.refetch()}
        />
      ) : !report ? (
        <div className="o-dash-body" aria-hidden>
          <div className="o-dash-stats">
            {[56, 32, 48, 40, 52].map((width, index) => (
              <div key={index} className="o-stat">
                <Ghost width={72} height={6} />
                <Ghost width={width} height={14} className="o-dash-ghost-v" />
              </div>
            ))}
          </div>
        </div>
      ) : report.connected &&
        "accessPending" in report &&
        report.accessPending ? (
        <PanelNote>
          Waiting on Google&rsquo;s Ads API access approval. Data appears here
          automatically once Google finishes onboarding.
        </PanelNote>
      ) : report.connected &&
        "requestRejected" in report &&
        report.requestRejected ? (
        <PanelNote>
          Couldn&rsquo;t load Local Services data. Google rejected the report
          request, so retrying won&rsquo;t help.
        </PanelNote>
      ) : report.connected && report.performance ? (
        <Performance performance={report.performance} />
      ) : (
        <PanelNote>
          The Google Ads connection needs attention.
          <Link {...manageLink} className="o-dash-inline-link">
            Reconnect
          </Link>
        </PanelNote>
      )}
    </DashPanel>
  );
}

function PanelNote({ children }: { children: ReactNode }) {
  return (
    <div className="o-dash-body">
      <div className="o-dash-chart-empty o-dash-fill">
        <p>{children}</p>
      </div>
    </div>
  );
}

type Performance = NonNullable<
  Extract<
    Awaited<ReturnType<typeof getLocalServicesDashboardReport>>,
    { performance?: unknown }
  >["performance"]
>;

/** A quiet line under a stat's value, in the style of "No earlier data". */
function Detail({ children }: { children: ReactNode }) {
  return <span className="o-delta o-flat">{children}</span>;
}

function percent(utilization: number | null) {
  return utilization === null ? "–" : `${Math.round(utilization * 100)}%`;
}

function Performance({ performance }: { performance: Performance }) {
  const { currencyCode, leadTotals, pacing, monthlyBudget } = performance;
  const amount = (microsValue: number | null | undefined) =>
    money(microsValue, currencyCode);
  return (
    <div className="o-dash-body">
      <dl className="o-dash-stats">
        <Stat label="Spend" value={amount(performance.spendMicros)} />
        <Stat
          label="Leads"
          value={`${leadTotals.total}${leadTotals.truncated ? "+" : ""}`}
        >
          <Detail>
            {leadTotals.charged} charged · {leadTotals.booked} booked
          </Detail>
        </Stat>
        <Stat
          label={
            leadTotals.truncated
              ? "Cost / charged lead (max)"
              : "Cost / charged lead"
          }
          value={amount(performance.costPerChargedLeadMicros)}
        />
        <Stat label="7-day pacing" value={percent(pacing.utilization)}>
          <Detail>
            {amount(pacing.last7DaysSpendMicros)} of{" "}
            {amount(pacing.weeklyBudgetMicros)}/wk
          </Detail>
        </Stat>
        <Stat
          label="Monthly cap (est.)"
          value={
            monthlyBudget.utilization !== null && monthlyBudget.likelyCapped
              ? "Capped"
              : percent(monthlyBudget.utilization)
          }
        >
          <Detail>
            {amount(monthlyBudget.monthToDateSpendMicros)} MTD of{" "}
            {amount(monthlyBudget.estimatedMonthlyMaxMicros)}
          </Detail>
        </Stat>
      </dl>
      {leadTotals.truncated ? (
        <p className="o-dash-fresh">
          Lead counts stop at {leadTotals.total.toLocaleString()} for this
          window. Spend is complete, so cost per charged lead is an upper bound.
        </p>
      ) : null}
    </div>
  );
}
