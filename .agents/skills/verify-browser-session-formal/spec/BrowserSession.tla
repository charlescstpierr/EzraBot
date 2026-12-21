--------------------------- MODULE BrowserSession ---------------------------
(*
  Formal TLA+ model of the async lifecycle, human takeover, PC approval, exact-node
  agent gesture (inspect -> proposal -> approval token -> perform), and idle suspend
  state machine in server/src/browser-session.ts
  (createBrowserSessionRegistry, sync commit 2c56988c8f055ea91e088603a5936cb031ce73f0).

  Every action maps 1-to-1 to an indivisible JS turn or await boundary in
  server/src/browser-session.ts. Dead local variables are cleared when their
  async function returns so TLC explores the full reachable state space quickly.
*)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  Controllers,   \* Symmetric set of human controller model values, e.g. {c1, c2}
  None,          \* Model value representing absent controller (null in JS)
  MaxGen,        \* Bound on session.generation for finite TLC exploration
  MaxSuspends,   \* Bound on session.freezeAttempts (freeze attempts) for finite TLC exploration
  MaxDocuments   \* Bound on session.navigations (page moves) for finite TLC exploration

Sym == Permutations(Controllers)

VARIABLES
  \* --- Core Session state (browser-session.ts lines 99-121) ---
  mode,          \* "observing" | "pausing_agent" | "control" | "paused" | "closed"
  generation,    \* Nat >= 1, incremented on every transition()
  container,     \* "running" | "frozen" | "closed" (Podman cgroup / lifecycle)
  hasViewer,     \* BOOLEAN (viewers.size > 0)
  inFlight,      \* 0..1 (inFlightActions for modeled agent act() call)
  claim,         \* {None} \cup Controllers (session.claim?.controllerId)
  claimGen,      \* 0 (no claim) or generation when session.claim was created
  leaseGen,      \* 0 (no lease) or generation pinned in session.claim.lease
  approval,      \* BOOLEAN (session.approval # null)
  claims,        \* Nat: session.claims, +1 on each takeover claim
  suspends,      \* Nat: session.freezeAttempts, +1 in the suspend step before driver.pause()
  documents,     \* Nat: session.navigations, +1 on each main-frame move (navigated())
  deskValid,     \* BOOLEAN: the desk's guard (turn running, same tool, browserTurn(claim)) still holds

  \* --- Serial queue (session.queue FIFO promise chain, lines 120, 192-196) ---
  \* Every token is a uniform 3-tuple <<kind, who, tag>> so TLC equality is well-typed
  \* and per-request barrier promises (tag = claimGen) are never confused across retries.
  queue,         \* Seq(Token)
  serialActive,  \* Token (<<"none", None, 0>> when idle)

  \* --- Actor program counters across await boundaries ---
  gesturePc,     \* "idle" | "inspect_queued" | "inspect_unpausing" | "inspecting" | "proposed" | "asking"
                 \* | "approved" | "perform_queued" | "checking" | "on_page"
  gestureBusy,   \* BOOLEAN: inFlightActions counted by inspect() or perform()
  stamp,         \* <<>> or <<generation, claims, suspends, documents>> read when the inspection began
  agentActPc,    \* "idle" | "queued" | "unpausing" | "on_page"
  suspendPc,     \* "idle" | "queued" | "pausing" | "unpausing_claim" | "unpausing_fail"
  viewerPc,      \* "idle" | "queued" | "unpausing"
  ctrlPc,        \* [Controllers -> "idle" | "waking" | "woke_ok" | "await_barrier" | "await_confirm" | "holding"]
  ctrlClaimGen,  \* [Controllers -> Nat] (local `claim` object identity in requestTakeover)
  ctrlLeaseGen,  \* [Controllers -> Nat] (lease generation held by controller c)
  inputPc,       \* "idle" | "queued" | "on_page"
  inputCtrl,     \* {None} \cup Controllers
  inputGen,      \* Nat
  releaseReadPc, \* "idle" | "queued" | "on_page"

  \* --- Ghost flags recording illegal dispatches / synchronous onChange publications ---
  badAgentDispatch,   \* TRUE if agent dispatches a page action under takeover or closed
  badInputDispatch,   \* TRUE if human input dispatches to page without a valid control lease
  closedReopened,     \* TRUE if mode ever leaves "closed"
  lastPublished,      \* Single-step pulse: "ok" | "approval_in_takeover" | "approval_in_closed"
  staleGesture,       \* TRUE if a gesture leaves for a node whose stamp, mode or desk no longer holds
  tokenSends,         \* Gestures sent for the current approval token

  \* --- The SQLite gesture receipt of the work on this session (#272, server/src/gesture-receipts.ts) ---
  receipt,            \* "none" | "sent" | "ended" | "unknown" | "cleared": the last receipt; sent or unknown locks
  lockedSend,         \* Ghost: TRUE if a gesture leaves while a receipt of its work locks the session
  lateResolve         \* Ghost: TRUE if an unknown receipt ever turns into a result

sessionVars == <<
  mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
  approval, claims, suspends, documents, deskValid,
  queue, serialActive, gesturePc, gestureBusy, stamp, agentActPc, suspendPc, viewerPc,
  ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen,
  releaseReadPc, badAgentDispatch, badInputDispatch, closedReopened, lastPublished,
  staleGesture, tokenSends
>>

receiptVars == <<receipt, lockedSend, lateResolve>>
vars == <<sessionVars, receiptVars>>

\* The variables only the gesture window adds: actions that never touch them leave them as they are.
gestureVars == <<claims, suspends, documents, deskValid, gestureBusy, staleGesture, tokenSends>>

Modes == {"observing", "pausing_agent", "control", "paused", "closed"}
Containers == {"running", "frozen", "closed"}
NoneOrCtrl == {None} \cup Controllers
NoTok == <<"none", None, 0>>
Tok(k) == <<k, None, 0>>
CtrlTok(k, c) == <<k, c, 0>>
BarrierTok(c, g) == <<"barrier", c, g>>

\* Code guards matching browser-session.ts lines 205-228 and 563/569
ClosedMeanwhile == mode = "closed"
AgentBlocked == mode \in {"pausing_agent", "control"}
Busy == hasViewer \/ inFlight > 0 \/ gestureBusy \/ claim # None \/ approval
InputLeaseGuard == mode = "control" /\ claim = inputCtrl /\ leaseGen = inputGen /\ leaseGen > 0
\* session.suspending: set in the suspend step before driver.pause(), cleared in its finally
Suspending == suspendPc \in {"pausing", "unpausing_claim", "unpausing_fail"}

\* approvalBlocked(session): closed, a takeover, another approval, or a freeze under way
ApprovalBlocked == ClosedMeanwhile \/ AgentBlocked \/ approval \/ (Suspending /\ mode # "paused")
\* staleness(bound) is null: same mode, generation, claims, freeze attempts and document as at the stamp
Fresh == mode = "observing" /\ stamp = <<generation, claims, suspends, documents>>

CanStartSerial(tok) == serialActive = NoTok /\ Len(queue) > 0 /\ Head(queue) = tok
ClearPulse == lastPublished' = "ok"

\* Helper: transition(session, nextMode) (lines 198-202)
\* Fires changed(session) synchronously, so onChange subscribers (e.g. SSE at
\* browser-session-http.ts:224) observe `published`, the approval held when transition() runs.
TransitionPublishing(nextMode, published) ==
  /\ mode' = nextMode
  /\ generation' = generation + 1
  /\ closedReopened' = (closedReopened \/ (mode = "closed" /\ nextMode # "closed"))
  /\ lastPublished' =
       IF nextMode \in {"pausing_agent", "control"} /\ published THEN "approval_in_takeover"
       ELSE IF nextMode = "closed" /\ published THEN "approval_in_closed"
       ELSE "ok"

TransitionTo(nextMode) == TransitionPublishing(nextMode, approval)

\* Helper: dropClaim(session, nextMode) (lines 226-229)
DropClaimTo(nextMode) ==
  /\ claim' = None
  /\ claimGen' = 0
  /\ leaseGen' = 0
  /\ TransitionTo(nextMode)

\* Helper: settleApproval / detachApproval (lines 232-242)
SettleApprovalVars ==
  /\ approval' = FALSE
  /\ gesturePc' = IF gesturePc = "asking" THEN "idle" ELSE gesturePc
  /\ stamp' = IF gesturePc = "asking" THEN <<>> ELSE stamp

SettleThenTakeover ==
  /\ SettleApprovalVars
  /\ TransitionPublishing("pausing_agent", approval')

\* Synchronous part of close() on an open session (lines 460-465): detachApproval(CLOSED) clears the
\* approval without publishing, dropClaim('closed') publishes one closed update that carries no
\* approval, then the container removal is queued on serial.
CloseNow ==
  /\ claim' = None
  /\ claimGen' = 0
  /\ leaseGen' = 0
  /\ SettleApprovalVars
  /\ TransitionPublishing("closed", approval')
  /\ hasViewer' = FALSE
  /\ ctrlPc' = [c \in Controllers |-> IF ctrlPc[c] = "holding" THEN "idle" ELSE ctrlPc[c]]
  /\ ctrlLeaseGen' = [c \in Controllers |-> 0]
  /\ queue' = Append(queue, Tok("close"))

Init ==
  /\ mode = "observing"
  /\ generation = 1
  /\ container = "running"
  /\ hasViewer = FALSE
  /\ inFlight = 0
  /\ claim = None
  /\ claimGen = 0
  /\ leaseGen = 0
  /\ approval = FALSE
  /\ claims = 0
  /\ suspends = 0
  /\ documents = 0
  /\ deskValid = TRUE
  /\ queue = <<>>
  /\ serialActive = NoTok
  /\ gesturePc = "idle"
  /\ gestureBusy = FALSE
  /\ stamp = <<>>
  /\ agentActPc = "idle"
  /\ suspendPc = "idle"
  /\ viewerPc = "idle"
  /\ ctrlPc = [c \in Controllers |-> "idle"]
  /\ ctrlClaimGen = [c \in Controllers |-> 0]
  /\ ctrlLeaseGen = [c \in Controllers |-> 0]
  /\ inputPc = "idle"
  /\ inputCtrl = None
  /\ inputGen = 0
  /\ releaseReadPc = "idle"
  /\ badAgentDispatch = FALSE
  /\ badInputDispatch = FALSE
  /\ closedReopened = FALSE
  /\ lastPublished = "ok"
  /\ staleGesture = FALSE
  /\ tokenSends = 0
  /\ receipt = "none"
  /\ lockedSend = FALSE
  /\ lateResolve = FALSE

(* -------------------------------------------------------------------------- *)
(* 1. The agent gesture: inspect() -> ask() -> decideApproval() -> perform()  *)
(*    (browser-session.ts; tool-desk.ts callSession and its one-use guard)     *)
(* -------------------------------------------------------------------------- *)

\* The variables a gesture step never touches.
GestureFrameButDispatch == UNCHANGED <<container, hasViewer, inFlight, claim, claimGen, leaseGen, agentActPc,
                            suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl,
                            inputGen, releaseReadPc, badInputDispatch,
                            claims, suspends, documents, deskValid>>
GestureFrame == GestureFrameButDispatch /\ UNCHANGED badAgentDispatch

\* Independent assertion, as in ActSerialBegin: a gesture step starts on the page only while no
\* person asks for or holds the session and the session is open.
GestureDispatch(entering) ==
  badAgentDispatch' = (badAgentDispatch \/ (entering /\ mode \in {"pausing_agent", "control", "closed"}))

\* inspect(): refused at once when approvalBlocked, then act() counts it and queues it.
InspectStart ==
  /\ gesturePc = "idle"
  /\ ~ApprovalBlocked
  /\ gesturePc' = "inspect_queued"
  /\ gestureBusy' = TRUE
  /\ queue' = Append(queue, Tok("inspect"))
  /\ ClearPulse
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, approval, serialActive, stamp, staleGesture, tokenSends, closedReopened>>

\* act() -> inTurn(): a closed session or a takeover refuses; a paused one wakes first; else the
\* step reads the stamp, then the page (Page.createIsolatedWorld, Runtime.evaluate, ...).
InspectSerialBegin ==
  /\ gesturePc = "inspect_queued"
  /\ CanStartSerial(Tok("inspect"))
  /\ queue' = Tail(queue)
  /\ ClearPulse
  /\ IF mode = "closed" \/ AgentBlocked
     THEN /\ serialActive' = NoTok
          /\ gesturePc' = "idle"
          /\ gestureBusy' = FALSE
          /\ UNCHANGED stamp
     ELSE IF mode = "paused"
          THEN /\ serialActive' = Tok("inspect")
               /\ gesturePc' = "inspect_unpausing"
               /\ UNCHANGED <<gestureBusy, stamp>>
          ELSE /\ serialActive' = Tok("inspect")
               /\ gesturePc' = "inspecting"
               /\ stamp' = <<generation, claims, suspends, documents>>
               /\ UNCHANGED gestureBusy
  /\ GestureDispatch(gesturePc' = "inspecting")
  /\ GestureFrameButDispatch
  /\ UNCHANGED <<mode, generation, approval, staleGesture, tokenSends, closedReopened>>

\* The inspection, not the gesture, may wake the container: it is a read under its own permit.
InspectUnpauseOk ==
  /\ serialActive = Tok("inspect")
  /\ gesturePc = "inspect_unpausing"
  /\ IF ClosedMeanwhile
     THEN /\ serialActive' = NoTok
          /\ gesturePc' = "idle"
          /\ gestureBusy' = FALSE
          /\ ClearPulse
          /\ UNCHANGED <<mode, generation, container, stamp, closedReopened>>
     ELSE /\ container' = "running"
          /\ TransitionTo("observing")
          /\ gesturePc' = "inspecting"
          /\ stamp' = <<generation + 1, claims, suspends, documents>>
          /\ UNCHANGED <<serialActive, gestureBusy>>
  /\ UNCHANGED <<hasViewer, inFlight, claim, claimGen, leaseGen, agentActPc, suspendPc, viewerPc,
                 ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, claims, suspends, documents, deskValid,
                 approval, queue, staleGesture, tokenSends>>

InspectUnpauseFail ==
  /\ serialActive = Tok("inspect")
  /\ gesturePc = "inspect_unpausing"
  /\ serialActive' = NoTok
  /\ gesturePc' = "idle"
  /\ gestureBusy' = FALSE
  /\ ClearPulse
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, approval, queue, stamp, staleGesture, tokenSends, closedReopened>>

\* The page answers: one node bound (a proposal), or none (bad_target, nothing asked).
InspectFinish ==
  /\ serialActive = Tok("inspect")
  /\ gesturePc = "inspecting"
  /\ serialActive' = NoTok
  /\ gestureBusy' = FALSE
  /\ \/ /\ gesturePc' = "proposed"
        /\ UNCHANGED stamp
     \/ /\ gesturePc' = "idle"
        /\ stamp' = <<>>
  /\ ClearPulse
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, approval, queue, staleGesture, tokenSends, closedReopened>>

\* ask(): spends the proposal; approvalBlocked, then staleness(bound). It never wakes the session.
AskProposal ==
  /\ gesturePc = "proposed"
  /\ ClearPulse
  /\ IF ApprovalBlocked \/ ~Fresh
     THEN /\ gesturePc' = "idle"
          /\ stamp' = <<>>
          /\ UNCHANGED approval
     ELSE /\ approval' = TRUE
          /\ gesturePc' = "asking"
          /\ UNCHANGED stamp
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, queue, serialActive, gestureBusy, staleGesture, tokenSends, closedReopened>>

\* decideApproval(approve): settles the approval with a fresh one-use token.
DecideApprove ==
  /\ approval
  /\ gesturePc = "asking"
  /\ approval' = FALSE
  /\ gesturePc' = "approved"
  /\ tokenSends' = 0
  /\ ClearPulse
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, queue, serialActive, gestureBusy, stamp, staleGesture, closedReopened>>

\* A refusal, the timeout or the end of the turn settles the approval: nothing is sent.
ApprovalSettle ==
  /\ approval
  /\ SettleApprovalVars
  /\ ClearPulse
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, queue, serialActive, gestureBusy, staleGesture, tokenSends, closedReopened>>

\* The bridge stops with a proposal or a token it will not use: the turn ended, the desk refused
\* the action permit, or the driver could not bind the node.
GestureAbandon ==
  /\ gesturePc \in {"proposed", "approved"}
  /\ gesturePc' = "idle"
  /\ stamp' = <<>>
  /\ ClearPulse
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, approval, queue, serialActive, gestureBusy, staleGesture, tokenSends, closedReopened>>

\* perform(): the token is spent at once; staleness(bound) is checked before anything is counted.
PerformStart ==
  /\ gesturePc = "approved"
  /\ ClearPulse
  /\ IF ~Fresh
     THEN /\ gesturePc' = "idle"
          /\ stamp' = <<>>
          /\ UNCHANGED <<gestureBusy, queue>>
     ELSE /\ gesturePc' = "perform_queued"
          /\ gestureBusy' = TRUE
          /\ queue' = Append(queue, Tok("perform"))
          /\ UNCHANGED stamp
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, approval, serialActive, staleGesture, tokenSends, closedReopened>>

\* perform()'s step on serial, with no inTurn(): a stale token returns before any driver call,
\* so a frozen container is never thawed for it. Then the driver resolves the node again.
PerformSerialBegin ==
  /\ gesturePc = "perform_queued"
  /\ CanStartSerial(Tok("perform"))
  /\ queue' = Tail(queue)
  /\ ClearPulse
  /\ IF ~Fresh
     THEN /\ serialActive' = NoTok
          /\ gesturePc' = "idle"
          /\ gestureBusy' = FALSE
          /\ stamp' = <<>>
     ELSE /\ serialActive' = Tok("perform")
          /\ gesturePc' = "checking"
          /\ UNCHANGED <<gestureBusy, stamp>>
  /\ GestureDispatch(gesturePc' = "checking")
  /\ GestureFrameButDispatch
  /\ UNCHANGED <<mode, generation, approval, staleGesture, tokenSends, closedReopened>>

\* A receipt with no reliable end locks the gestures of its work on the session until the PC clears it.
Locked == receipt \in {"sent", "unknown"}

\* After its last wait the driver calls go() once: the turn, staleness(bound) and the desk's guard.
\* The desk's guard ends in one synchronous SQLite transaction: the lock, the one-use permit and the
\* receipt "sent" (GoWithReceipt). The command then leaves in the same JS turn. A false guard, a lock,
\* or a node gone, sends nothing and writes no receipt.
PerformGo ==
  /\ serialActive = Tok("perform")
  /\ gesturePc = "checking"
  /\ ClearPulse
  /\ IF Fresh /\ deskValid /\ ~Locked
     THEN /\ gesturePc' = "on_page"
          /\ tokenSends' = tokenSends + 1
          \* Independent assertion: never reuses Fresh, so a weaker Fresh is caught.
          /\ staleGesture' = (staleGesture \/ mode # "observing" \/ ~deskValid \/ container # "running"
                              \/ stamp # <<generation, claims, suspends, documents>>)
          /\ UNCHANGED <<serialActive, gestureBusy, stamp>>
     ELSE /\ gesturePc' = "idle"
          /\ serialActive' = NoTok
          /\ gestureBusy' = FALSE
          /\ stamp' = <<>>
          /\ UNCHANGED <<staleGesture, tokenSends>>
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, approval, queue, closedReopened>>

PerformNodeGone ==
  /\ serialActive = Tok("perform")
  /\ gesturePc = "checking"
  /\ gesturePc' = "idle"
  /\ serialActive' = NoTok
  /\ gestureBusy' = FALSE
  /\ stamp' = <<>>
  /\ ClearPulse
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, approval, queue, staleGesture, tokenSends, closedReopened>>

PerformFinish ==
  /\ serialActive = Tok("perform")
  /\ gesturePc = "on_page"
  /\ gesturePc' = "idle"
  /\ serialActive' = NoTok
  /\ gestureBusy' = FALSE
  /\ stamp' = <<>>
  /\ ClearPulse
  /\ GestureFrame
  /\ UNCHANGED <<mode, generation, approval, queue, staleGesture, tokenSends, closedReopened>>

(* The gesture receipt (#272): the desk writes it with the departure and ends it with the answer. *)

\* The departure and the send are one JS turn: the receipt is "sent" before the command leaves.
\* Independent assertion: a send while the session was locked is recorded from the raw receipt.
GoWithReceipt ==
  /\ PerformGo
  /\ receipt' = IF gesturePc' = "on_page" THEN "sent" ELSE receipt
  /\ lockedSend' = (lockedSend \/ (gesturePc' = "on_page" /\ receipt \in {"sent", "unknown"}))
  /\ UNCHANGED lateResolve

\* gestures.end() only moves a receipt still "sent": an answer, a page refusal or a reread failure
\* ends it; an answer that came too late finds it unknown and leaves it so.
FinishWithReceipt ==
  /\ PerformFinish
  /\ receipt' = IF receipt = "sent" THEN "ended" ELSE receipt
  /\ lateResolve' = (lateResolve \/ (receipt = "unknown" /\ receipt' \notin {"unknown", "cleared"}))
  /\ UNCHANGED lockedSend

\* No reliable answer in time (DevTools timeout or failure after the send): the receipt stays unknown.
FinishLost ==
  /\ PerformFinish
  /\ receipt' = IF receipt = "sent" THEN "unknown" ELSE receipt
  /\ UNCHANGED <<lockedSend, lateResolve>>

\* A restart, at any time: recover() turns each receipt still "sent" into "unknown", which keeps its lock.
\* The session goes on in the model, which only adds behaviours.
RestartRecovers ==
  /\ receipt = "sent"
  /\ receipt' = "unknown"
  /\ UNCHANGED <<sessionVars, lockedSend, lateResolve>>

\* The person checked the page on the PC and unlocks: an unknown receipt is cleared once.
PcClears ==
  /\ receipt = "unknown"
  /\ receipt' = "cleared"
  /\ UNCHANGED <<sessionVars, lockedSend, lateResolve>>

(* Environment of the gesture window *)

\* Page.frameNavigated (main frame) or Page.navigatedWithinDocument -> navigated(): a new document
\* spends every bound node and ends the approval waiting on one (stale_target).
PageMoves ==
  /\ mode # "closed"
  /\ container = "running"
  /\ documents < MaxDocuments
  /\ documents' = documents + 1
  /\ SettleApprovalVars
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 queue, serialActive, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc, badAgentDispatch, badInputDispatch,
                 closedReopened, claims, suspends, deskValid, gestureBusy, staleGesture, tokenSends>>

\* The desk's guard stops holding: the turn ends, the tool is replaced, or the claim leaves the PC.
DeskInvalidates ==
  /\ deskValid
  /\ deskValid' = FALSE
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen, approval,
                 queue, serialActive, gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlPc,
                 ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened,
                 claims, suspends, documents, gestureBusy, staleGesture, tokenSends>>

(* -------------------------------------------------------------------------- *)
(* 2. act(): agent click / type / navigate / snapshot (lines 311-336)         *)
(* -------------------------------------------------------------------------- *)

ActStart ==
  /\ agentActPc = "idle"
  /\ mode # "closed"
  /\ ~AgentBlocked
  /\ inFlight' = inFlight + 1
  /\ agentActPc' = "queued"
  /\ queue' = Append(queue, Tok("act"))
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, claim, claimGen, leaseGen, approval,
                 serialActive, gesturePc, stamp, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

ActSerialBegin ==
  /\ agentActPc = "queued"
  /\ CanStartSerial(Tok("act"))
  /\ queue' = Tail(queue)
  /\ ClearPulse
  /\ IF mode = "closed"
     THEN /\ serialActive' = NoTok
          /\ agentActPc' = "idle"
          /\ inFlight' = inFlight - 1
          /\ UNCHANGED badAgentDispatch
     ELSE IF mode = "paused"
          THEN /\ serialActive' = Tok("act")
               /\ agentActPc' = "unpausing"
               /\ UNCHANGED <<inFlight, badAgentDispatch>>
          ELSE IF AgentBlocked
               THEN /\ serialActive' = NoTok
                    /\ agentActPc' = "idle"
                    /\ inFlight' = inFlight - 1
                    /\ UNCHANGED badAgentDispatch
               ELSE /\ serialActive' = Tok("act")
                    /\ agentActPc' = "on_page"
                    \* Independent assertion (never reuses AgentBlocked or ClosedMeanwhile)
                    /\ badAgentDispatch' = (badAgentDispatch \/ mode \in {"pausing_agent", "control", "closed"})
                    /\ UNCHANGED inFlight
  /\ UNCHANGED <<mode, generation, container, hasViewer, claim, claimGen, leaseGen, approval,
                 gesturePc, stamp, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

ActUnpauseOk ==
  /\ serialActive = Tok("act")
  /\ agentActPc = "unpausing"
  /\ IF ClosedMeanwhile
     THEN /\ serialActive' = NoTok
          /\ agentActPc' = "idle"
          /\ inFlight' = inFlight - 1
          /\ ClearPulse
          /\ UNCHANGED <<mode, generation, container, badAgentDispatch, closedReopened>>
     ELSE /\ container' = "running"
          /\ TransitionTo("observing")
          /\ agentActPc' = "on_page"
          /\ UNCHANGED <<serialActive, inFlight, badAgentDispatch>>
  /\ UNCHANGED <<hasViewer, claim, claimGen, leaseGen, approval, queue, gesturePc, stamp, suspendPc,
                 viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen,
                 releaseReadPc, badInputDispatch>>
  /\ UNCHANGED gestureVars

ActUnpauseFail ==
  /\ serialActive = Tok("act")
  /\ agentActPc = "unpausing"
  /\ serialActive' = NoTok
  /\ agentActPc' = "idle"
  /\ inFlight' = inFlight - 1
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, claim, claimGen, leaseGen, approval,
                 queue, gesturePc, stamp, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

ActFinish ==
  /\ serialActive = Tok("act")
  /\ agentActPc = "on_page"
  /\ serialActive' = NoTok
  /\ agentActPc' = "idle"
  /\ inFlight' = inFlight - 1
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, claim, claimGen, leaseGen, approval,
                 queue, gesturePc, stamp, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

(* -------------------------------------------------------------------------- *)
(* 3. suspend() (browser-session.ts lines 411-451)                            *)
(* -------------------------------------------------------------------------- *)

SuspendStart ==
  /\ suspendPc = "idle"
  /\ mode # "closed"
  /\ ~Busy
  /\ suspendPc' = "queued"
  /\ queue' = Append(queue, Tok("suspend"))
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, serialActive, gesturePc, stamp, agentActPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

SuspendSerialBegin ==
  /\ suspendPc = "queued"
  /\ CanStartSerial(Tok("suspend"))
  /\ queue' = Tail(queue)
  /\ ClearPulse
  /\ IF mode \in {"closed", "paused"} \/ Busy
     THEN /\ serialActive' = NoTok
          /\ suspendPc' = "idle"
     ELSE /\ serialActive' = Tok("suspend")
          /\ suspendPc' = "pausing"
  \* session.suspending = true; session.freezeAttempts += 1, before driver.pause(): even a failed freeze counts.
  /\ suspends' = IF suspendPc' = "pausing" THEN suspends + 1 ELSE suspends
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, gesturePc, stamp, agentActPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED <<claims, documents, deskValid, gestureBusy, staleGesture, tokenSends>>

\* driver.pause() confirms the freeze (lines 424-445): a claim made meanwhile sends the step to the thaw.
SuspendPauseOk ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "pausing"
  /\ container' = "frozen"
  /\ IF ClosedMeanwhile
     THEN /\ serialActive' = NoTok
          /\ suspendPc' = "idle"
          /\ ClearPulse
          /\ UNCHANGED <<mode, generation, closedReopened>>
     ELSE IF claim # None
          THEN /\ suspendPc' = "unpausing_claim"
               /\ ClearPulse
               /\ UNCHANGED <<serialActive, mode, generation, closedReopened>>
          ELSE /\ TransitionTo("paused")
               /\ serialActive' = NoTok
               /\ suspendPc' = "idle"
  /\ UNCHANGED <<hasViewer, inFlight, claim, claimGen, leaseGen, approval, queue, gesturePc, stamp,
                 agentActPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl,
                 inputGen, releaseReadPc, badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED gestureVars

\* driver.pause() returns false: Podman did not confirm the freeze, so the container may be frozen
\* or running. With or without a claim the step thaws; the claim changes only the reply code.
SuspendPauseFail ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "pausing"
  /\ container' \in {"running", "frozen"}
  /\ ClearPulse
  /\ IF ClosedMeanwhile
     THEN /\ serialActive' = NoTok
          /\ suspendPc' = "idle"
     ELSE /\ suspendPc' = "unpausing_fail"
          /\ UNCHANGED serialActive
  /\ UNCHANGED <<mode, generation, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, gesturePc, stamp, agentActPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

\* Thaw after a confirmed freeze that a takeover claimed meanwhile: the step answers busy.
SuspendUnpauseForClaimOk ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "unpausing_claim"
  /\ container' = "running"
  /\ serialActive' = NoTok
  /\ suspendPc' = "idle"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, hasViewer, inFlight, claim, claimGen, leaseGen, approval,
                 queue, gesturePc, stamp, agentActPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

\* The freeze was confirmed and the thaw was not: the container stays frozen, so the session is paused.
SuspendUnpauseForClaimFail ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "unpausing_claim"
  /\ serialActive' = NoTok
  /\ suspendPc' = "idle"
  /\ IF ClosedMeanwhile
     THEN /\ ClearPulse
          /\ UNCHANGED <<mode, generation, claim, claimGen, leaseGen, closedReopened>>
     ELSE DropClaimTo("paused")
  /\ UNCHANGED <<container, hasViewer, inFlight, approval, queue, gesturePc, stamp, agentActPc,
                 viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen,
                 releaseReadPc, badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED gestureVars

\* Thaw after an unconfirmed freeze succeeds: the container runs and the session stays as it was.
SuspendUnpauseAfterFailDone ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "unpausing_fail"
  /\ container' = "running"
  /\ serialActive' = NoTok
  /\ suspendPc' = "idle"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, hasViewer, inFlight, claim, claimGen, leaseGen, approval,
                 queue, gesturePc, stamp, agentActPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

\* Podman confirmed neither the freeze nor the thaw: suspend() calls close() without awaiting
\* it inside the queue. Only after this step ends can removal run and report its result.
SuspendUnpauseAfterFailLost ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "unpausing_fail"
  /\ serialActive' = NoTok
  /\ suspendPc' = "idle"
  /\ IF ClosedMeanwhile
     THEN /\ ClearPulse
          /\ UNCHANGED <<mode, generation, claim, claimGen, leaseGen, approval, gesturePc, stamp,
                         hasViewer, ctrlPc, ctrlLeaseGen, queue, closedReopened>>
     ELSE CloseNow
  /\ UNCHANGED <<container, inFlight, agentActPc, viewerPc, ctrlClaimGen, inputPc, inputCtrl,
                 inputGen, releaseReadPc, badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED gestureVars

(* -------------------------------------------------------------------------- *)
(* 4. requestTakeover(c) (browser-session.ts lines 498-535)                   *)
(* -------------------------------------------------------------------------- *)

TakeoverStart(c) ==
  /\ ctrlPc[c] = "idle"
  /\ mode = "observing"
  /\ claim = None
  /\ claim' = c
  /\ claimGen' = generation + 1
  /\ ctrlClaimGen' = [ctrlClaimGen EXCEPT ![c] = generation + 1]
  /\ claims' = claims + 1
  /\ SettleThenTakeover
  /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "await_barrier"]
  /\ queue' = Append(queue, BarrierTok(c, generation + 1))
  /\ UNCHANGED <<container, hasViewer, inFlight, leaseGen, serialActive, agentActPc, suspendPc,
                 viewerPc, ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED <<suspends, documents, deskValid, gestureBusy, staleGesture, tokenSends>>

TakeoverWakeStart(c) ==
  /\ ctrlPc[c] = "idle"
  /\ mode = "paused"
  /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "waking"]
  /\ queue' = Append(queue, CtrlTok("takeover_resume", c))
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, serialActive, gesturePc, stamp, agentActPc, suspendPc, viewerPc,
                 ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

TakeoverResumeSerialBegin(c) ==
  /\ ctrlPc[c] = "waking"
  /\ CanStartSerial(CtrlTok("takeover_resume", c))
  /\ queue' = Tail(queue)
  /\ ClearPulse
  /\ IF mode = "closed"
     THEN /\ serialActive' = NoTok
          /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "idle"]
     ELSE IF mode = "paused"
          THEN /\ serialActive' = CtrlTok("takeover_resume", c)
               /\ UNCHANGED ctrlPc
          ELSE /\ serialActive' = NoTok
               /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "woke_ok"]
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

TakeoverResumeUnpauseOk(c) ==
  /\ serialActive = CtrlTok("takeover_resume", c)
  /\ serialActive' = NoTok
  /\ IF ClosedMeanwhile
     THEN /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "idle"]
          /\ ClearPulse
          /\ UNCHANGED <<mode, generation, container, closedReopened>>
     ELSE /\ container' = "running"
          /\ TransitionTo("observing")
          /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "woke_ok"]
  /\ UNCHANGED <<hasViewer, inFlight, claim, claimGen, leaseGen, approval, queue, gesturePc, stamp,
                 agentActPc, suspendPc, viewerPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl,
                 inputGen, releaseReadPc, badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED gestureVars

