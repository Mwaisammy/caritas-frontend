"use client";

import {
  useActionState,
  useEffect,
  useRef,
  useState,
  useTransition,
} from "react";

import {Button} from "@/components/ui/button";
import {Alert, AlertDescription, AlertTitle} from "@/components/ui/alert";

import type {CashContext, CashierSession} from "@/lib/go-api-client";

import {
  closeCashierSessionAction,
  findCashMemberAction,
  openCashierSessionAction,
  recordCashContributionAction,
  loadCashWorkspaceAction,
  recoverCashReceiptAction,
  type CashMemberState,
  type CashMutationState,
} from "@/app/dashboard/contributions/actions";

import {CloseTillStep} from "./close-till-step";
import {ContributionEntryStep} from "./contribution-entry-step";
import {ContributionProgress} from "./contribution-progress";
import {emptyAmounts, type ContributionDraft} from "./contribution-utils";
import {MemberLookupStep} from "./member-lookup-step";
import {OpenTillStep} from "./open-till-step";
import {ReceiptStep} from "./receipt-step";
import {ReviewContributionStep} from "./review-contribution-step";

import {AlertTriangle, LoaderCircle} from "lucide-react";
import {toast} from "@/components/ui/toast";

// CashStep names only rendered stages; removing it allows transitions
// to screens this flow cannot display.
type CashStep = "till" | "member" | "entry" | "review" | "receipt" | "close";

