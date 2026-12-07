import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowClockwiseIcon, WarningIcon } from "@phosphor-icons/react";
import { toast } from "sonner";
import { Btn, ConfirmAction, Panel } from "@/client/components/optic";
import {
  GoogleAdsAccountPicker,
  type AccountSelection,
} from "@/client/features/google-ads/GoogleAdsAccountPicker";
import { GoogleGlyph } from "@/client/features/gsc/GoogleGlyph";
import { ConnectionStatus } from "@/client/features/integrations/GoogleConnectionCard";
import { GoogleLinkErrorAlert } from "@/client/features/integrations/GoogleLinkErrorAlert";
import { GoogleOAuthSetupWarning } from "@/client/features/integrations/GoogleOAuthSetupWarning";
import { GoogleAdsLogo } from "@/client/features/integrations/GoogleProductLogos";
import {
  startGoogleLink,
  useGoogleLinkPending,
} from "@/client/features/integrations/startGoogleLink";
import { getStandardErrorMessage } from "@/client/lib/error-messages";
import { captureClientEvent } from "@/client/lib/posthog";
import {
  disconnectGoogleAds,
  getGoogleAdsConnection,
  listGoogleAdsAccounts,
  setGoogleAdsAccount,
} from "@/serverFunctions/google-ads";
import { GOOGLE_ADS_SELF_HOSTED_SETUP_DOCS_URL } from "@/shared/google-ads";

/** Fork: connects one project to a Google Ads account for Local Services Ads
 *  reporting, laid out like the Search Console and Analytics cards. */
