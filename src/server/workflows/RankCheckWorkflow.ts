/* eslint-disable max-lines -- rank check workflow lifecycle: prepare, execute, finalize, and failure handling; fork validated runs beside upstream's read loop */
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { withPgClient } from "@/db";
import { yieldingStep } from "@/server/workflows/yieldingStep";
import {
  getUsageCreditsRemaining,
  type BillingCustomerContext,
} from "@/server/billing/subscription";
import { RankTrackingRepository } from "@/server/features/rank-tracking/repositories/RankTrackingRepository";
import { failRunIfActive } from "@/server/features/rank-tracking/services/rankCheckRunGuards";
import {
  runQueuedCheck,
  SINGLE_ATTEMPT_STEP_CONFIG,
  type CloroHoldLedger,
  type CheckContext,
} from "@/server/workflows/rankCheckPaths";
import {
  READ_WINDOW_MS,
  retryRankChecks,
} from "@/server/workflows/rankCheckRetries";
import {
  runQueuedCheck as runValidatedCheck,
  type QueuedCheckStats,
} from "@/server/workflows/rankCheckQueuedPath";
import { resolveRunGotoUrls } from "@/server/workflows/rankCheckGotoUrls";
import { pgStep } from "@/server/workflows/pgStep";
import { createDataforseoClient } from "@/server/lib/dataforseo";
import { settleCloroHold } from "@/server/lib/cloro/metered";
import {
  chooseSerpProvider,
  quoteRankCheck,
  type SerpProvider,
} from "@/server/lib/serp-provider";
import { captureServerEvent } from "@/server/lib/posthog";
import { sendCreditsExhaustedEvent } from "@/server/email/onboarding-drip";
import { describeError } from "@/server/lib/errors";
import {
  estimateValidatedRankCheckCredits,
  RANK_CHECK_DELAYED_ERROR,
  RANK_CHECK_PROVIDER_ERROR,
  rankCheckCostApprovalError,
  rankCheckNothingQueuedError,
} from "@/shared/rank-tracking";
import { failRunOnUnsupportedLocation } from "@/server/workflows/rankCheckLocation";
import { isHostedServerAuthMode } from "@/server/lib/runtime-env";
import { isErrorCode } from "@/shared/error-codes";

// These steps cost nothing and are safe to repeat: they touch our own rows,
// prepare's Autumn calls only read balances, and its credits email is sent
// once a day. So an engine failure on one attempt does not fail the run. The
// paid batch steps live in rankCheckPaths and run once.
const FREE_STEP_CONFIG = {
  retries: { limit: 2, delay: "10 seconds" as const },
  timeout: "2 minutes" as const,
};

interface RankCheckParams {
  runId: string;
  configId: string;
  billingCustomer: BillingCustomerContext;
  projectId: string;
  domain: string;
  locationCode: number;
  languageCode: string;
  locationName?: string;
  devices: "both" | "desktop" | "mobile";
  serpDepth: number;
  trigger: "manual" | "scheduled";
  /** Fork: queue the check and verify each result's page (runQueuedCheck). */
  validateSerps?: boolean;
  keywordIds?: string[];
  serpProvider?: SerpProvider;
  maxCostCredits?: number;
}

