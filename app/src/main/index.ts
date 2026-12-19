import { app, BrowserWindow, dialog, ipcMain, Menu, screen, shell } from "electron";
import type { IpcMainInvokeEvent, MenuItemConstructorOptions } from "electron";
import { copyFile, stat } from "node:fs/promises";
import { homedir, networkInterfaces } from "node:os";
import { basename, join, resolve } from "node:path";
import { MAX_SHARE_BYTES, type ShareKind } from "../core/sharing/share.js";
import { Engine } from "../core/engine/index.js";
import type { EngineConfig } from "../core/engine/index.js";
import type { SettingsDraft } from "../core/settings/schema.js";
import { easymidiTransport } from "../transports/easymidi-transport.js";
import { udpOscTransport } from "../transports/osc-udp.js";
import { applySettings } from "./apply-settings.js";
import { Catalog } from "./catalog.js";
import { EngineHost } from "./engine-host.js";
import { analyzeV1File, importV1File, ImportSerializer } from "./import-v1.js";
import {
  comparePluginVersions,
  detectMa3Installs,
  installFile,
  ma3BaseCandidates,
  readPluginVersion,
  writeGeneratedOscConfig,
} from "./ma3-install.js";
import { consoleImportPath, listRemovableDrives, usbTargetDirs } from "./usb-export.js";
import { MidiLearn } from "./midi-learn.js";
import { MidiPortLister } from "./midi-ports.js";
import { diagnoseUdpPort } from "./port-diagnosis.js";
import { SessionLog } from "./session-log.js";
import { showPhotoCredits } from "./photo-credits.js";
import { launchInstallFor, startUpdates, updatesMenuItems } from "./update-wiring.js";
import type { UpdateService } from "./updater.js";
import { SettingsStore } from "./settings-store.js";
import { importShareFile } from "./share-files.js";
import { writeSupportPackage } from "./support-package.js";
import { draftFromPersisted } from "./snapshot.js";
import { TrafficBuffer } from "./traffic-buffer.js";
import {
  IPC,
  type EditorSaveResult,
  type ExportFileResult,
  type ImportShareOutcome,
  type Notice,
  type PortDiagnosis,
  type SaveDeviceRequest,
  type Snapshot,
} from "../shared/ipc.js";

/**
 * Main-process bootstrap (design → Behaviors 1): single-instance lock,
 * settings, catalog, engine auto-start (before the window — the bridge
 * never waits for the UI), window with hardened defaults, IPC wiring.
 */

// EC-5: a second instance focuses the first one's window and quits.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main();
}

