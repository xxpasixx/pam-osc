import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { parseUninstallReport } from "./feedback-router.js";
import { FakeMidiTransport, FakeOscTransport } from "../../testing/fake-transports.js";
import { testConfig, writeFixtures, TEST_PORT } from "../../testing/fixtures.js";
import type { FormatSource } from "../format/index.js";
import { waitFor } from "../../testing/virtual-midi.js";

/**
 * PAM-18 AC-5, engine side: "Remove pam-osc from console" sends the plugin's
 * uninstall argument and resolves on its /status/uninstalled report. The
 * console side (what gets deleted, in which order) lives in pam-OSC.lua —
 * covered by the Lua tests + onPC verification.
 */

let sources: FormatSource[];

beforeAll(async () => {
  sources = await writeFixtures();
});

let active: Engine | undefined;

async function startedEngine(): Promise<{ engine: Engine; osc: FakeOscTransport }> {
  const midi = new FakeMidiTransport();
  midi.ports = { inputs: [TEST_PORT], outputs: [TEST_PORT] };
  const osc = new FakeOscTransport();
  const engine = new Engine(midi, osc);
  await engine.start(testConfig(sources));
  await waitFor(() =>
    osc
      .socket()
      .commands()
      .some((command) => command.includes("forceReload"))
  );
  osc.socket().sent.length = 0;
  active = engine;
  return { engine, osc };
}

afterEach(async () => {
  await active?.stop();
  active = undefined;
});

const uninstallCommand = 'Plugin "pam-osc" "uninstall"';

function report(quickkeys: number, macro: number) {
  return [
    { type: "integer" as const, value: quickkeys },
    { type: "integer" as const, value: macro },
  ];
}

describe("Remove pam-osc from console (PAM-18 AC-5)", () => {
  it("sends the plugin's uninstall argument and resolves with the plugin's report", async () => {
    const { engine, osc } = await startedEngine();
    const pending = engine.uninstallFromConsole();
    await waitFor(() => osc.socket().commands().includes(uninstallCommand));
    osc.socket().inject({ address: "/status/uninstalling", args: [{ type: "integer", value: 1 }] });
    osc.socket().inject({ address: "/status/uninstalled", args: report(110, 1) });
    await expect(pending).resolves.toEqual({ ok: true, quickkeysRemoved: 110, macroRemoved: true });
  });

  it("reports an error when the console never answers (old plugin, no command line)", async () => {
    const { engine } = await startedEngine();
    const result = await engine.uninstallFromConsole();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("2.0.0.7");
  });

  it("after the plugin acknowledged, a missing report is 'unknown', not 'not removed'", async () => {
    const { engine, osc } = await startedEngine();
    const pending = engine.uninstallFromConsole();
    await waitFor(() => osc.socket().commands().includes(uninstallCommand));
    osc.socket().inject({ address: "/status/uninstalling", args: [{ type: "integer", value: 1 }] });
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.unknown).toBe(true);
      expect(result.error).toContain("command line feedback");
    }
  });

  it("refuses a second request while one is pending", async () => {
    const { engine, osc } = await startedEngine();
    const first = engine.uninstallFromConsole();
    await expect(engine.uninstallFromConsole()).resolves.toEqual({
      ok: false,
      error: "removal already in progress",
    });
    osc.socket().inject({ address: "/status/uninstalled", args: report(0, 0) });
    await expect(first).resolves.toEqual({ ok: true, quickkeysRemoved: 0, macroRemoved: false });
  });

  it("ignores a report nobody asked for", async () => {
    const { engine, osc } = await startedEngine();
    osc.socket().inject({ address: "/status/uninstalled", args: report(3, 1) });
    const result = await engine.uninstallFromConsole();
    expect(result.ok).toBe(false);
  });

  it("resolves a pending request with an error when the bridge stops", async () => {
    const { engine } = await startedEngine();
    const pending = engine.uninstallFromConsole();
    await engine.stop();
    active = undefined;
    await expect(pending).resolves.toEqual({ ok: false, error: "the bridge stopped before the console answered" });
  });

  it("refuses when the engine is not running", async () => {
    const engine = new Engine(new FakeMidiTransport(), new FakeOscTransport());
    await expect(engine.uninstallFromConsole()).resolves.toEqual({ ok: false, error: "engine is not running" });
  });
});

describe("parseUninstallReport", () => {
  it("reads the plugin's two integers", () => {
    expect(parseUninstallReport([110, 1])).toEqual({ quickkeysRemoved: 110, macroRemoved: true });
    expect(parseUninstallReport([0, 0])).toEqual({ quickkeysRemoved: 0, macroRemoved: false });
  });
  it("ignores malformed reports instead of faking a success", () => {
    for (const bad of [[], [5], ["5", 1], [-1, 1], [1.5, 1], [2, 2], [2, "1"]]) {
      expect(parseUninstallReport(bad)).toBeUndefined();
    }
  });
});