TakeoverResumeUnpauseFail(c) ==
  /\ serialActive = CtrlTok("takeover_resume", c)
  /\ serialActive' = NoTok
  /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "idle"]
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

TakeoverAfterWake(c) ==
  /\ ctrlPc[c] = "woke_ok"
  /\ IF mode # "observing" \/ claim # None
     THEN /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "idle"]
          /\ ClearPulse
          /\ UNCHANGED <<mode, generation, claim, claimGen, approval, gesturePc, stamp, queue,
                         ctrlClaimGen, closedReopened, claims>>
     ELSE /\ claim' = c
          /\ claims' = claims + 1
          /\ claimGen' = generation + 1
          /\ ctrlClaimGen' = [ctrlClaimGen EXCEPT ![c] = generation + 1]
          /\ SettleThenTakeover
          /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "await_barrier"]
          /\ queue' = Append(queue, BarrierTok(c, generation + 1))
  /\ UNCHANGED <<container, hasViewer, inFlight, leaseGen, serialActive, agentActPc, suspendPc,
                 viewerPc, ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED <<suspends, documents, deskValid, gestureBusy, staleGesture, tokenSends>>

\* Each agentPaused() awaits its own queued serial promise (tagged by claimGen),
\* so an earlier timed-out barrier never advances a later request by the same controller.
TakeoverBarrierPass ==
  /\ serialActive = NoTok
  /\ Len(queue) > 0
  /\ Head(queue)[1] = "barrier"
  /\ ClearPulse
  /\ LET c == Head(queue)[2]
         g == Head(queue)[3]
     IN /\ queue' = Tail(queue)
        /\ serialActive' = NoTok
        /\ ctrlPc' = IF ctrlPc[c] = "await_barrier" /\ ctrlClaimGen[c] = g
                     THEN [ctrlPc EXCEPT ![c] = "await_confirm"]
                     ELSE ctrlPc
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