async function prepareRankCheckKeywords(input: RankCheckParams) {
  // If stale-cleanup marked our run failed before we got here, bail out
  // rather than resurrecting a superseded run.
  const started = await RankTrackingRepository.updateRun(input.runId, {
    status: "running",
  });
  if (!started) {
    throw new NonRetryableError(`Run ${input.runId} is no longer active`);
  }

  let trackingKeywords = await RankTrackingRepository.getKeywordsForConfig(
    input.configId,
  );

  if (input.keywordIds && input.keywordIds.length > 0) {
    const idSet = new Set(input.keywordIds);
    trackingKeywords = trackingKeywords.filter((kw) => idSet.has(kw.id));
  }

  // Refusals are not retried: a retry would only repeat them, and send the
  // credits email again.
  if (trackingKeywords.length === 0) {
    throw new NonRetryableError("No keywords to track");
  }

  // Fork: a validated run reads DataForSEO's own page for every result, so it
  // stays on DataForSEO and is priced at its worst case of crawls per pair.
  // Otherwise a manual approval already selected its provider, and unquoted
  // runs route here.
  const keywordTexts = trackingKeywords.map((kw) => kw.keyword);
  const serpProvider = input.validateSerps
    ? "dataforseo"
    : (input.serpProvider ??
      (await chooseSerpProvider({
        locationCode: input.locationCode,
        depth: input.serpDepth,
      })));
  const { costCredits } = input.validateSerps
    ? estimateValidatedRankCheckCredits(
        keywordTexts,
        input.devices,
        input.serpDepth,
      )
    : quoteRankCheck(serpProvider, keywordTexts, input);
  if (input.maxCostCredits != null && costCredits > input.maxCostCredits) {
    throw new NonRetryableError(
      rankCheckCostApprovalError(costCredits, input.maxCostCredits),
    );
  }

  // Verify the user has enough credits for the full check before starting.
  // The estimate is the worst case, so it covers every read.
  // A timed-out Autumn read throws here instead of reading as 0 credits, so
  // the step retries it rather than refusing a customer who has credits.
  if (await isHostedServerAuthMode()) {
    const credits = await getUsageCreditsRemaining(
      input.billingCustomer.organizationId,
    );
    const available = credits.monthlyRemaining + credits.topupRemaining;
    if (available < costCredits) {
      // A spent auto-reload budget is not running out: the credits are there,
      // only held back.
      if (!credits.topupBudgetReached) {
        await sendCreditsExhaustedEvent(input.billingCustomer);
      }
      // The code alone, so the run's saved error shows the credits card.
      throw new NonRetryableError("INSUFFICIENT_CREDITS");
    }
  }

  await RankTrackingRepository.updateRun(input.runId, {
    keywordsTotal: trackingKeywords.length,
  });

  return {
    keywords: trackingKeywords.map((kw) => ({
      id: kw.id,
      keyword: kw.keyword,
    })),
    readsEndAt: Date.now() + READ_WINDOW_MS,
    serpProvider,
  };
}

/**
 * Validated runs hold a reading at its previous position instead of writing a
 * doubtful one. The run says so even when every keyword still got a snapshot
 * from its other device, which the snapshot count alone would hide.
 */
function heldReadingsNote(stats: QueuedCheckStats | null): string | null {
  if (!stats) return null;
  const total = stats.withheld + stats.undelivered;
  if (total === 0) return null;
  const parts = [
    stats.withheld > 0
      ? `${stats.withheld} judged a bad page on every crawl`
      : null,
    stats.undelivered > 0
      ? `${stats.undelivered} not delivered or not checkable by the queue in time`
      : null,
  ].filter((part): part is string => part !== null);
  return `Held ${total} reading(s) at their previous position: ${parts.join(", ")}.`;
}