async function main(): Promise<void> {
  let window: BrowserWindow | undefined;
  // PAM-34: created once the window exists; the Help menu reads it lazily.
  let updates: UpdateService | undefined;

  app.on("second-instance", () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  await app.whenReady();

  const userData = app.getPath("userData");
  // Bundled content: repo resources/ in dev, extraResources in the package.
  const bundledRoot = app.isPackaged
    ? join(process.resourcesPath, "resources")
    : resolve(app.getAppPath(), "../resources");

  // Session log (PAM-7 AC-11): lifecycle + errors, never per-message traffic.
  const sessionLog = new SessionLog(join(userData, "logs"));
  await sessionLog.start();
  sessionLog.log(`pam-osc ${app.getVersion()} starting (${process.platform})`);

  const settingsStore = new SettingsStore(userData);
  const catalog = new Catalog({
    bundledDevicesDir: join(bundledRoot, "devices"),
    bundledMappingsDir: join(bundledRoot, "mappings"),
    userDevicesDir: join(userData, "devices"),
    userMappingsDir: join(userData, "mappings"),
  });

  const notices: Notice[] = [];
  const pushNotice = (notice: Notice) => {
    // Reloads re-emit unchanged conditions — exact repeats are dropped so the
    // notices area doesn't fill up with copies of the same message.
    const repeat = notices.some(
      (existing) =>
        existing.severity === notice.severity &&
        existing.source === notice.source &&
        existing.message === notice.message
    );
    if (repeat) return;
    notices.push(notice);
    if (notices.length > 100) notices.shift();
    sessionLog.log(`notice ${notice.severity}${notice.source ? ` [${notice.source}]` : ""}: ${notice.message}`);
    send(IPC.evNotice, notice);
  };
  const send = (channel: string, payload: unknown) => {
    if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
  };

  const loaded = await settingsStore.load();
  if (loaded.notice) pushNotice(loaded.notice);
  await catalog.refresh();
  for (const notice of catalog.notices()) pushNotice(notice);

  const trafficBuffer = new TrafficBuffer((batch) => send(IPC.evTraffic, batch));

  // Port diagnosis (PAM-4 AC-2): runs once per engine run when the console
  // is unreachable or the engine fails to start — the usual suspects are the
  // console-side settings or another app holding our OSC receive port.
  let portDiagnosis: PortDiagnosis | undefined;
  let diagnosing = false;
  const runPortDiagnosis = () => {
    if (diagnosing) return;
    diagnosing = true;
    void diagnoseUdpPort(settingsStore.settings.console.receivePort)
      .then((diagnosis) => {
        portDiagnosis = diagnosis;
        send(IPC.evPortDiagnosis, diagnosis);
      })
      .finally(() => {
        diagnosing = false;
      });
  };
  let lastLoggedConnection: string | undefined;
  const resetPortDiagnosis = () => {
    portDiagnosis = undefined;
    send(IPC.evPortDiagnosis, undefined);
  };

  const engineHost = new EngineHost(new Engine(easymidiTransport, udpOscTransport), {
    onState: (state) => {
      if (state === "starting") resetPortDiagnosis(); // fresh run, fresh diagnosis
      sessionLog.log(`engine ${state}`);
      send(IPC.evEngineState, state);
    },
    onConnection: (status) => {
      if (status.state === "unreachable" && portDiagnosis === undefined) runPortDiagnosis();
      // Quiet live polling (PAM-35 AC-8) repeats the same result every few
      // seconds — the session log records changes only.
      if (status.state !== lastLoggedConnection) sessionLog.log(`console ${status.state}`);
      lastLoggedConnection = status.state;
      send(IPC.evConnection, status);
    },
    onConsoleState: (state) => send(IPC.evConsoleState, state),
    onDevices: (statuses) => send(IPC.evDevices, statuses),
    onIssue: (issue) => {
      // Info-level issues (e.g. "user file overrides bundled" — the expected
      // copy-on-activate state) would re-appear as notices on every engine
      // reload; they stay in the system log, only real problems pop up.
      if (issue.severity !== "info") {
        const source = issue.source?.includes("/") ? basename(issue.source) : issue.source;
        pushNotice({ severity: issue.severity, source, message: issue.message });
      }
      sessionLog.log(
        `${issue.severity}${issue.source ? ` [${issue.source.includes("/") ? basename(issue.source) : issue.source}]` : ""}: ${issue.message}`
      );
      trafficBuffer.push({
        at: Date.now(),
        category: "system",
        source: issue.source,
        text: `${issue.severity}: ${issue.message}`,
      });
    },
    onLog: (line) => {
      sessionLog.log(line);
      trafficBuffer.push({ at: Date.now(), category: "system", text: line });
    },
    onTraffic: (event) =>
      trafficBuffer.push({ at: Date.now(), category: event.direction, source: event.source, text: event.text }),
    onMidiInput: (port, event) => midiLearn.onEngineInput(port, event),
  });

  // MIDI learn (PAM-6 AC-4): taps the engine when it holds the port,
  // otherwise opens the port temporarily for the session.
  const midiLearn = new MidiLearn(
    easymidiTransport,
    () => engineHost.boundInputPorts(),
    (event) => send(IPC.evMidiLearn, event),
    (event) => send(IPC.evMidiActivity, event)
  );

  const engineConfigFrom = (
    console: SettingsDraft["console"],
    mappingIds: string[],
    fixedPage: number | undefined
  ): EngineConfig => ({
    consoleAddress: console.address,
    sendPort: console.sendPort,
    receivePort: console.receivePort,
    sources: catalog.sources(),
    activeMappingIds: mappingIds,
    fixedPage,
  });

  // AC-4: valid persisted settings → the engine starts before the window.
  // Reads the CURRENT settings and skips a running engine: after an abandoned
  // launch install (PAM-34 AC-16) the user may already have saved or started
  // the bridge during the wait (review BUG-8).
  const autoStartFromSaved = async () => {
    const saved = settingsStore.settings;
    if (!settingsStore.hasPersisted || saved.activeMappingIds.length === 0) return;
    if (engineHost.snapshot().engineState !== "stopped") return;
    const error = await engineHost.autoStart(engineConfigFrom(saved.console, saved.activeMappingIds, saved.fixedPage));
    if (error) {
      pushNotice({ severity: "error", message: `engine did not start with the saved settings: ${error}` });
      runPortDiagnosis(); // a blocked receive port is the classic cause (AC-2)
    }
  };
  // PAM-34 AC-15: an update scheduled for this start installs first — the
  // bridge only starts if that install is abandoned (AC-16).
  const launchInstall = launchInstallFor(settingsStore); // computed once (review BUG-11)
  if (!launchInstall) await autoStartFromSaved();

  const midiPorts = new MidiPortLister(easymidiTransport, (ports) => {
    midiLearn.onPortsChanged(ports); // a vanished port ends a learn session
    send(IPC.evMidiPorts, ports);
  });

  async function buildSnapshot(): Promise<Snapshot> {
    // Every catalog change funnels through here — keep the menu's export
    // submenus in sync (PAM-7 AC-14). Hoisted function, defined below.
    rebuildMenu();
    return {
      settings: draftFromPersisted(settingsStore.settings, catalog),
      firstRun: !settingsStore.hasPersisted,
      catalog: catalog.entries(),
      invalidFiles: catalog.invalidFiles(),
      boards: catalog.boards(),
      midiPorts: midiPorts.current(),
      ...engineHost.snapshot(),
      notices: [...notices],
      traffic: trafficBuffer.recent(),
      portDiagnosis,
      onboarding: settingsStore.settings.onboarding,
    };
  }

  // ---- IPC (queries validated at the boundary; the renderer is untrusted) ----
  // Only our own window's main frame may call — anything else is dropped.
  const handle = (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!window || event.sender !== window.webContents) {
        throw new Error("rejected: unknown IPC sender");
      }
      return handler(event, ...args);
    });
  };
  handle(IPC.getSnapshot, () => buildSnapshot());
  handle(IPC.listMidiPorts, () => midiPorts.current());
  handle(IPC.applySettings, async (_event, draft) => {
    const result = await applySettings(draft as SettingsDraft, {
      catalog,
      settingsStore,
      engineHost,
      buildEngineConfig: (validated) =>
        engineConfigFrom(
          validated.console,
          validated.activeMappings.map((mapping) => mapping.id),
          validated.fixedPage
        ),
      buildSnapshot,
    });
    sessionLog.log(result.ok ? "settings applied" : "settings apply rejected (validation)");
    return result;
  });
  handle(IPC.revealMappingsFolder, async () => {
    await shell.openPath(join(userData, "mappings"));
  });
  // PAM-14 (AC-2): the wizard was finished or skipped — stop auto-opening it.
  handle(IPC.setOnboardingCompleted, async () => {
    await settingsStore.setOnboardingCompleted();
    sessionLog.log("onboarding marked complete");
  });

  // ---- PAM-9 MA3 setup assistant ----
  // Bundled files: repo files in dev, extraResources in the package.
  const bundledPluginXml = app.isPackaged
    ? join(process.resourcesPath, "resources", "plugin", "pam-osc.xml")
    : resolve(app.getAppPath(), "../gma3_library/datapools/plugins/pam-osc.xml");
  const bundledOscXml = app.isPackaged
    ? join(process.resourcesPath, "resources", "osc", "pam-osc.xml")
    : resolve(app.getAppPath(), "../gma3_library/inout/osc/pam-osc.xml");
  // PAM-35 AC-5: the OSC config is generated from the user's live values into
  // userData and copied from there — the same installFile() path (exists /
  // replace confirm / manual-copy source) as the bundled plugin.
  const generatedOscDir = join(userData, "generated", "osc");
  const generateOscConfig = async (rawOsc: unknown): Promise<string | { error: string }> => {
    const generated = await writeGeneratedOscConfig(generatedOscDir, rawOsc);
    if ("error" in generated) return generated;
    const { feedbackIp, sendPort, receivePort } = generated.values;
    sessionLog.log(`generated OSC config: feedback to ${feedbackIp}:${receivePort}, console listens on ${sendPort}`);
    return generated.file;
  };
  const detectInstalls = () =>
    detectMa3Installs(
      ma3BaseCandidates(process.platform, process.env as Record<string, string | undefined>, homedir())
    );
  // Non-internal IPv4 addresses + netmask — the OSC destination candidates (AC-5, PAM-35 AC-5).
  const localAddresses = () =>
    Object.values(networkInterfaces())
      .flatMap((addresses) => addresses ?? [])
      .filter((address) => address.family === "IPv4" && !address.internal)
      .map((address) => ({ address: address.address, netmask: address.netmask }));

  handle(IPC.getMa3Setup, async () => ({
    installs: await detectInstalls(),
    bundledVersion: await readPluginVersion(bundledPluginXml),
    localAddresses: localAddresses(),
  }));
  handle(IPC.installMa3Asset, async (_event, rawBase, rawAsset, rawOverwrite, rawOsc) => {
    const base = String(rawBase);
    const asset = rawAsset === "osc" ? "osc" : "plugin";
    // Only bases this app itself detected are valid targets — the renderer
    // can never point the copy at an arbitrary path.
    const install = (await detectInstalls()).find((candidate) => candidate.base === base);
    if (!install) {
      return { status: "error", error: "unknown MA3 folder — reopen the setup guide", target: base };
    }
    const targetDir = asset === "osc" ? install.oscDir : install.pluginsDir;
    let source = bundledPluginXml;
    if (asset === "osc") {
      const generated = await generateOscConfig(rawOsc);
      if (typeof generated !== "string") {
        return {
          status: "error",
          error: generated.error,
          source: generatedOscDir,
          target: join(targetDir, "pam-osc.xml"),
        };
      }
      source = generated;
    }
    const result = await installFile(source, targetDir, rawOverwrite === true);
    sessionLog.log(
      result.status === "installed"
        ? `MA3 ${asset} installed to ${result.target}`
        : `MA3 ${asset} install: ${result.status} (${result.target})`
    );
    return result;
  });
  handle(IPC.revealBundledAsset, async (_event, rawAsset) => {
    if (rawAsset !== "osc") return shell.showItemInFolder(bundledPluginXml);
    // The last generated OSC config (PAM-35) — the bundled default otherwise.
    const generated = join(generatedOscDir, "pam-osc.xml");
    shell.showItemInFolder((await stat(generated).catch(() => undefined)) ? generated : bundledOscXml);
  });

  // ---- PAM-23 USB plugin export ----
  // Copy targets are validated against a fresh drive scan OR a folder the user
  // picked through the native dialog below — the renderer never points the copy
  // at an arbitrary path (mirrors the PAM-9 base check and the PAM-5 file check).
  const pickedUsbFolders = new Set<string>();
  handle(IPC.listRemovableDrives, async () => ({
    drives: await listRemovableDrives(process.platform),
    bundledVersion: await readPluginVersion(bundledPluginXml),
  }));
  handle(IPC.chooseUsbFolder, async () => {
    if (!window) return { status: "canceled" };
    const picked = await dialog.showOpenDialog(window, {
      title: "Choose a USB stick or folder",
      properties: ["openDirectory", "createDirectory"],
    });
    const dir = picked.filePaths[0];
    if (picked.canceled || !dir) return { status: "canceled" };
    pickedUsbFolders.add(dir);
    return { status: "chosen", path: dir };
  });
  handle(IPC.copyPluginToUsb, async (_event, rawDriveId, rawOverwrite, rawOsc) => {
    const driveId = String(rawDriveId);
    const overwrite = rawOverwrite === true;
    const { pluginsDir, oscDir } = usbTargetDirs(driveId);
    const pluginTarget = join(pluginsDir, "pam-osc.xml");
    const oscTarget = join(oscDir, "pam-osc.xml");
    // Security gate: the target must be a currently-detected removable drive or
    // a dialog-picked folder from this session.
    const known =
      pickedUsbFolders.has(driveId) ||
      (await listRemovableDrives(process.platform)).some((drive) => drive.id === driveId);
    if (!known) {
      return { status: "error", error: "unknown drive — rescan and pick it again", pluginTarget, oscTarget };
    }
    // Check BOTH targets up front so a single confirm covers both copies (AC-5)
    // — otherwise an existing OSC config could be skipped while we still report
    // "copied".
    if (!overwrite) {
      const pluginExists = (await stat(pluginTarget).catch(() => undefined)) !== undefined;
      const oscExists = (await stat(oscTarget).catch(() => undefined)) !== undefined;
      if (pluginExists || oscExists) {
        return {
          status: "exists",
          existingPluginVersion: pluginExists ? await readPluginVersion(pluginTarget) : undefined,
        };
      }
    }
    // Nothing to protect (or the user confirmed) — copy both. The OSC config is
    // generated for the remote console first (PAM-35 AC-5).
    const generatedOsc = await generateOscConfig(rawOsc);
    if (typeof generatedOsc !== "string") {
      return { status: "error", error: generatedOsc.error, pluginTarget, oscTarget };
    }
    const pluginResult = await installFile(bundledPluginXml, pluginsDir, true);
    if (pluginResult.status === "error") {
      return { status: "error", error: pluginResult.error, pluginTarget, oscTarget };
    }
    const oscResult = await installFile(generatedOsc, oscDir, true);
    if (oscResult.status === "error") {
      return { status: "error", error: oscResult.error, pluginTarget, oscTarget };
    }
    sessionLog.log(`USB export: copied plugin + OSC config to ${driveId}`);
    return { status: "copied", pluginTarget, oscTarget, consolePath: consoleImportPath() };
  });

  // AC-9 (PAM-9): surface a "plugin update available" notice at startup for a
  // detected local install older than the bundled plugin — without the user
  // opening the setup assistant. De-duped by pushNotice; fire-and-forget.
  void (async () => {
    const bundledVersion = await readPluginVersion(bundledPluginXml);
    if (!bundledVersion) return;
    const installs = await detectInstalls();
    const outdated = installs.some(
      (install) => install.installedVersion && comparePluginVersions(install.installedVersion, bundledVersion) < 0
    );
    if (outdated) {
      pushNotice({
        severity: "info",
        source: "MA3 plugin",
        message: `MA3 plugin update available — ${bundledVersion} is newer than the plugin installed in onPC on this computer.`,
        action: "update-ma3-plugin",
      });
    }
  })();
  // BUG-7: both mutate the catalog — rebuild the menu's Export submenus so
  // they don't rely on the renderer's follow-up getSnapshot to stay fresh.
  handle(IPC.duplicateMapping, async (_event, id) => {
    const result = await catalog.duplicate(String(id));
    if (!("error" in result)) rebuildMenu();
    return result;
  });
  handle(IPC.createMapping, async (_event, rawRequest) => {
    const request = rawRequest as { deviceDefinitionId?: unknown; name?: unknown };
    if (typeof request?.deviceDefinitionId !== "string" || typeof request.name !== "string") {
      return { error: "invalid create request" };
    }
    const result = await catalog.createMapping(request.deviceDefinitionId, request.name);
    if (!("error" in result)) rebuildMenu();
    return result;
  });
  handle(IPC.deleteMapping, async (_event, id) => {
    const result = await catalog.deleteMapping(String(id));
    if ("ok" in result) rebuildMenu();
    return result;
  });
  handle(IPC.deleteDevice, async (_event, id) => {
    const result = await catalog.deleteDevice(String(id));
    if ("ok" in result) rebuildMenu();
    return result;
  });

  // ---- v1 mapping import (PAM-5) ----
  // Import only accepts paths this dialog handed out — the renderer never
  // gets to point the main process at an arbitrary file.
  const pickedV1Files = new Set<string>();
  handle(IPC.pickV1MappingFile, async () => {
    if (!window) return { status: "canceled" };
    const picked = await dialog.showOpenDialog(window, {
      title: "Import v1 mapping",
      filters: [{ name: "v1 mapping (JSON)", extensions: ["json"] }],
      properties: ["openFile"],
    });
    const filePath = picked.filePaths[0];
    if (picked.canceled || !filePath) return { status: "canceled" };
    const result = await analyzeV1File(filePath);
    if (result.status === "ok") pickedV1Files.add(result.filePath);
    return result;
  });
  // Imports run one at a time (review BUG-2) — see ImportSerializer.
  const importSerializer = new ImportSerializer();
  handle(IPC.importV1Mapping, (_event, rawRequest) => {
    const request = rawRequest as { filePath?: unknown; deviceDefinitionId?: unknown; name?: unknown };
    if (
      typeof request?.filePath !== "string" ||
      typeof request.deviceDefinitionId !== "string" ||
      typeof request.name !== "string"
    ) {
      return { ok: false, error: "invalid import request" };
    }
    if (!pickedV1Files.has(request.filePath)) {
      return { ok: false, error: "pick the v1 file via the import dialog first" };
    }
    const { filePath, deviceDefinitionId, name } = request;
    return importSerializer.run(async () => {
      const result = await importV1File({ filePath, deviceDefinitionId, name }, catalog);
      // BUG-5: v1 imports belong in the support log like every other import.
      sessionLog.log(result.ok ? `imported v1 mapping "${result.entry.id}"` : `v1 import failed: ${result.error}`);
      rebuildMenu(); // BUG-7: the new mapping must appear in the Export submenu
      return result;
    });
  });

  // ---- sharing: single-file export/import + support package (PAM-7) ----
  // Export copies the real loaded file's bytes (AC-1/AC-8); the extension
  // filters pickers only — imports detect the kind from content (AC-12/13).
  const exportShare = async (kind: ShareKind, id: string): Promise<ExportFileResult> => {
    if (!window) return { status: "canceled" };
    const source = kind === "mapping" ? catalog.mappingFile(id) : catalog.deviceFile(id);
    if (!source) return { status: "error", error: `${kind} "${id}" not found` };
    const extension = kind === "mapping" ? "mapping" : "device";
    const picked = await dialog.showSaveDialog(window, {
      title: kind === "mapping" ? "Export mapping" : "Export board",
      defaultPath: `${id}.${extension}`,
      filters: [{ name: `pam-osc ${extension} file`, extensions: [extension] }],
    });
    if (picked.canceled || !picked.filePath) return { status: "canceled" };
    try {
      const info = await stat(source.file);
      // AC-5 export side: never produce a file the loader would refuse.
      if (info.size > MAX_SHARE_BYTES) {
        return { status: "error", error: "refusing to export — the file exceeds the 1 MB share cap" };
      }
      await copyFile(source.file, picked.filePath);
    } catch {
      return { status: "error", error: "could not write the export file" };
    }
    sessionLog.log(`exported ${kind} "${id}"`);
    return { status: "saved", file: picked.filePath };
  };
  handle(IPC.exportMapping, (_event, id) => exportShare("mapping", String(id)));
  handle(IPC.exportDevice, (_event, id) => exportShare("device", String(id)));

  const importShare = async (kind: ShareKind): Promise<ImportShareOutcome> => {
    if (!window) return { canceled: true };
    const extension = kind === "mapping" ? "mapping" : "device";
    const picked = await dialog.showOpenDialog(window, {
      title: kind === "mapping" ? "Import mapping" : "Import board",
      // AC-12: the custom extension filters the picker; .json stays accepted
      // for hand-copied files. The content check decides what it really is.
      filters: [{ name: `pam-osc ${extension} file (.${extension}, .json)`, extensions: [extension, "json"] }],
      properties: ["openFile"],
    });
    const filePath = picked.filePaths[0];
    if (picked.canceled || !filePath) return { canceled: true };
    const result = await importSerializer.run(() => importShareFile(kind, filePath, catalog));
    sessionLog.log(
      result.ok
        ? `imported ${result.kind} "${result.id}"${result.renamed ? " (renamed — id was taken)" : ""}`
        : `${kind} import failed: ${result.error}`
    );
    return result;
  };
  handle(IPC.importMappingFile, () => importShare("mapping"));
  handle(IPC.importDeviceFile, () => importShare("device"));

  // Native application menu (PAM-7 AC-14): File carries the sharing actions;
  // the export submenus mirror the current catalog, so the menu is rebuilt
  // by buildSnapshot() — the single choke point every catalog change passes.
  const menuImport = (kind: ShareKind) => {
    void importShare(kind).then(async (result) => {
      if ("canceled" in result) return;
      if (!result.ok) {
        pushNotice({ severity: "error", message: result.error });
        return;
      }
      pushNotice({
        severity: "info",
        message: `imported ${result.kind === "mapping" ? "mapping" : "board"} "${result.name}" as ${result.id}${
          result.renamed ? " (id was taken — renamed)" : ""
        }`,
      });
      if (result.caution) pushNotice({ severity: "warning", message: result.caution });
      send(IPC.evCatalogChanged, await buildSnapshot());
    });
  };
  const menuExport = (kind: ShareKind, id: string) => {
    void exportShare(kind, id).then((result) => {
      if (result.status === "error") pushNotice({ severity: "error", message: result.error });
      else if (result.status === "saved") pushNotice({ severity: "info", message: `exported to ${result.file}` });
    });
  };
  function rebuildMenu(): void {
    const entries = catalog.entries();
    const boards = catalog.boards();
    const fileMenu: MenuItemConstructorOptions = {
      label: "File",
      submenu: [
        { label: "Import Mapping…", click: () => menuImport("mapping") },
        { label: "Import Board…", click: () => menuImport("device") },
        { type: "separator" },
        {
          label: "Export Mapping",
          enabled: entries.length > 0,
          submenu: entries.map((entry) => ({
            label: `${entry.name} (${entry.boardName})`,
            click: () => menuExport("mapping", entry.id),
          })),
        },
        {
          label: "Export Board",
          enabled: boards.length > 0,
          submenu: boards.map((board) => ({ label: board.name, click: () => menuExport("device", board.id) })),
        },
        { type: "separator" },
        {
          label: "Export Support Package…",
          click: () => {
            void exportSupportPackageToPickedFile().then((result) => {
              if (result.status === "error") pushNotice({ severity: "error", message: result.error });
              else if (result.status === "saved") {
                pushNotice({ severity: "info", message: `support package saved to ${result.file}` });
              }
            });
          },
        },
        ...(process.platform === "darwin"
          ? []
          : [{ type: "separator" } as MenuItemConstructorOptions, { role: "quit" } as MenuItemConstructorOptions]),
      ],
    };
    const template: MenuItemConstructorOptions[] = [
      ...(process.platform === "darwin" ? [{ role: "appMenu" } as MenuItemConstructorOptions] : []),
      fileMenu,
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
      // PAM-34: updates live here, not in the Setup view.
      {
        role: "help",
        submenu: [
          ...updatesMenuItems(() => updates, () => window),
          { type: "separator" },
          // PAM-21: CC attribution for the bundled board photos.
          { label: "Board Photo Credits…", click: () => void showPhotoCredits(window, bundledRoot) },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }
  rebuildMenu();

  async function exportSupportPackageToPickedFile(): Promise<ExportFileResult> {
    if (!window) return { status: "canceled" };
    const picked = await dialog.showSaveDialog(window, {
      title: "Export support package",
      defaultPath: `pam-osc-support-${new Date().toISOString().slice(0, 10)}.zip`,
      filters: [{ name: "zip archive", extensions: ["zip"] }],
    });
    if (picked.canceled || !picked.filePath) return { status: "canceled" };
    await sessionLog.flush();
    const files = catalog.allFiles();
    try {
      await writeSupportPackage(picked.filePath, {
        devices: files.devices,
        mappings: files.mappings,
        invalidFiles: catalog.invalidUserFiles(),
        settingsFile: join(userData, "settings.json"),
        logFiles: [sessionLog.filePath, sessionLog.previousPath],
        manifest: {
          app: "pam-osc",
          version: app.getVersion(),
          exportedAt: new Date().toISOString(),
          platform: process.platform,
          devices: files.devices.length,
          mappings: files.mappings.length,
        },
      });
    } catch {
      return { status: "error", error: "could not write the support package" };
    }
    sessionLog.log("exported support package");
    return { status: "saved", file: picked.filePath };
  }
  handle(IPC.exportSupportPackage, () => exportSupportPackageToPickedFile());

  // ---- visual mapping editor (PAM-6) ----
  const activeIds = () => new Set(settingsStore.settings.activeMappingIds);
  handle(IPC.getMappingForEdit, (_event, id) => catalog.mappingForEdit(String(id)));
  handle(IPC.getDeviceDefinitionForEdit, (_event, id) => catalog.deviceForEdit(String(id), activeIds()));
  handle(IPC.getDeviceImage, (_event, id) => catalog.deviceImage(String(id)));
  handle(IPC.getDefinitionUsage, (_event, id) => catalog.definitionUsage(String(id), activeIds()));

  // Editor saves reuse the PAM-3 apply transaction for the engine reload
  // (design → Save → validate → reload): same stop→start, same rollback.
  const reloadEngineIfNeeded = async (needed: boolean): Promise<Notice[]> => {
    if (!needed || engineHost.snapshot().engineState === "stopped") return [];
    const settings = settingsStore.settings;
    const outcome = await engineHost.apply(
      engineConfigFrom(settings.console, settings.activeMappingIds, settings.fixedPage)
    );
    if (outcome.ok) return [];
    return [
      {
        severity: "error",
        message: outcome.rolledBack
          ? `the saved files did not apply — the engine keeps running with the previous state: ${outcome.error}`
          : `engine restart failed after saving: ${outcome.error}`,
      },
    ];
  };

  handle(IPC.saveMapping, async (_event, draft): Promise<EditorSaveResult> => {
    const result = await catalog.saveMapping(draft);
    if (!result.ok) return result;
    sessionLog.log(`saved mapping "${result.id}"`);
    const notices = await reloadEngineIfNeeded(settingsStore.settings.activeMappingIds.includes(result.id));
    for (const notice of notices) pushNotice(notice);
    return { ok: true, id: result.id, snapshot: await buildSnapshot(), notices };
  });

  handle(IPC.saveDeviceDefinition, async (_event, rawRequest): Promise<EditorSaveResult> => {
    const request = rawRequest as SaveDeviceRequest;
    if (typeof request !== "object" || request === null || !Array.isArray(request.retargetMappingIds)) {
      return { ok: false, errors: [{ path: "", message: "invalid save request" }] };
    }
    const result = await catalog.saveDeviceDefinition({
      draft: request.draft,
      retargetMappingIds: request.retargetMappingIds.map(String),
      createNew: request.createNew === true,
    });
    if (!result.ok) return result;
    sessionLog.log(`saved board "${result.id}"`);

    const notices: Notice[] = [];
    if (result.rewrittenMappings.length > 0) {
      notices.push({
        severity: "info",
        message: `updated mapping file(s) along with the board: ${result.rewrittenMappings.join(", ")}`,
      });
    }
    const active = activeIds();
    const affectsEngine =
      catalog.definitionUsage(result.id, active).some((ref) => ref.active) ||
      result.rewrittenMappings.some((id) => active.has(id));
    notices.push(...(await reloadEngineIfNeeded(affectsEngine)));
    for (const notice of notices) pushNotice(notice);
    return { ok: true, id: result.id, snapshot: await buildSnapshot(), notices };
  });

  handle(IPC.startMidiLearn, (_event, port) => {
    if (typeof port !== "string" || port.length === 0) return { ok: false, error: "no MIDI input port given" };
    return midiLearn.start(port);
  });
  handle(IPC.cancelMidiLearn, () => midiLearn.cancel());
  handle(IPC.startMidiIndicate, (_event, port) => {
    if (typeof port !== "string" || port.length === 0) return { ok: false, error: "no MIDI input port given" };
    return midiLearn.startIndicate(port);
  });
  handle(IPC.stopMidiIndicate, () => midiLearn.cancel());

  // ---- diagnostics & engine control (PAM-4) ----
  handle(IPC.startEngine, async () => {
    if (engineHost.snapshot().engineState !== "stopped") return { ok: false, error: "engine is already running" };
    const settings = settingsStore.settings;
    if (settings.activeMappingIds.length === 0) {
      return { ok: false, error: "no active mappings configured — add a device under Setup first" };
    }
    const error = await engineHost.autoStart(
      engineConfigFrom(settings.console, settings.activeMappingIds, settings.fixedPage)
    );
    if (error) runPortDiagnosis();
    return error ? { ok: false, error } : { ok: true };
  });
  handle(IPC.stopEngine, () => engineHost.stop());
  handle(IPC.checkConnection, (_event, rawOptions) => {
    // PAM-35 AC-8: the setup guide's live polling is quiet — it keeps the
    // existing diagnosis instead of re-running it every few seconds.
    const quiet =
      typeof rawOptions === "object" && rawOptions !== null && (rawOptions as { quiet?: unknown }).quiet === true;
    if (!quiet) resetPortDiagnosis(); // a re-check earns a fresh diagnosis if it fails again
    engineHost.checkConnection({ quiet });
  });
  handle(IPC.runOutputTest, (_event, mappingId) => engineHost.outputTest(String(mappingId)));
  handle(IPC.uninstallFromConsole, () => engineHost.uninstallFromConsole());

  // ---- window ----
  // Saved bounds from a since-disconnected display would restore the window
  // off-screen: only reuse the position when it still intersects a display.
  const saved = settingsStore.settings.ui?.windowBounds;
  const onScreen =
    saved !== undefined &&
    screen.getAllDisplays().some((display) => {
      const area = display.workArea;
      return (
        saved.x < area.x + area.width &&
        saved.x + saved.width > area.x &&
        saved.y < area.y + area.height &&
        saved.y + saved.height > area.y
      );
    });
  const bounds = onScreen ? saved : undefined;
  window = new BrowserWindow({
    width: bounds?.width ?? saved?.width ?? 980,
    height: bounds?.height ?? saved?.height ?? 720,
    x: bounds?.x,
    y: bounds?.y,
    minWidth: 720,
    minHeight: 520,
    show: false,
    backgroundColor: "#141416",
    title: "pam-osc",
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  // The renderer is local display code — it never opens windows or navigates.
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    const devServer = process.env["ELECTRON_RENDERER_URL"];
    if (!(devServer && url.startsWith(devServer)) && !url.startsWith("file://")) {
      event.preventDefault();
    }
  });

  window.once("ready-to-show", () => window?.show());
  window.on("close", () => {
    if (!window) return;
    void settingsStore.saveWindowBounds(window.getBounds());
  });
  window.on("closed", () => {
    midiPorts.stop();
    midiLearn.shutdown();
    window = undefined;
  });

  midiPorts.start();

  // PAM-34: IPC handlers must exist before the renderer asks (review BUG-3);
  // the first network check still waits 30 s, so start-up is never delayed.
  updates = startUpdates({
    getWindow: () => window,
    settingsStore,
    log: (line) => sessionLog.log(line),
    onPreferencesChanged: () => rebuildMenu(),
    launchInstall,
    onLaunchInstallAbandoned: () => void autoStartFromSaved(),
  });
  rebuildMenu();

  if (process.env["ELECTRON_RENDERER_URL"]) {
    await window.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    await window.loadFile(join(import.meta.dirname, "../renderer/index.html"));
  }

  // The bridge is the app: closing the window stops the engine and quits
  // (a background/tray mode is a later feature — see docs/ideas.md).
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", () => {
    sessionLog.logSyncFinal("session ending"); // sync — the async queue may not drain before exit (BUG-6)
    trafficBuffer.stop();
    void engineHost.shutdown();
  });
}