export function CashContributionFlow() {
  const submission = useRef<FormData | null>(null);
  const uncertain = useRef(false);

  const [context, setContext] = useState<CashContext | null>(null);
  const [startupError, setStartupError] = useState("");
  const [recovery, setRecovery] = useState(false);

  const [step, setStep] = useState<CashStep>("till");
  const [session, setSession] = useState<CashierSession>();
  const [closeState, setCloseState] = useState<CashMutationState>(null);
  const [draft, setDraft] = useState<ContributionDraft | null>(null);
  const [amounts, setAmounts] = useState(emptyAmounts());

  const [recordState, setRecordState] = useState<CashMutationState>(null);

  const [recording, startRecording] = useTransition();

  // Load the cashier workspace and recover any uncertain contribution.
  useEffect(() => {
    let active = true;

    loadCashWorkspaceAction()
      .then((result) => {
        if (!active) return;

        if (!result.ok) {
          setStartupError(result.message);
          return;
        }

        setContext(result.context);

        try {
          const saved = sessionStorage.getItem(
            `cash-submission:${result.context.staffId}`,
          );

          if (saved) {
            const values: unknown = JSON.parse(saved);

            if (
              !Array.isArray(values) ||
              !values.every(
                (item) =>
                  Array.isArray(item) &&
                  item.length === 2 &&
                  item.every((value) => typeof value === "string"),
              )
            ) {
              throw new Error("invalid saved contribution");
            }

            const data = new FormData();

            for (const [key, value] of values) {
              data.set(key, value);
            }

            submission.current = data;
            uncertain.current = true;
            setRecovery(true);
          }
        } catch {
          setStartupError(
            "Saved contribution could not be read. Restore browser storage before recording another payment.",
          );
        }
      })
      .catch(() => {
        if (active) {
          setStartupError(
            "Cash workspace could not load. Reload the page to try again.",
          );
        }
      });

    return () => {
      active = false;
    };
  }, []);

  // Member lookup state.
  const [memberState, setMemberState] = useState<CashMemberState>(null);

  const [finding, startFinding] = useTransition();

  // Commit the found member with the entry screen.
  // This avoids displaying stale member state from a previous lookup.
  const findAction = (data: FormData) =>
    startFinding(async () => {
      const started = performance.now();

      const result = await findCashMemberAction(null, data);

      console.info("Cash member search", {
        durationMs: Math.round(performance.now() - started),
        found: result?.ok === true,
      });

      startFinding(() => {
        setMemberState(result);

        if (result?.ok) {
          setAmounts(emptyAmounts(result.loans));
          setDraft(null);
          setRecordState(null);
          setStep("entry");
        }
      });
    });

  // Open till action.
  const [openState, openAction, opening] = useActionState(async () => {
    const started = performance.now();

    const result = await openCashierSessionAction();

    if (performance.now() - started > 1000) {
      console.info("Open cashier till", {
        durationMs: Math.round(performance.now() - started),
      });
    }

    if (result?.ok && result.session) {
      // A new session must never inherit the previous
      // session's reconciliation result.
      null;

      setSession(result.session);
      setStep("member");
    }

    return result;
  }, null);

  // Notify the cashier about till-opening results.
  useEffect(() => {
    if (
      !openState ||
      (!openState.ok && Object.keys(openState.fieldErrors ?? {}).length > 0)
    ) {
      return;
    }

    toast.add({
      title: openState.ok ? "Till opened" : "Could not open till",

      description: openState.ok
        ? openState.message
        : openState.retry
          ? "We couldn't confirm the till status. Check the saved session before retrying."
          : "Check the current till status and try again.",

      type: openState.ok ? "success" : openState.retry ? "warning" : "error",

      priority: openState.ok ? "low" : "high",
    });
  }, [openState]);

  // Till-closing state.
  //
  // Unlike useActionState, this state is explicitly controlled.
  // A previous successful reconciliation cannot automatically
  // carry over into another cashier session.

  const [closing, startClosing] = useTransition();

  const closeAction = (data: FormData) => {
    startClosing(async () => {
      const result = await closeCashierSessionAction(null, data);

      if (result?.ok && result.session) {
        setSession(result.session);
      }

      setCloseState(result);
    });
  };

  // Notify the cashier about till-closing results.
  useEffect(() => {
    if (
      !closeState ||
      (!closeState.ok && Object.keys(closeState.fieldErrors ?? {}).length > 0)
    ) {
      return;
    }

    toast.add({
      title: closeState.ok ? "Till closed" : "Could not close till",

      description: closeState.ok
        ? closeState.message
        : closeState.retry
          ? "We couldn't confirm the till status. Check it before retrying."
          : "Check the cash count and try again.",

      type: closeState.ok ? "success" : closeState.retry ? "warning" : "error",

      priority: closeState.ok ? "low" : "high",
    });
  }, [closeState]);

  // Notify the cashier about contribution results.
  useEffect(() => {
    if (
      !recordState ||
      (!recordState.ok && Object.keys(recordState.fieldErrors ?? {}).length > 0)
    ) {
      return;
    }

    toast.add({
      title: recordState.ok
        ? "Contribution recorded"
        : recordState.retry
          ? "Payment needs confirmation"
          : "Contribution failed",

      description: recordState.ok
        ? recordState.message
        : recordState.retry
          ? "We couldn't confirm the contribution. Check its status before retrying the saved payment."
          : "Check the contribution details and try again.",

      type: recordState.ok
        ? "success"
        : recordState.retry
          ? "warning"
          : "error",

      priority: recordState.ok ? "low" : "high",
    });
  }, [recordState]);

  const member = memberState?.ok ? memberState : undefined;

  // Record contribution with idempotency and recovery protection.
  const recordAction = (data: FormData) =>
    startRecording(async () => {
      if (!context) return;

      if (!submission.current) {
        if (!draft) return;

        data.set("idempotencyKey", crypto.randomUUID());
        data.set("allocations", JSON.stringify(draft.allocations));
        data.set("amount", draft.amount);

        // Persist before posting. This prevents duplicate
        // receipts if the request times out.
        try {
          sessionStorage.setItem(
            `cash-submission:${context.staffId}`,
            JSON.stringify(Array.from(data.entries())),
          );
        } catch {
          setRecordState({
            ok: false,
            message:
              "Browser storage is unavailable. Enable it before recording cash.",
          });

          return;
        }

        submission.current = data;
      }

      let result: CashMutationState;

      try {
        result = await recordCashContributionAction(null, submission.current);
      } catch {
        result = {
          ok: false,
          retry: true,
          message:
            "The result could not be confirmed. Check or retry the same contribution.",
        };
      }

      if (result?.ok) {
        try {
          sessionStorage.removeItem(`cash-submission:${context.staffId}`);
        } catch {
          setStartupError(
            "Receipt recorded, but browser recovery storage could not be cleared. Restore storage before another payment.",
          );
        }

        submission.current = null;
        uncertain.current = false;

        setRecovery(false);
        setStep("receipt");
      } else if (result) {
        if (result.retry || (uncertain.current && !result.definitive)) {
          uncertain.current = true;
          setRecovery(true);

          result = {
            ...result,
            retry: true,
          };
        } else {
          try {
            sessionStorage.removeItem(`cash-submission:${context.staffId}`);

            submission.current = null;
            uncertain.current = false;

            setRecovery(false);

            if (recovery) {
              setStep(member ? "entry" : "till");
            }
          } catch {
            setStartupError(
              "Browser recovery storage could not be cleared. Restore it before recording another payment.",
            );
          }
        }
      }

      setRecordState(result);
    });

  // Start a fresh closing workflow.
  // Clear any previous validation or reconciliation result.
  const startClosingTill = () => {
    setCloseState(null);
    setStep("close");
  };

  // Loading state.
  if (!context && !startupError) {
    return (
      <p role="status" className="flex items-center gap-4">
        <LoaderCircle className="size-4 shrink-0 text-rose-700 motion-safe:animate-spin motion-reduce:animate-none" />

        <span className="text-muted-foreground">
          Loading cashier workspace...
        </span>
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {startupError ? (
        <Alert variant="destructive">
          <AlertTitle>Cash workspace unavailable</AlertTitle>
          <AlertDescription>{startupError}</AlertDescription>
        </Alert>
      ) : null}

      {!recovery && recordState?.ok === false && step !== "review" ? (
        <Alert variant="destructive">
          <AlertDescription>{recordState.message}</AlertDescription>
        </Alert>
      ) : null}

      {/* Uncertain contribution recovery */}
      {recovery ? (
        <Alert>
          <AlertTitle>Resolve the previous contribution</AlertTitle>

          <AlertDescription>
            The result is uncertain. Check for its receipt or retry the exact
            saved payment before collecting another contribution.
          </AlertDescription>

          {recordState?.ok === false ? (
            <p role="alert">{recordState.message}</p>
          ) : null}

          <div className="flex flex-wrap gap-3">
            <Button
              disabled={recording}
              onClick={() =>
                startRecording(async () => {
                  const key = String(
                    submission.current?.get("idempotencyKey") ?? "",
                  );

                  let result: CashMutationState;

                  try {
                    result = await recoverCashReceiptAction({
                      idempotencyKey: key,
                    });
                  } catch {
                    result = {
                      ok: false,
                      retry: true,
                      message: "Receipt lookup failed. Try again.",
                    };
                  }

                  setRecordState(result);

                  if (result?.ok) {
                    try {
                      sessionStorage.removeItem(
                        `cash-submission:${context?.staffId}`,
                      );
                    } catch {
                      setStartupError(
                        "Receipt recovered but browser storage could not be cleared.",
                      );
                    }

                    submission.current = null;
                    uncertain.current = false;

                    setRecovery(false);
                    setStep("receipt");
                  }
                })
              }
            >
              Check receipt
            </Button>

            <Button
              disabled={recording || Boolean(startupError)}
              variant="outline"
              onClick={() => recordAction(new FormData())}
            >
              Retry same contribution
            </Button>
          </div>
        </Alert>
      ) : !startupError && context?.canRecord ? (
        <>
          <ContributionProgress step={step} />

          {/* Open till */}
          {step === "till" ? (
            <OpenTillStep
              action={openAction}
              pending={opening}
              state={openState}
            />
          ) : null}

          {/* Member lookup */}
          {step === "member" && session?.status === "open" ? (
            <MemberLookupStep
              action={findAction}
              branchId={context.branchId}
              onCloseTill={startClosingTill}
              pending={finding}
              state={memberState?.ok ? null : memberState}
            />
          ) : null}

          {/* Contribution entry */}
          {step === "entry" && member ? (
            <ContributionEntryStep
              amounts={amounts}
              initialPeriod={draft?.contributionPeriod}
              key={member.member.id}
              memberState={member}
              onBack={() => setStep("member")}
              onReview={(value) => {
                setDraft(value);
                setRecordState(null);
                setStep("review");
              }}
              setAmounts={setAmounts}
            />
          ) : null}

          {/* Review contribution */}
          {step === "review" &&
          member &&
          draft &&
          session?.status === "open" ? (
            <ReviewContributionStep
              action={recordAction}
              draft={draft}
              memberState={member}
              onBack={() => setStep("entry")}
              pending={recording}
              sessionId={session.id}
              state={recordState}
            />
          ) : null}

          {/* Close till */}
          {step === "close" && session?.status === "open" ? (
            <CloseTillStep
              action={closeAction}
              onBack={() => setStep("member")}
              pending={closing}
              sessionId={session.id}
              state={closeState}
            />
          ) : null}

          {/* Successfully closed till */}
          {step === "close" && session?.status === "closed" ? (
            <Button
              onClick={() => {
                // Reset the previous closing result before
                // beginning another cashier session.
                setCloseState(null);
                setSession(undefined);
                setStep("till");
              }}
            >
              Open a new till
            </Button>
          ) : null}
        </>
      ) : null}

      {/* Receipt */}
      {!recovery && step === "receipt" && recordState?.ok ? (
        <ReceiptStep
          memberState={member}
          onAnotherMember={() => {
            setRecordState(null);
            setDraft(null);
            setAmounts(emptyAmounts());

            setStep(session?.status === "open" ? "member" : "till");
          }}
          onCloseTill={startClosingTill}
          state={recordState}
        />
      ) : null}

      {/* Receipt recovery by ID - currently disabled */}
      {!recovery && context?.canRecord && !startupError && step === "till" ? (
        <form
          action={(data) =>
            startRecording(async () => {
              const result = await recoverCashReceiptAction({
                receiptId: String(data.get("receiptId")),
              });

              setRecordState(result);

              if (result?.ok) {
                setStep("receipt");
              }
            })
          }
        >
          {/* 
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="receiptId">
                Reopen a receipt by ID
              </FieldLabel>
              <Input id="receiptId" name="receiptId" required />
            </Field>

            <Button disabled={recording} type="submit">
              Load receipt
            </Button>
          </FieldGroup>
          */}

          {recordState?.ok === false ? (
            <div className="m-1.5 flex items-center justify-center border bg-rose-100 p-1.5">
              <AlertTriangle className="m-2 size-4 text-rose-500" />

              <h3 role="alert" className="text-xs tracking-tight text-rose-500">
                {recordState.message}
              </h3>
            </div>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}