TakeoverConfirmOk(c) ==
  /\ ctrlPc[c] = "await_confirm"
  /\ ctrlClaimGen' = [ctrlClaimGen EXCEPT ![c] = 0]
  /\ IF ClosedMeanwhile \/ claim # c \/ ctrlClaimGen[c] # claimGen
     THEN /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "idle"]
          /\ ClearPulse
          /\ UNCHANGED <<mode, generation, leaseGen, ctrlLeaseGen, closedReopened>>
     ELSE /\ leaseGen' = generation + 1
          /\ ctrlLeaseGen' = [ctrlLeaseGen EXCEPT ![c] = generation + 1]
          /\ TransitionTo("control")
          /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "holding"]
  /\ UNCHANGED <<container, hasViewer, inFlight, claim, claimGen, approval, queue, serialActive,
                 gesturePc, stamp, agentActPc, suspendPc, viewerPc, inputPc, inputCtrl,
                 inputGen, releaseReadPc, badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED gestureVars

TakeoverConfirmFailOrTimeout(c) ==
  /\ ctrlPc[c] \in {"await_barrier", "await_confirm"}
  /\ ctrlClaimGen' = [ctrlClaimGen EXCEPT ![c] = 0]
  /\ IF ClosedMeanwhile \/ claim # c \/ ctrlClaimGen[c] # claimGen
     THEN /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "idle"]
          /\ ClearPulse
          /\ UNCHANGED <<mode, generation, claim, claimGen, leaseGen, closedReopened>>
     ELSE /\ DropClaimTo("observing")
          /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "idle"]
  /\ UNCHANGED <<container, hasViewer, inFlight, approval, queue, serialActive,
                 gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED gestureVars

