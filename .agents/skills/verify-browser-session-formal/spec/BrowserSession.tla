--------------------------- MODULE BrowserSession ---------------------------
(*
  Formal TLA+ model of the async lifecycle, human takeover, PC approval, and
  idle suspend state machine in server/src/browser-session.ts
  (createBrowserSessionRegistry, sync commit 49ba6af5e16d4f6a06450bd3404136e35f5c961e).

  Every action maps 1-to-1 to an indivisible JS turn or await boundary in
  server/src/browser-session.ts. Dead local variables are cleared when their
  async function returns so TLC explores the full reachable state space quickly.
*)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  Controllers,   \* Symmetric set of human controller model values, e.g. {c1, c2}
  None,          \* Model value representing absent controller (null in JS)
  MaxGen         \* Bound on session.generation for finite TLC exploration

Sym == Permutations(Controllers)

VARIABLES
  \* --- Core Session state (browser-session.ts lines 99-120) ---
  mode,          \* "observing" | "pausing_agent" | "control" | "paused" | "closed"
  generation,    \* Nat >= 1, incremented on every transition()
  container,     \* "running" | "frozen" | "closed" (Podman cgroup / lifecycle)
  hasViewer,     \* BOOLEAN (viewers.size > 0)
  inFlight,      \* 0..1 (inFlightActions for modeled agent act() call)
  claim,         \* {None} \cup Controllers (session.claim?.controllerId)
  claimGen,      \* 0 (no claim) or generation when session.claim was created
  leaseGen,      \* 0 (no lease) or generation pinned in session.claim.lease
  approval,      \* BOOLEAN (session.approval # null)

  \* --- Serial queue (session.queue FIFO promise chain, lines 119, 190-194) ---
  \* Every token is a uniform 3-tuple <<kind, who, tag>> so TLC equality is well-typed
  \* and per-request barrier promises (tag = claimGen) are never confused across retries.
  queue,         \* Seq(Token)
  serialActive,  \* Token (<<"none", None, 0>> when idle)

  \* --- Actor program counters across await boundaries ---
  agentAskPc,    \* "idle" | "waking" | "woke_ok" | "waiting"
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
  lastPublished       \* Single-step pulse: "ok" | "approval_in_takeover" | "approval_in_closed"

vars == <<
  mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
  approval, queue, serialActive, agentAskPc, agentActPc, suspendPc, viewerPc,
  ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen,
  releaseReadPc, badAgentDispatch, badInputDispatch, closedReopened, lastPublished
>>

Modes == {"observing", "pausing_agent", "control", "paused", "closed"}
Containers == {"running", "frozen", "closed"}
NoneOrCtrl == {None} \cup Controllers
NoTok == <<"none", None, 0>>
Tok(k) == <<k, None, 0>>
CtrlTok(k, c) == <<k, c, 0>>
BarrierTok(c, g) == <<"barrier", c, g>>

\* Code guards matching browser-session.ts lines 203-223 and 550/556
ClosedMeanwhile == mode = "closed"
AgentBlocked == mode \in {"pausing_agent", "control"}
Busy == hasViewer \/ inFlight > 0 \/ claim # None \/ approval
InputLeaseGuard == mode = "control" /\ claim = inputCtrl /\ leaseGen = inputGen /\ leaseGen > 0

CanStartSerial(tok) == serialActive = NoTok /\ Len(queue) > 0 /\ Head(queue) = tok
ClearPulse == lastPublished' = "ok"

\* Helper: transition(session, nextMode) (lines 196-200)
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

\* Helper: dropClaim(session, nextMode) (lines 221-224)
DropClaimTo(nextMode) ==
  /\ claim' = None
  /\ claimGen' = 0
  /\ leaseGen' = 0
  /\ TransitionTo(nextMode)

\* Helper: settleApproval / detachApproval (lines 227-237)
SettleApprovalVars ==
  /\ approval' = FALSE
  /\ agentAskPc' = IF agentAskPc = "waiting" THEN "idle" ELSE agentAskPc

SettleThenTakeover ==
  /\ SettleApprovalVars
  /\ TransitionPublishing("pausing_agent", approval')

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
  /\ queue = <<>>
  /\ serialActive = NoTok
  /\ agentAskPc = "idle"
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

(* -------------------------------------------------------------------------- *)
(* 1. askApproval / decideApproval (browser-session.ts lines 243-286)         *)
(* -------------------------------------------------------------------------- *)

AskApprovalSync ==
  /\ agentAskPc = "idle"
  /\ mode = "observing"
  /\ ~approval
  /\ approval' = TRUE
  /\ agentAskPc' = "waiting"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 queue, serialActive, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

AskApprovalWakeStart ==
  /\ agentAskPc = "idle"
  /\ mode = "paused"
  /\ ~approval
  /\ agentAskPc' = "waking"
  /\ queue' = Append(queue, Tok("ask_resume"))
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, serialActive, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

AskResumeSerialBegin ==
  /\ agentAskPc = "waking"
  /\ CanStartSerial(Tok("ask_resume"))
  /\ queue' = Tail(queue)
  /\ ClearPulse
  /\ IF mode = "closed"
     THEN /\ serialActive' = NoTok
          /\ agentAskPc' = "idle"
     ELSE IF mode = "paused"
          THEN /\ serialActive' = Tok("ask_resume")
               /\ UNCHANGED agentAskPc
          ELSE /\ serialActive' = NoTok
               /\ agentAskPc' = "woke_ok"
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

AskResumeUnpauseOk ==
  /\ serialActive = Tok("ask_resume")
  /\ serialActive' = NoTok
  /\ IF ClosedMeanwhile
     THEN /\ agentAskPc' = "idle"
          /\ ClearPulse
          /\ UNCHANGED <<mode, generation, container, closedReopened>>
     ELSE /\ container' = "running"
          /\ TransitionTo("observing")
          /\ agentAskPc' = "woke_ok"
  /\ UNCHANGED <<hasViewer, inFlight, claim, claimGen, leaseGen, approval, queue,
                 agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch>>

AskResumeUnpauseFail ==
  /\ serialActive = Tok("ask_resume")
  /\ serialActive' = NoTok
  /\ agentAskPc' = "idle"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

\* askApproval resumes after await resume(sessionId) (lines 253-262)
\* Line 255 checks closedMeanwhile(session), agentBlocked(session) and session.approval.
AskApprovalAfterWake ==
  /\ agentAskPc = "woke_ok"
  /\ ClearPulse
  /\ IF ClosedMeanwhile \/ AgentBlocked \/ approval
     THEN /\ agentAskPc' = "idle"
          /\ UNCHANGED approval
     ELSE /\ approval' = TRUE
          /\ agentAskPc' = "waiting"
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 queue, serialActive, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

ApprovalSettle ==
  /\ approval
  /\ approval' = FALSE
  /\ agentAskPc' = IF agentAskPc = "waiting" THEN "idle" ELSE agentAskPc
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 queue, serialActive, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

(* -------------------------------------------------------------------------- *)
(* 2. act(): agent click / type / navigate / snapshot (lines 306-331)         *)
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
                 serialActive, agentAskPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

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
                 agentAskPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc, badInputDispatch, closedReopened>>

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
  /\ UNCHANGED <<hasViewer, claim, claimGen, leaseGen, approval, queue, agentAskPc, suspendPc,
                 viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen,
                 releaseReadPc, badInputDispatch>>

ActUnpauseFail ==
  /\ serialActive = Tok("act")
  /\ agentActPc = "unpausing"
  /\ serialActive' = NoTok
  /\ agentActPc' = "idle"
  /\ inFlight' = inFlight - 1
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, claim, claimGen, leaseGen, approval,
                 queue, agentAskPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

ActFinish ==
  /\ serialActive = Tok("act")
  /\ agentActPc = "on_page"
  /\ serialActive' = NoTok
  /\ agentActPc' = "idle"
  /\ inFlight' = inFlight - 1
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, claim, claimGen, leaseGen, approval,
                 queue, agentAskPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

(* -------------------------------------------------------------------------- *)
(* 3. suspend() (browser-session.ts lines 406-438)                            *)
(* -------------------------------------------------------------------------- *)

SuspendStart ==
  /\ suspendPc = "idle"
  /\ mode # "closed"
  /\ ~Busy
  /\ suspendPc' = "queued"
  /\ queue' = Append(queue, Tok("suspend"))
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, serialActive, agentAskPc, agentActPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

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
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, agentAskPc, agentActPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

\* driver.pause() succeeds (lines 417-436): checks closedMeanwhile and session.claim ONLY
SuspendPauseOk ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "pausing"
  /\ container' = IF container = "closed" THEN "closed" ELSE "frozen"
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
  /\ UNCHANGED <<hasViewer, inFlight, claim, claimGen, leaseGen, approval, queue, agentAskPc,
                 agentActPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl,
                 inputGen, releaseReadPc, badAgentDispatch, badInputDispatch>>

SuspendPauseFail ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "pausing"
  /\ ClearPulse
  /\ IF ClosedMeanwhile
     THEN /\ serialActive' = NoTok
          /\ suspendPc' = "idle"
     ELSE IF claim # None
          THEN /\ suspendPc' = "unpausing_claim"
               /\ UNCHANGED serialActive
          ELSE /\ suspendPc' = "unpausing_fail"
               /\ UNCHANGED serialActive
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, agentAskPc, agentActPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

SuspendUnpauseForClaimOk ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "unpausing_claim"
  /\ container' = IF container = "closed" THEN "closed" ELSE "running"
  /\ serialActive' = NoTok
  /\ suspendPc' = "idle"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, hasViewer, inFlight, claim, claimGen, leaseGen, approval,
                 queue, agentAskPc, agentActPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

SuspendUnpauseForClaimFail ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "unpausing_claim"
  /\ serialActive' = NoTok
  /\ suspendPc' = "idle"
  /\ IF ClosedMeanwhile
     THEN /\ ClearPulse
          /\ UNCHANGED <<mode, generation, claim, claimGen, leaseGen, closedReopened>>
     ELSE DropClaimTo("paused")
  /\ UNCHANGED <<container, hasViewer, inFlight, approval, queue, agentAskPc, agentActPc,
                 viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen,
                 releaseReadPc, badAgentDispatch, badInputDispatch>>

SuspendUnpauseAfterFailDone ==
  /\ serialActive = Tok("suspend")
  /\ suspendPc = "unpausing_fail"
  /\ container' = IF container = "closed" THEN "closed" ELSE "running"
  /\ serialActive' = NoTok
  /\ suspendPc' = "idle"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, hasViewer, inFlight, claim, claimGen, leaseGen, approval,
                 queue, agentAskPc, agentActPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

(* -------------------------------------------------------------------------- *)
(* 4. requestTakeover(c) (browser-session.ts lines 485-522)                   *)
(* -------------------------------------------------------------------------- *)

TakeoverStart(c) ==
  /\ ctrlPc[c] = "idle"
  /\ mode = "observing"
  /\ claim = None
  /\ claim' = c
  /\ claimGen' = generation + 1
  /\ ctrlClaimGen' = [ctrlClaimGen EXCEPT ![c] = generation + 1]
  /\ SettleThenTakeover
  /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "await_barrier"]
  /\ queue' = Append(queue, BarrierTok(c, generation + 1))
  /\ UNCHANGED <<container, hasViewer, inFlight, leaseGen, serialActive, agentActPc, suspendPc,
                 viewerPc, ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch>>

TakeoverWakeStart(c) ==
  /\ ctrlPc[c] = "idle"
  /\ mode = "paused"
  /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "waking"]
  /\ queue' = Append(queue, CtrlTok("takeover_resume", c))
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, serialActive, agentAskPc, agentActPc, suspendPc, viewerPc,
                 ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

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
                 approval, agentAskPc, agentActPc, suspendPc, viewerPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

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
  /\ UNCHANGED <<hasViewer, inFlight, claim, claimGen, leaseGen, approval, queue, agentAskPc,
                 agentActPc, suspendPc, viewerPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl,
                 inputGen, releaseReadPc, badAgentDispatch, badInputDispatch>>