async function finalizeRankCheckRun(input: {
  runId: string;
  configId: string;
  projectId: string;
  billingCustomer: BillingCustomerContext;
  trigger: RankCheckParams["trigger"];
  devices: RankCheckParams["devices"];
  serpProvider: SerpProvider;
  keywords: Array<{ id: string; keyword: string }>;
  batchError: string | null;
  queueStats: QueuedCheckStats | null;
  providerFailures: CheckContext["providerFailures"];
}) {
  // If stale-cleanup already marked our run failed, don't overwrite that
  // decision with a completed status — a replacement run may already be
  // underway.
  const run = await RankTrackingRepository.getRunById(input.runId);
  const nowIso = new Date().toISOString();
  const markConfigChecked = () =>
    RankTrackingRepository.updateConfig(input.configId, input.projectId, {
      lastCheckedAt: nowIso,
      lastSkipReason: null,
    });
  // Only this workflow completes its run, so "completed" here means an earlier
  // attempt of this step got that far and then failed: finish its config write.
  if (run?.status === "completed") {
    await markConfigChecked();
    return;
  }
  if (!run || run.status === "failed") {
    console.warn(
      `[rank-check] ${input.runId} no longer active (status=${run?.status ?? "missing"}), skipping finalization`,
    );
    return;
  }

  // Snapshots were written incrementally by each batch step. Count from the
  // DB: a keyword is checked when any device has a snapshot, but the run is
  // partial when any device is missing one, so a lost device still shows.
  const snapshots = await RankTrackingRepository.getSnapshotsForRun(
    input.runId,
  );
  const keywordsChecked = new Set(snapshots.map((s) => s.trackingKeywordId))
    .size;
  const devices: Array<"desktop" | "mobile"> =
    input.devices === "both" ? ["desktop", "mobile"] : [input.devices];
  const checkedByDevice = devices.map((device) => ({
    device,
    count: new Set(
      snapshots
        .filter((s) => s.device === device)
        .map((s) => s.trackingKeywordId),
    ).size,
  }));

  const keywordsTotal = run.keywordsTotal || keywordsChecked;
  const isPartial = checkedByDevice.some((d) => d.count < keywordsTotal);
  // A later read can recover a failed task, including a valid unranked result.
  if (isPartial && input.providerFailures.size) {
    for (const s of snapshots)
      input.providerFailures.delete(`${s.trackingKeywordId}:${s.device}`);
  }
  const providerError = input.providerFailures.size
    ? RANK_CHECK_PROVIDER_ERROR
    : null;

  // Fork: a validated run that queued no task crawled nothing, so it has no
  // reading to hold and fails with the reason its first post failed.
  const nothingQueued = input.queueStats?.queueTasks === 0;
  // Batch steps record the first per-keyword rejection on the run as it
  // happens, so a failed run shows the vendor's reason rather than a count.
  const keywordError =
    run.errorMessage ??
    (nothingQueued
      ? rankCheckNothingQueuedError(input.queueStats?.postError)
      : (providerError ?? input.batchError));
  // A validated run that held every reading still finished its protocol, so
  // only a run with nothing checked and nothing held is a failure.
  const held = nothingQueued ? null : heldReadingsNote(input.queueStats);
  const status =
    keywordsChecked === 0 && keywordsTotal > 0 && held === null
      ? "failed"
      : "completed";
  const checkedSummary =
    checkedByDevice.length > 1
      ? checkedByDevice
          .map(({ device, count }) => `${count} of ${keywordsTotal} ${device}`)
          .join(" and ")
      : `${keywordsChecked} of ${keywordsTotal}`;
  const progress = isPartial
    ? [
        providerError,
        `Checked ${checkedSummary} keyword(s).`,
        describeUnchecked(input.keywords, devices, snapshots),
      ]
        .filter(Boolean)
        .join(" ")
    : null;
  const errorMessage =
    status === "failed"
      ? (keywordError ?? "No keywords could be checked.")
      : [progress, held]
          .filter((part): part is string => part !== null)
          .join(" ") || null;

  // Flipping status away from 'pending'/'running' is what releases the
  // partial-index slot for the next run. Stale-cleanup can still fail the run
  // between the read above and this write; its decision stands.
  const finalized = await RankTrackingRepository.updateRun(input.runId, {
    status,
    keywordsChecked,
    completedAt: nowIso,
    errorMessage,
  });
  if (!finalized) return;

  // Clear any previous skip reason on success. A failed run must not advance
  // lastCheckedAt — nothing was actually checked.
  // Note: nextCheckAt is NOT set here — the cron handler advances it eagerly
  // before starting the workflow to prevent retry storms.
  if (status === "completed") await markConfigChecked();

  // One-line summary per run so fallback rates are visible in Workers Logs.
  // Keys match the PostHog event properties for log/event correlation.
  const queueSummary = input.queueStats
    ? ` queue_tasks=${input.queueStats.queueTasks} queue_collected=${input.queueStats.queueCollected} fallback_tasks=${input.queueStats.fallbackTasks} fallback_checked=${input.queueStats.fallbackChecked} validated=${input.queueStats.validated} location_dropped=${input.queueStats.locationDropped} history_suspect=${input.queueStats.historySuspect} reposted=${input.queueStats.reposted} withheld=${input.queueStats.withheld} undelivered=${input.queueStats.undelivered} html_unavailable=${input.queueStats.htmlUnavailable}`
    : "";
  // Count keyword/device pairs. A checked site outside the search depth
  // has a snapshot with a null position. An unchecked pair has no snapshot.
  const checks = {
    ranked: snapshots.filter((s) => s.position !== null).length,
    notFound: snapshots.filter((s) => s.position === null).length,
    unchecked: keywordsTotal * devices.length - snapshots.length,
  };

  // One-line summary per run, visible in Workers Logs.
  // Error text can echo vendor/user content — keep it one line and bounded.
  const errorSummary = errorMessage
    ? ` error="${errorMessage.replace(/\s+/g, " ").slice(0, 200)}"`
    : "";
  console.log(
    `[rank-check] ${input.runId} ${status} org=${input.billingCustomer.organizationId} project=${input.projectId} trigger=${input.trigger} provider=${input.serpProvider} keywords=${keywordsChecked}/${keywordsTotal}${queueSummary}${errorSummary}`,
    checks,
  );

  await captureServerEvent({
    distinctId: input.billingCustomer.userId,
    event: "rank_tracking:check_complete",
    organizationId: input.billingCustomer.organizationId,
    properties: {
      project_id: input.projectId,
      status,
      trigger: input.trigger,
      keywords_checked: keywordsChecked,
      serp_provider: input.serpProvider,
      ...(input.queueStats
        ? {
            queue_tasks: input.queueStats.queueTasks,
            queue_collected: input.queueStats.queueCollected,
            fallback_tasks: input.queueStats.fallbackTasks,
            fallback_checked: input.queueStats.fallbackChecked,
            validated: input.queueStats.validated,
            location_dropped: input.queueStats.locationDropped,
            history_suspect: input.queueStats.historySuspect,
            reposted: input.queueStats.reposted,
            withheld: input.queueStats.withheld,
            undelivered: input.queueStats.undelivered,
            html_unavailable: input.queueStats.htmlUnavailable,
          }
        : {}),
    },
  });
}