(* -------------------------------------------------------------------------- *)
(* 5. releaseTakeover: release / revoke / disconnect (lines 538-551)          *)
(* -------------------------------------------------------------------------- *)

ReleaseTakeover(c) ==
  /\ mode # "closed"
  /\ claim = c
  /\ DropClaimTo("observing")
  /\ ctrlPc' = IF ctrlPc[c] = "holding" THEN [ctrlPc EXCEPT ![c] = "idle"] ELSE ctrlPc
  /\ ctrlLeaseGen' = [ctrlLeaseGen EXCEPT ![c] = 0]
  /\ IF releaseReadPc = "idle"
     THEN /\ releaseReadPc' = "queued"
          /\ queue' = Append(queue, Tok("release_read"))
     ELSE UNCHANGED <<releaseReadPc, queue>>
  /\ UNCHANGED <<container, hasViewer, inFlight, approval, serialActive, gesturePc, stamp,
                 agentActPc, suspendPc, viewerPc, ctrlClaimGen, inputPc, inputCtrl,
                 inputGen, badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED gestureVars

\* Line 548: a closed session, or one a suspend froze before this turn, is not read (snapshot null).
ReleaseReadSerialBegin ==
  /\ releaseReadPc = "queued"
  /\ CanStartSerial(Tok("release_read"))
  /\ queue' = Tail(queue)
  /\ ClearPulse
  /\ IF ClosedMeanwhile \/ mode = "paused"
     THEN /\ serialActive' = NoTok
          /\ releaseReadPc' = "idle"
     ELSE /\ serialActive' = Tok("release_read")
          /\ releaseReadPc' = "on_page"
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