TakeoverResumeUnpauseFail(c) ==
  /\ serialActive = CtrlTok("takeover_resume", c)
  /\ serialActive' = NoTok
  /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "idle"]
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, agentAskPc, agentActPc, suspendPc, viewerPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

TakeoverAfterWake(c) ==
  /\ ctrlPc[c] = "woke_ok"
  /\ IF mode # "observing" \/ claim # None
     THEN /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "idle"]
          /\ ClearPulse
          /\ UNCHANGED <<mode, generation, claim, claimGen, approval, agentAskPc, queue,
                         ctrlClaimGen, closedReopened>>
     ELSE /\ claim' = c
          /\ claimGen' = generation + 1
          /\ ctrlClaimGen' = [ctrlClaimGen EXCEPT ![c] = generation + 1]
          /\ SettleThenTakeover
          /\ ctrlPc' = [ctrlPc EXCEPT ![c] = "await_barrier"]
          /\ queue' = Append(queue, BarrierTok(c, generation + 1))
  /\ UNCHANGED <<container, hasViewer, inFlight, leaseGen, serialActive, agentActPc, suspendPc,
                 viewerPc, ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch>>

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
                 approval, agentAskPc, agentActPc, suspendPc, viewerPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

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
                 agentAskPc, agentActPc, suspendPc, viewerPc, inputPc, inputCtrl,
                 inputGen, releaseReadPc, badAgentDispatch, badInputDispatch>>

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
                 agentAskPc, agentActPc, suspendPc, viewerPc, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch>>