/** Names a partial run's unchecked keywords, so users see which ones failed. */
function describeUnchecked(
  keywords: Array<{ id: string; keyword: string }>,
  devices: Array<"desktop" | "mobile">,
  snapshots: Array<{ trackingKeywordId: string; device: string }>,
) {
  const checked = new Set(
    snapshots.map((s) => `${s.trackingKeywordId}:${s.device}`),
  );
  const unchecked = keywords.flatMap((kw) => {
    const missing = devices.filter((d) => !checked.has(`${kw.id}:${d}`));
    if (missing.length === 0) return [];
    // Name the device only when the other one got a result.
    return missing.length < devices.length
      ? [`"${kw.keyword}" (${missing[0]})`]
      : [`"${kw.keyword}"`];
  });
  if (unchecked.length === 0) return "";
  const shown = unchecked.slice(0, UNCHECKED_KEYWORDS_SHOWN).join(", ");
  const more = unchecked.length - UNCHECKED_KEYWORDS_SHOWN;
  return `Not checked: ${shown}${more > 0 ? ` and ${more} more` : ""}.`;
}

/** Keeps a partial run's message readable on a large tracker. */
const UNCHECKED_KEYWORDS_SHOWN = 10;

async function markRankCheckRunFailed(input: {
  runId: string;
  configId: string;
  projectId: string;
  billingCustomer: BillingCustomerContext;
  error: unknown;
}) {
  // run() catches the error the engine rebuilt from the failed step, never
  // the thrown object, with the message prefixed by the error's name. A
  // refusal's bare code under that prefix is what the run keeps, so the
  // credits card shows and the config can say why the check was skipped.
  const message =
    input.error instanceof Error ? input.error.message : "Unknown error";
  const bare = message.replace(/^\w+: /, "");
  const refusal = isErrorCode(bare) ? bare : null;
  await failRunIfActive(input.runId, refusal ?? message);

  if (refusal === "INSUFFICIENT_CREDITS") {
    await RankTrackingRepository.updateConfig(input.configId, input.projectId, {
      lastSkipReason: "insufficient_credits",
    });
  }

  await captureServerEvent({
    distinctId: input.billingCustomer.userId,
    event: "rank_tracking:check_complete",
    organizationId: input.billingCustomer.organizationId,
    properties: {
      project_id: input.projectId,
      status: "failed",
      // A code, not the message: provider errors can quote keywords or domains.
      error_code: refusal ?? "INTERNAL_ERROR",
    },
  });
}

export class RankCheckWorkflow extends WorkflowEntrypoint<
  Env,
  RankCheckParams