ReleaseReadFinish ==
  /\ serialActive = Tok("release_read")
  /\ releaseReadPc = "on_page"
  /\ serialActive' = NoTok
  /\ releaseReadPc' = "idle"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlPc,
                 ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

(* -------------------------------------------------------------------------- *)
(* 6. dispatchInput(c) (browser-session.ts lines 557-570)                     *)
(* -------------------------------------------------------------------------- *)

HumanInputStart(c) ==
  /\ inputPc = "idle"
  /\ mode = "control"
  /\ claim = c
  /\ leaseGen > 0
  /\ ctrlLeaseGen[c] = leaseGen
  /\ inputPc' = "queued"
  /\ inputCtrl' = c
  /\ inputGen' = ctrlLeaseGen[c]
  /\ queue' = Append(queue, Tok("human_input"))
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, serialActive, gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlPc,
                 ctrlClaimGen, ctrlLeaseGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

HumanInputSerialBegin ==
  /\ inputPc = "queued"
  /\ CanStartSerial(Tok("human_input"))
  /\ queue' = Tail(queue)
  /\ ClearPulse
  /\ IF InputLeaseGuard
     THEN /\ serialActive' = Tok("human_input")
          /\ inputPc' = "on_page"
          \* Independent assertion (never reuses InputLeaseGuard so mutating InputLeaseGuard is caught)
          /\ badInputDispatch' =
               (badInputDispatch \/ ~(mode = "control" /\ claim = inputCtrl /\ leaseGen = inputGen /\ leaseGen > 0))
          /\ UNCHANGED <<inputCtrl, inputGen>>
     ELSE /\ serialActive' = NoTok
          /\ inputPc' = "idle"
          /\ inputCtrl' = None
          /\ inputGen' = 0
          /\ UNCHANGED badInputDispatch
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, releaseReadPc, badAgentDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