(* -------------------------------------------------------------------------- *)
(* 5. releaseTakeover: release / revoke / disconnect (lines 525-538)          *)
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
  /\ UNCHANGED <<container, hasViewer, inFlight, approval, serialActive, agentAskPc,
                 agentActPc, suspendPc, viewerPc, ctrlClaimGen, inputPc, inputCtrl,
                 inputGen, badAgentDispatch, badInputDispatch>>

ReleaseReadSerialBegin ==
  /\ releaseReadPc = "queued"
  /\ CanStartSerial(Tok("release_read"))
  /\ queue' = Tail(queue)
  /\ ClearPulse
  /\ IF ClosedMeanwhile
     THEN /\ serialActive' = NoTok
          /\ releaseReadPc' = "idle"
     ELSE /\ serialActive' = Tok("release_read")
          /\ releaseReadPc' = "on_page"
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, agentAskPc, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen,
                 badAgentDispatch, badInputDispatch, closedReopened>>

ReleaseReadFinish ==
  /\ serialActive = Tok("release_read")
  /\ releaseReadPc = "on_page"
  /\ serialActive' = NoTok
  /\ releaseReadPc' = "idle"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, agentAskPc, agentActPc, suspendPc, viewerPc, ctrlPc,
                 ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen,
                 badAgentDispatch, badInputDispatch, closedReopened>>