> {
  async run(event: WorkflowEvent<RankCheckParams>, step: WorkflowStep) {
    // Scope a per-request Postgres client for this workflow invocation (no-op in
    // D1 mode). The socket is reclaimed when the invocation ends, so there is
    // nothing to tear down here.
    return withPgClient(() => this.runScoped(event, yieldingStep(step)));
  }

  private async runScoped(
    event: WorkflowEvent<RankCheckParams>,
    step: WorkflowStep,
  ) {
    const {
      runId,
      configId,
      billingCustomer,
      projectId,
      domain,
      locationCode,
      languageCode,
      locationName,
      devices,
      serpDepth,
      trigger,
      validateSerps,
    } = event.payload;

    try {
      // Guard: skip if config was archived after the workflow was triggered
      const configCheck = await pgStep(
        step,
        "check-active",
        FREE_STEP_CONFIG,
        async () => {
          const cfg = await RankTrackingRepository.getConfigById({
            configId,
            projectId,
          });
          return { isActive: cfg?.isActive ?? false };
        },
      );
      if (!configCheck.isActive) {
        await failRunIfActive(runId, "Config has been archived");
        return;
      }

      if (await failRunOnUnsupportedLocation(step, event.payload)) return;

      console.log(
        `[rank-check] ${runId} starting (trigger=${trigger}, devices=${devices}, validate_serps=${validateSerps === true})`,
      );

      const prepareResult = await pgStep(
        step,
        "prepare",
        FREE_STEP_CONFIG,
        () => prepareRankCheckKeywords(event.payload),
      );

      const keywords = prepareResult.keywords;
      const serpProvider: SerpProvider =
        prepareResult.serpProvider ?? "dataforseo";
      const client = createDataforseoClient(billingCustomer);

      console.log(
        `[rank-check] ${runId} loaded ${keywords.length} keywords (provider=${serpProvider})`,
      );

      let batchError: string | null = null;
      let queueStats: QueuedCheckStats | null = null;
      const cloroHolds: CloroHoldLedger = { openHolds: [], chargedByHold: {} };
      const providerFailures: CheckContext["providerFailures"] = new Map();

      try {
        const checkContext = {
          client,
          configId,
          providerFailures,
          billingCustomer,
          serpProvider,
          cloroLedger: cloroHolds,
          keywords,
          devices,
          serpDepth,
          domain,
          locationCode,
          languageCode,
          locationName,
          runId,
          validateSerps,
        };
        if (validateSerps) {
          // Fork: a validated run checks every queued result against its own
          // page and holds the doubtful ones at their previous position
          // (rankCheckQueuedPath). It re-crawls those itself and skips the
          // repeat reads below, whose results could not be checked.
          queueStats = await runValidatedCheck(step, checkContext);
        } else {
          // Shown only if no keyword gets a result: a run that got some reports
          // the rest as not checked.
          const firstRead = await runQueuedCheck(
            step,
            checkContext,
            prepareResult.readsEndAt,
          );
          if (firstRead.timedOut) batchError = RANK_CHECK_DELAYED_ERROR;
          await retryRankChecks(
            step,
            checkContext,
            configId,
            prepareResult.readsEndAt,
            firstRead.stragglers,
          );
        }
      } catch (error) {
        // Batch failure — snapshots for completed batches are already
        // persisted incrementally. Continue to finalization.
        batchError = error instanceof Error ? error.message : String(error);
        console.warn(`[rank-check] ${runId} partial failure: ${batchError}`);
      } finally {
        if (cloroHolds.openHolds.length > 0) {
          await pgStep(step, "settle-cloro-holds", FREE_STEP_CONFIG, async () =>
            Promise.all(
              cloroHolds.openHolds.map((hold) =>
                settleCloroHold(billingCustomer, hold, [
                  cloroHolds.chargedByHold[hold.hold.lockId] ?? 0,
                ]),
              ),
            ),
          );
        }
      }

      try {
        // Metered, so it runs once like the other paid steps.
        await pgStep(
          step,
          "resolve-goto-urls",
          SINGLE_ATTEMPT_STEP_CONFIG,
          () => resolveRunGotoUrls(client, runId),
        );
      } catch (error) {
        // The positions are saved and the goto links still work, so this
        // doesn't fail the run.
        console.warn(
          `[rank-check] ${runId} goto URLs not resolved: ${describeError(error)}`,
        );
      }

      await pgStep(step, "finalize", FREE_STEP_CONFIG, async () =>
        finalizeRankCheckRun({
          runId,
          configId,
          projectId,
          billingCustomer,
          trigger,
          devices,
          serpProvider,
          keywords,
          batchError,
          queueStats,
          providerFailures,
        }),
      );
    } catch (error) {
      // Cloudflare resets the Workflow's Durable Object on a deploy or its own
      // restarts. The engine replays the run from its last finished step and
      // it completes normally, so this is a warning, not a failure.
      if (
        error instanceof Error &&
        error.message.includes("Durable Object reset because its code")
      ) {
        console.warn(`Rank check ${runId} interrupted: ${error.message}`);
      } else {
        console.error(
          `Rank check ${runId} failed: ${describeError(error)}`,
          error,
        );
      }
      // A retry after the body finished (an engine storage failure) sends the
      // failed event again; harmless.
      await pgStep(step, "mark-failed", FREE_STEP_CONFIG, async () =>
        markRankCheckRunFailed({
          runId,
          configId,
          projectId,
          billingCustomer,
          error,
        }),
      );
      throw error;
    }
  }
}