HumanInputFinish ==
  /\ serialActive = Tok("human_input")
  /\ inputPc = "on_page"
  /\ serialActive' = NoTok
  /\ inputPc' = "idle"
  /\ inputCtrl' = None
  /\ inputGen' = 0
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlPc,
                 ctrlClaimGen, ctrlLeaseGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

(* -------------------------------------------------------------------------- *)
(* 7. addViewer / removeViewer (lines 598-614)                                *)
(* -------------------------------------------------------------------------- *)

AddViewer ==
  /\ mode # "closed"
  /\ ~hasViewer
  /\ viewerPc = "idle"
  /\ hasViewer' = TRUE
  /\ viewerPc' = "queued"
  /\ queue' = Append(queue, Tok("viewer_resume"))
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, inFlight, claim, claimGen, leaseGen, approval,
                 serialActive, gesturePc, stamp, agentActPc, suspendPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

ViewerResumeSerialBegin ==
  /\ viewerPc = "queued"
  /\ CanStartSerial(Tok("viewer_resume"))
  /\ queue' = Tail(queue)
  /\ ClearPulse
  /\ IF mode = "closed"
     THEN /\ serialActive' = NoTok
          /\ viewerPc' = "idle"
     ELSE IF mode = "paused"
          THEN /\ serialActive' = Tok("viewer_resume")
               /\ viewerPc' = "unpausing"
          ELSE /\ serialActive' = NoTok
               /\ viewerPc' = "idle"
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, gesturePc, stamp, agentActPc, suspendPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