(* -------------------------------------------------------------------------- *)
(* 6. dispatchInput(c) (browser-session.ts lines 544-557)                     *)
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
                 approval, serialActive, agentAskPc, agentActPc, suspendPc, viewerPc, ctrlPc,
                 ctrlClaimGen, ctrlLeaseGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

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
                 approval, agentAskPc, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, releaseReadPc, badAgentDispatch, closedReopened>>

HumanInputFinish ==
  /\ serialActive = Tok("human_input")
  /\ inputPc = "on_page"
  /\ serialActive' = NoTok
  /\ inputPc' = "idle"
  /\ inputCtrl' = None
  /\ inputGen' = 0
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, agentAskPc, agentActPc, suspendPc, viewerPc, ctrlPc,
                 ctrlClaimGen, ctrlLeaseGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

(* -------------------------------------------------------------------------- *)
(* 7. addViewer / removeViewer (lines 585-601)                                *)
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
                 serialActive, agentAskPc, agentActPc, suspendPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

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
                 approval, agentAskPc, agentActPc, suspendPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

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
  /\ UNCHANGED <<hasViewer, inFlight, claim, claimGen, leaseGen, approval, queue, agentAskPc,
                 agentActPc, suspendPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl,
                 inputGen, releaseReadPc, badAgentDispatch, badInputDispatch>>

ViewerResumeUnpauseFail ==
  /\ serialActive = Tok("viewer_resume")
  /\ viewerPc = "unpausing"
  /\ serialActive' = NoTok
  /\ viewerPc' = "idle"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, hasViewer, inFlight, claim, claimGen, leaseGen,
                 approval, queue, agentAskPc, agentActPc, suspendPc, ctrlPc, ctrlClaimGen,
                 ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

RemoveViewer ==
  /\ hasViewer
  /\ hasViewer' = FALSE
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, container, inFlight, claim, claimGen, leaseGen, approval,
                 queue, serialActive, agentAskPc, agentActPc, suspendPc, viewerPc, ctrlPc,
                 ctrlClaimGen, ctrlLeaseGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

(* -------------------------------------------------------------------------- *)
(* 8. close() (browser-session.ts lines 447-459)                              *)
(* -------------------------------------------------------------------------- *)