export function GoogleAdsConnectionCard({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const linking = useGoogleLinkPending();
  const titleId = React.useId();
  const [picking, setPicking] = React.useState(false);
  const [confirmingDisconnect, setConfirmingDisconnect] = React.useState(false);
  const [selection, setSelection] = React.useState<AccountSelection | null>(
    null,
  );
  const connectionKey = ["googleAdsConnection", projectId];
  const connectionQuery = useQuery({
    queryKey: connectionKey,
    queryFn: () => getGoogleAdsConnection({ data: { projectId } }),
  });
  const connection = connectionQuery.data;
  const connectionUnavailable = connectionQuery.isError && !connection;
  const connected = Boolean(connection?.connected);
  const needsGoogleOAuthSetup =
    connectionQuery.isSuccess && !connection?.googleOAuthConfigured;
  const showPicker = picking || (connection?.currentUserHasGrant && !connected);
  const accountsQuery = useQuery({
    queryKey: ["googleAdsAccounts", projectId],
    queryFn: () => listGoogleAdsAccounts({ data: { projectId } }),
    enabled: Boolean(showPicker && !needsGoogleOAuthSetup),
  });
  const grants = React.useMemo(
    () => accountsQuery.data?.accounts ?? [],
    [accountsQuery.data?.accounts],
  );

  // Keep the selection reconciled with what the picker is actually offering.
  // A refetch can drop the account the user had selected (permission revoked,
  // renamed, moved managers); leaving the stale pick in place lets "Use this
  // account" save a customer the list no longer contains.
  React.useEffect(() => {
    if (!accountsQuery.data) return;
    const offered = grants.flatMap((grant) =>
      grant.accounts.map((candidate) => ({ grant, candidate })),
    );
    const stillOffered = offered.some(
      ({ grant, candidate }) =>
        grant.accountId === selection?.accountId &&
        candidate.customerId === selection.customerId,
    );
    if (stillOffered) return;
    const marked = offered.find(({ candidate }) => candidate.isSelected);
    setSelection(
      marked
        ? {
            accountId: marked.grant.accountId,
            customerId: marked.candidate.customerId,
            loginCustomerId: marked.candidate.loginCustomerId,
          }
        : null,
    );
  }, [accountsQuery.data, grants, selection]);

  const invalidateConnectionState = () => {
    void queryClient.invalidateQueries({ queryKey: connectionKey });
    void queryClient.invalidateQueries({
      queryKey: ["dashboardActivation", projectId],
    });
    void queryClient.invalidateQueries({
      queryKey: ["dashboardLocalServicesReport", projectId],
    });
  };
  const setAccountMutation = useMutation({
    mutationFn: (selected: AccountSelection) =>
      setGoogleAdsAccount({ data: { projectId, ...selected } }),
    onSuccess: () => {
      captureClientEvent("google_ads:account_select");
      toast.success("Google Ads connected");
      setPicking(false);
      invalidateConnectionState();
    },
  });
  const disconnectMutation = useMutation({
    mutationFn: () => disconnectGoogleAds({ data: { projectId } }),
    onSuccess: () => {
      toast.success("Google Ads disconnected");
      setPicking(false);
      setSelection(null);
      setConfirmingDisconnect(false);
      invalidateConnectionState();
    },
  });
  const handleConnect = () =>
    void startGoogleLink("gads", window.location.href);

  return (
    <Panel className="o-ws-gcard" labelledBy={titleId}>
      <header className="o-ws-gcard-head">
        <GoogleAdsLogo className="o-ws-gcard-logo" />
        <h2 className="o-panel-title" id={titleId}>
          Google Ads (Local Services)
        </h2>
        <ConnectionStatus
          hidden={connectionQuery.isPending || connectionUnavailable}
          connected={connected}
          setupRequired={needsGoogleOAuthSetup}
          connection={connection}
        />
      </header>
      <div className="o-ws-gcard-body">
        <GoogleLinkErrorAlert provider="gads" />
        {connectionQuery.isPending ? (
          <div
            role="status"
            aria-label="Loading connection"
            className="o-ws-gcard-wait"
          >
            <span className="o-ghost" style={{ width: "62%" }} />
            <span className="o-ghost" style={{ width: 120, height: 28 }} />
          </div>
        ) : connectionUnavailable ? (
          <div className="o-ws-note o-ws-note-bad" role="alert">
            <span className="o-ws-note-text">
              {getStandardErrorMessage(
                connectionQuery.error,
                "Couldn't check this project's connection.",
              )}
            </span>
            <span className="o-ws-note-action">
              <Btn
                variant="quiet"
                size="sm"
                icon={<ArrowClockwiseIcon aria-hidden />}
                pending={connectionQuery.isFetching}
                onClick={() => void connectionQuery.refetch()}
              >
                Retry
              </Btn>
            </span>
          </div>
        ) : needsGoogleOAuthSetup ? (
          <GoogleOAuthSetupWarning
            integrationName="Google Ads"
            docsUrl={GOOGLE_ADS_SELF_HOSTED_SETUP_DOCS_URL}
          />
        ) : connected && !picking ? (
          <ConnectedState
            customerId={connection?.customerId ?? ""}
            descriptiveName={connection?.customerDescriptiveName ?? null}
            currencyCode={connection?.currencyCode ?? null}
            connectedByEmail={connection?.connectedByEmail ?? null}
            developerTokenConfigured={Boolean(
              connection?.developerTokenConfigured,
            )}
            onChange={() => {
              setSelection(null);
              setPicking(true);
            }}
            onDisconnect={() => setConfirmingDisconnect(true)}
            disconnecting={disconnectMutation.isPending}
          />
        ) : showPicker ? (
          <fieldset
            disabled={setAccountMutation.isPending || linking}
            className="o-ws-gcard-picker"
          >
            <GoogleAdsAccountPicker
              loading={accountsQuery.isLoading}
              error={accountsQuery.isError}
              grants={grants}
              selection={selection}
              onSelect={setSelection}
              onSave={() => selection && setAccountMutation.mutate(selection)}
              saving={setAccountMutation.isPending}
              linking={linking}
              onRetry={() => void accountsQuery.refetch()}
              onCancel={connected ? () => setPicking(false) : undefined}
              onReconnect={handleConnect}
            />
          </fieldset>
        ) : (
          <>
            <p className="o-ws-gcard-desc">
              Connect Google Ads to track Local Services Ads leads, spend, and
              budget pacing next to your organic data.
            </p>
            <div className="o-ws-gcard-actions">
              <Btn
                size="sm"
                onClick={handleConnect}
                pending={linking}
                icon={linking ? null : <GoogleGlyph className="o-ws-glyph" />}
              >
                {linking ? "Opening Google…" : "Connect"}
              </Btn>
            </div>
          </>
        )}
      </div>
      {confirmingDisconnect ? (
        <ConfirmAction
          title="Disconnect Google Ads?"
          confirmLabel="Disconnect"
          pending={disconnectMutation.isPending}
          onClose={() => setConfirmingDisconnect(false)}
          onConfirm={() => disconnectMutation.mutate()}
        >
          This project stops showing Local Services Ads data. Your Google
          account stays linked, so you can choose the Ads account again any
          time.
        </ConfirmAction>
      ) : null}
    </Panel>
  );
}

function ConnectedState({
  customerId,
  descriptiveName,
  currencyCode,
  connectedByEmail,
  developerTokenConfigured,
  onChange,
  onDisconnect,
  disconnecting,
}: {
  customerId: string;
  descriptiveName: string | null;
  currencyCode: string | null;
  connectedByEmail: string | null;
  developerTokenConfigured: boolean;
  onChange: () => void;
  onDisconnect: () => void;
  disconnecting: boolean;
}) {
  return (
    <>
      <div className="o-ws-gcard-prop">
        <p className="o-ws-gcard-prop-name">{descriptiveName ?? customerId}</p>
        <p className="o-ws-gcard-prop-meta">
          <span>
            ID {customerId}
            {currencyCode ? ` · ${currencyCode}` : ""}
          </span>
          {connectedByEmail ? <span>{connectedByEmail}</span> : null}
        </p>
      </div>
      {!developerTokenConfigured ? (
        <div className="o-ws-note o-ws-note-warn">
          <WarningIcon aria-hidden />
          <div className="o-ws-note-text">
            <p>
              GOOGLE_ADS_DEVELOPER_TOKEN is not set on this deployment, so
              reports can&apos;t run yet.
            </p>
          </div>
        </div>
      ) : null}
      <fieldset disabled={disconnecting} className="o-ws-gcard-actions">
        <Btn
          variant="quiet"
          size="sm"
          className="o-ws-quiet-danger"
          pending={disconnecting}
          onClick={onDisconnect}
        >
          Disconnect project
        </Btn>
        <Btn size="sm" onClick={onChange}>
          Change account
        </Btn>
      </fieldset>
    </>
  );
}
