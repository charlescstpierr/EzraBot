import { expect, test } from "@playwright/test";
import type {
  TaskCallView,
  TaskStatus,
  TaskStep,
  TaskView,
} from "../server/src/protocol";
import { stepChain } from "../src/documents/model";

const call = (
  n: number,
  step: TaskStep,
  state: TaskCallView["state"],
): TaskCallView => ({
  workId: step === "review" ? "w-review" : "w-author",
  botId: step === "review" ? "nova" : "mino",
  n,
  step,
  state,
  continued: false,
  taskRevision: 1,
  baseVersionN: null,
  turnAccepted: state !== "failed",
  error: null,
  startedAt: "2026-12-15T10:00:00.000Z",
  finishedAt: null,
});

const relay = (status: TaskStatus, calls: TaskCallView[]): TaskView => ({
  id: "task",
  requestMessageId: "message",
  threadBotId: "mino",
  authorBotId: "mino",
  reviewerBotId: "nova",
  plan: "relay",
  revision: 1,
  goal: "Plan synthétique",
  continuations: 0,
  maxCalls: 3,
  status,
  canContinue: false,
  authorWorkId: "w-author",
  reviewWorkId: "w-review",
  calls,
  events: [],
  handoffs: [],
  proposals: [],
  progress: null,
  createdAt: "2026-12-15T10:00:00.000Z",
  updatedAt: "2026-12-15T10:00:00.000Z",
});

const shape = (task: TaskView) =>
  stepChain(task).map(({ step, state, calls }) => [step, state, calls]);

test("une relance remplace l’échec dans la même étape et garde le nombre d’appels", () => {
  const retrying = relay("running", [
    call(1, "draft", "failed"),
    call(2, "draft", "running"),
  ]);
  expect(shape(retrying)).toEqual([
    ["draft", "running", 2],
    ["review", "planned", 0],
    ["synthesis", "planned", 0],
  ]);
  expect(retrying.calls).toHaveLength(2);

  expect(
    shape(
      relay("finished", [
        call(1, "draft", "interrupted"),
        call(2, "draft", "succeeded"),
        call(3, "review", "succeeded"),
        call(4, "synthesis", "succeeded"),
      ]),
    ),
  ).toEqual([
    ["draft", "succeeded", 2],
    ["review", "succeeded", 1],
    ["synthesis", "succeeded", 1],
  ]);
});

test("une étape arrêtée garde son état réel : interruption, échec ou annulation", () => {
  expect(
    shape(
      relay("stopped", [
        call(1, "draft", "succeeded"),
        call(2, "review", "interrupted"),
      ]),
    ),
  ).toEqual([
    ["draft", "succeeded", 1],
    ["review", "interrupted", 1],
    ["synthesis", "planned", 0],
  ]);
  expect(shape(relay("stopped", [call(1, "draft", "failed")]))[0]).toEqual([
    "draft",
    "failed",
    1,
  ]);
});

test("un travail annulé ou validé n’annonce aucune étape future", () => {
  expect(
    shape(
      relay("cancelled", [
        call(1, "draft", "failed"),
        call(2, "draft", "cancelled"),
      ]),
    ),
  ).toEqual([["draft", "cancelled", 2]]);
  expect(shape(relay("validated", [call(1, "draft", "succeeded")]))).toEqual([
    ["draft", "succeeded", 1],
  ]);
});

test("une nouvelle passe apparaît à sa place réelle, puis le reste du plan", () => {
  expect(
    shape(
      relay("running", [
        call(1, "draft", "succeeded"),
        call(2, "revise", "running"),
      ]),
    ),
  ).toEqual([
    ["draft", "succeeded", 1],
    ["revise", "running", 1],
    ["review", "planned", 0],
    ["synthesis", "planned", 0],
  ]);
});

test("deux passes distinctes gardent chacune leur état, une relance garde sa ligne", () => {
  const first = call(1, "draft", "succeeded");
  const pass = (n: number, state: TaskCallView["state"]) => ({
    ...call(n, "revise", state),
    continued: true,
  });
  const solo = (calls: TaskCallView[]) => ({
    ...relay("running", [first, ...calls]),
    plan: "solo" as const,
    reviewerBotId: null,
    reviewWorkId: null,
    continuations: 2,
  });
  for (const state of ["running", "failed", "succeeded"] as const) {
    expect(shape(solo([pass(2, "succeeded"), pass(3, state)]))).toEqual([
      ["draft", "succeeded", 1],
      ["revise", "succeeded", 1],
      ["revise", state, 1],
    ]);
  }
  expect(shape(solo([pass(2, "failed"), pass(3, "running")]))).toEqual([
    ["draft", "succeeded", 1],
    ["revise", "running", 2],
  ]);
});
