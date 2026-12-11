import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import { FIRST_BOOT_TIMING, type StockProbe, waitForStock } from "./firstBoot.ts";

/** A stock engine whose state the test sets as its clock advances. */
const fakeStock = () => {
  const state = {
    started: false,
    settled: 0,
    pendingScripts: 0,
    outstanding: undefined as string | undefined,
  };
  const probe: StockProbe = {
    started: Effect.sync(() => state.started),
    settlement: Effect.sync(() => ({
      settled: state.settled,
      pendingScripts: state.pendingScripts,
    })),
    outstanding: Effect.sync(() => state.outstanding),
  };
  return { state, probe };
};

const running = <A, E>(fiber: Fiber.Fiber<A, E>) => fiber.pollUnsafe() === undefined;

describe("waitForStock", () => {
  it.effect("waits for start, then for settlements to hold still across a full sweep", () =>
    Effect.gen(function* () {
      const { state, probe } = fakeStock();
      const fiber = yield* waitForStock(probe, FIRST_BOOT_TIMING).pipe(Effect.forkChild);

      yield* TestClock.adjust("3 minutes");
      expect(running(fiber)).toBe(true);
      state.started = true;
      state.settled = 1;
      // Settlements keep arriving and a script stays queued for a while after start.
      yield* TestClock.adjust("1 minute");
      state.settled = 5;
      state.pendingScripts = 1;
      yield* TestClock.adjust("1 minute");
      state.pendingScripts = 0;
      yield* TestClock.adjust("89 seconds");
      expect(running(fiber)).toBe(true);
      yield* TestClock.adjust("3 seconds");
      const exit = fiber.pollUnsafe();
      expect(exit !== undefined && Exit.isSuccess(exit)).toBe(true);
    }),
  );

  it.effect("refuses when stock does not start in time", () =>
    Effect.gen(function* () {
      const { probe } = fakeStock();
      const fiber = yield* waitForStock(probe, FIRST_BOOT_TIMING).pipe(
        Effect.flip,
        Effect.forkChild,
      );

      yield* TestClock.adjust("59 minutes");
      expect(running(fiber)).toBe(true);
      yield* TestClock.adjust("2 minutes");
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({ report: ["First boot: engine did not start in time"] });
    }),
  );

  it.effect("refuses naming the recovery check that never clears", () =>
    Effect.gen(function* () {
      const { state, probe } = fakeStock();
      state.started = true;
      state.outstanding = "runtime";
      const fiber = yield* waitForStock(probe, FIRST_BOOT_TIMING).pipe(
        Effect.flip,
        Effect.forkChild,
      );

      yield* TestClock.adjust("19 minutes");
      expect(running(fiber)).toBe(true);
      yield* TestClock.adjust("2 minutes");
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({ report: ["First boot: recovery check runtime outstanding"] });
    }),
  );

  it.effect("refuses when settlements never stop changing", () =>
    Effect.gen(function* () {
      const { state, probe } = fakeStock();
      state.started = true;
      const fiber = yield* waitForStock(probe, FIRST_BOOT_TIMING).pipe(
        Effect.flip,
        Effect.forkChild,
      );

      for (let minute = 0; minute < 21; minute++) {
        state.settled += 1;
        yield* TestClock.adjust("1 minute");
      }
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({ report: ["First boot: settlements did not stabilise"] });
    }),
  );
});