ViewerResumeUnpauseOk ==
  /\ serialActive = Tok("viewer_resume")
  /\ viewerPc = "unpausing"
  /\ serialActive' = NoTok
  /\ viewerPc' = "idle"
  /\ IF ClosedMeanwhile
     THEN /\ ClearPulse
          /\ UNCHANGED <<mode, generation, container, closedReopened>>
     ELSE /\ container' = "running"
          /\ TransitionTo("observing")
  /\ UNCHANGED <<hasViewer, inFlight, claim, claimGen, leaseGen, approval, queue, gesturePc, stamp,
                 agentActPc, suspendPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl,
                 inputGen, releaseReadPc, badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED gestureVars

ViewerResumeUnpauseFail ==
  /\ serialActive = Tok("viewer_resume")
  /\ viewerPc = "unpausing"
  /\ serialActive' = NoTok
  /\ viewerPc' = "idle"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, gesturePc, stamp, agentActPc, suspendPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

RemoveViewer ==
  /\ hasViewer
  /\ hasViewer' = FALSE
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, inFlight, claim, claimGen, leaseGen, approval,
                 queue, serialActive, gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlPc,
                 ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

(* -------------------------------------------------------------------------- *)
(* 8. close() (browser-session.ts lines 460-472)                              *)
(* -------------------------------------------------------------------------- *)

CloseSession ==
  /\ mode # "closed"
  /\ CloseNow
  /\ UNCHANGED <<container, inFlight, serialActive, agentActPc, suspendPc, viewerPc,
                 ctrlClaimGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch>>
  /\ UNCHANGED gestureVars

CloseContainer ==
  /\ CanStartSerial(Tok("close"))
  /\ queue' = Tail(queue)
  /\ serialActive' = NoTok
  /\ container' = "closed"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, hasViewer, inFlight, claim, claimGen, leaseGen, approval,
                 gesturePc, stamp, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>
  /\ UNCHANGED gestureVars

Done ==
  /\ mode = "closed"
  /\ container = "closed"
  /\ serialActive = NoTok
  /\ Len(queue) = 0
  /\ UNCHANGED vars