\* Lines 450-451: detachApproval(CLOSED) clears the approval without publishing, then
\* dropClaim('closed') publishes one closed update that carries no approval.
CloseSession ==
  /\ mode # "closed"
  /\ claim' = None
  /\ claimGen' = 0
  /\ leaseGen' = 0
  /\ SettleApprovalVars
  /\ TransitionPublishing("closed", approval')
  /\ hasViewer' = FALSE
  /\ ctrlPc' = [c \in Controllers |-> IF ctrlPc[c] = "holding" THEN "idle" ELSE ctrlPc[c]]
  /\ ctrlLeaseGen' = [c \in Controllers |-> 0]
  /\ queue' = Append(queue, Tok("close"))
  /\ UNCHANGED <<container, inFlight, serialActive, agentActPc, suspendPc, viewerPc,
                 ctrlClaimGen, inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch>>

CloseContainer ==
  /\ CanStartSerial(Tok("close"))
  /\ queue' = Tail(queue)
  /\ serialActive' = NoTok
  /\ container' = "closed"
  /\ ClearPulse
  /\ UNCHANGED <<mode, generation, hasViewer, inFlight, claim, claimGen, leaseGen, approval,
                 agentAskPc, agentActPc, suspendPc, viewerPc, ctrlPc, ctrlClaimGen, ctrlLeaseGen,
                 inputPc, inputCtrl, inputGen, releaseReadPc,
                 badAgentDispatch, badInputDispatch, closedReopened>>

Done ==
  /\ mode = "closed"
  /\ container = "closed"
  /\ serialActive = NoTok
  /\ Len(queue) = 0
  /\ UNCHANGED vars

Next ==
  \/ AskApprovalSync
  \/ AskApprovalWakeStart
  \/ AskResumeSerialBegin
  \/ AskResumeUnpauseOk
  \/ AskResumeUnpauseFail
  \/ AskApprovalAfterWake
  \/ ApprovalSettle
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

Spec == Init /\ [][Next]_vars

StateConstraint == generation <= MaxGen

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

\* 1. claim and lease always agree with mode and generation (lines 109, 220-224, 518-520)
ModeClaimConsistency ==
  /\ (claim # None) <=> (mode \in {"pausing_agent", "control"})
  /\ (leaseGen > 0) <=> (mode = "control")
  /\ (mode = "control") => (leaseGen = generation)

\* 2. Agent never executes on page under control, and never dispatches while blocked/closed
NoAgentOnPageUnderControl ==
  /\ ~(mode = "control" /\ agentActPc = "on_page")
  /\ ~badAgentDispatch

\* 3. Human input only dispatches to page under a valid matching control lease
HumanInputValidLease ==
  ~badInputDispatch

\* 4. At most one page operation runs at any instant (serial mutual exclusion)
PageMutualExclusion ==
  /\ ~(agentActPc = "on_page" /\ inputPc = "on_page")
  /\ ~(agentActPc = "on_page" /\ releaseReadPc = "on_page")
  /\ ~(inputPc = "on_page" /\ releaseReadPc = "on_page")

\* 5. A closed session never reopens (lines 202, 291, 294, 413, 418, 422, 426, 451, 506)
ClosedIsTerminal ==
  ~closedReopened

\* 6. No pending approval is held or published to onChange/SSE during takeover (lines 226-237, 498-505)
NoApprovalUnderTakeover ==
  /\ (approval => mode \notin {"pausing_agent", "control"})
  /\ lastPublished # "approval_in_takeover"

\* 7. No pending approval is published to onChange/SSE when closing (lines 226, 450-451)
NoApprovalPublishedOnClose ==
  lastPublished # "approval_in_closed"

\* 8. No pending approval remains installed on a closed session (lines 226, 245, 255, 450)
NoApprovalWhenClosed ==
  approval => mode # "closed"

\* 9. No pending approval on a paused (frozen) session (lines 207, 251-262, 410-435)
NoApprovalWhenPaused ==
  approval => mode # "paused"

\* 10. A paused session always has a frozen container and no active claim (lines 36, 417-435)
PausedContainerFrozenAndUnclaimed ==
  (mode = "paused") => (container = "frozen" /\ claim = None)

\* 11. No page operation ever runs against a frozen container (lines 292-297, 535, 556)
PageActionRequiresRunningContainer ==
  (agentActPc = "on_page" \/ inputPc = "on_page" \/ releaseReadPc = "on_page") =>
    (container = "running")

=============================================================================