SessionNext ==
  \/ InspectStart
  \/ InspectSerialBegin
  \/ InspectUnpauseOk
  \/ InspectUnpauseFail
  \/ InspectFinish
  \/ AskProposal
  \/ DecideApprove
  \/ ApprovalSettle
  \/ GestureAbandon
  \/ PerformStart
  \/ PerformSerialBegin
  \/ PerformNodeGone
  \/ PageMoves
  \/ DeskInvalidates
  \/ ActStart
  \/ ActSerialBegin
  \/ ActUnpauseOk
  \/ ActUnpauseFail
  \/ ActFinish
  \/ SuspendStart
  \/ SuspendSerialBegin
  \/ SuspendPauseOk
  \/ SuspendPauseFail
  \/ SuspendUnpauseForClaimOk
  \/ SuspendUnpauseForClaimFail
  \/ SuspendUnpauseAfterFailDone
  \/ SuspendUnpauseAfterFailLost
  \/ TakeoverBarrierPass
  \/ \E c \in Controllers :
       \/ TakeoverStart(c)
       \/ TakeoverWakeStart(c)
       \/ TakeoverResumeSerialBegin(c)
       \/ TakeoverResumeUnpauseOk(c)
       \/ TakeoverResumeUnpauseFail(c)
       \/ TakeoverAfterWake(c)
       \/ TakeoverConfirmOk(c)
       \/ TakeoverConfirmFailOrTimeout(c)
       \/ ReleaseTakeover(c)
       \/ HumanInputStart(c)
  \/ ReleaseReadSerialBegin
  \/ ReleaseReadFinish
  \/ HumanInputSerialBegin
  \/ HumanInputFinish
  \/ AddViewer
  \/ ViewerResumeSerialBegin
  \/ ViewerResumeUnpauseOk
  \/ ViewerResumeUnpauseFail
  \/ RemoveViewer
  \/ CloseSession
  \/ CloseContainer
  \/ Done

Next ==
  \/ SessionNext /\ UNCHANGED receiptVars
  \/ GoWithReceipt
  \/ FinishWithReceipt
  \/ FinishLost
  \/ RestartRecovers
  \/ PcClears

Spec == Init /\ [][Next]_vars

StateConstraint == generation <= MaxGen /\ suspends <= MaxSuspends

(* -------------------------------------------------------------------------- *)
(* INVARIANTS (promises documented in server/src/browser-session.ts)          *)
(* -------------------------------------------------------------------------- *)

TypeOK ==
  /\ mode \in Modes
  /\ generation \in 1..(MaxGen + 2)
  /\ container \in Containers
  /\ hasViewer \in BOOLEAN
  /\ inFlight \in 0..1
  /\ claim \in NoneOrCtrl
  /\ leaseGen \in Nat
  /\ approval \in BOOLEAN
  /\ lastPublished \in {"ok", "approval_in_takeover", "approval_in_closed"}
  /\ claims \in Nat /\ suspends \in Nat /\ documents \in 0..MaxDocuments
  /\ deskValid \in BOOLEAN /\ gestureBusy \in BOOLEAN
  /\ gesturePc \in {"idle", "inspect_queued", "inspect_unpausing", "inspecting", "proposed", "asking",
                     "approved", "perform_queued", "checking", "on_page"}
  /\ stamp = <<>> \/ (stamp \in Nat \X Nat \X Nat \X Nat)
  /\ (approval <=> gesturePc = "asking")
  /\ tokenSends \in Nat
  /\ receipt \in {"none", "sent", "ended", "unknown", "cleared"}
  /\ lockedSend \in BOOLEAN /\ lateResolve \in BOOLEAN

\* 1. claim and lease always agree with mode and generation (lines 109, 225-229, 531-533)
ModeClaimConsistency ==
  /\ (claim # None) <=> (mode \in {"pausing_agent", "control"})
  /\ (leaseGen > 0) <=> (mode = "control")
  /\ (mode = "control") => (leaseGen = generation)

\* 2. Agent never executes on page under control, and never dispatches while blocked/closed
NoAgentOnPageUnderControl ==
  /\ ~(mode = "control" /\ agentActPc = "on_page")
  /\ ~(mode = "control" /\ gesturePc \in {"inspecting", "checking", "on_page"})
  /\ ~badAgentDispatch

\* 3. Human input only dispatches to page under a valid matching control lease
HumanInputValidLease ==
  ~badInputDispatch

\* 4. At most one page operation runs at any instant (serial mutual exclusion)
GestureOnPage == gesturePc \in {"inspecting", "checking", "on_page"}

PageMutualExclusion ==
  /\ ~(agentActPc = "on_page" /\ inputPc = "on_page")
  /\ ~(agentActPc = "on_page" /\ releaseReadPc = "on_page")
  /\ ~(inputPc = "on_page" /\ releaseReadPc = "on_page")
  /\ ~(GestureOnPage /\ (agentActPc = "on_page" \/ inputPc = "on_page" \/ releaseReadPc = "on_page"))

\* 5. A closed session never reopens (lines 204, 296, 299, 418, 423, 427, 432, 464, 519)
ClosedIsTerminal ==
  ~closedReopened

\* 6. No pending approval is held or published to onChange/SSE during takeover (lines 231-242, 511-518)
NoApprovalUnderTakeover ==
  /\ (approval => mode \notin {"pausing_agent", "control"})
  /\ lastPublished # "approval_in_takeover"

\* 7. No pending approval is published to onChange/SSE when closing (lines 231, 463-464)
NoApprovalPublishedOnClose ==
  lastPublished # "approval_in_closed"

\* 8. No pending approval remains installed on a closed session (lines 231, 250, 260, 463)
NoApprovalWhenClosed ==
  approval => mode # "closed"

\* 9. No pending approval on a paused (frozen) session (lines 208, 256-267, 415-445)
NoApprovalWhenPaused ==
  approval => mode # "paused"

\* 10. A paused session always has a frozen container and no active claim (lines 36, 422-445)
PausedContainerFrozenAndUnclaimed ==
  (mode = "paused") => (container = "frozen" /\ claim = None)

\* 11. No page operation ever runs against a frozen container (lines 297-302, 548, 569)
PageActionRequiresRunningContainer ==
  (agentActPc = "on_page" \/ inputPc = "on_page" \/ releaseReadPc = "on_page" \/ GestureOnPage) =>
    (container = "running")

\* 12. A gesture leaves only for the node the PC approved, in the same document, instance mode,
\*     generation, claims and freeze attempts, and only while the desk's guard holds (#271).
NoStaleGesture ==
  ~staleGesture

\* 13. An approval token sends at most one gesture.
GestureOncePerToken ==
  tokenSends <= 1

\* 14. perform() never thaws the container: a stale approval cannot wake a frozen session.
StaleNeverThaws ==
  (serialActive = Tok("perform")) => (mode # "paused" /\ container # "frozen")

\* 15. A gesture on the page always has its receipt: it never leaves before its departure is written (#272).
SendHasReceipt ==
  (gesturePc = "on_page") => (receipt \notin {"none", "ended"})

\* 16. No gesture of the work leaves while one of its receipts has no reliable end and the PC has not cleared it (#272).
NoGestureWhileLocked ==
  ~lockedSend

\* 17. An unknown receipt never turns into a result: a late answer or a reread changes nothing (#272).
UnknownStaysUnknown ==
  ~lateResolve

=============================================================================
