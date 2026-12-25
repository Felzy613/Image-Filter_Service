//
//  UpdateScheduler.swift
//  Image-Filter_Service
//
//  Runs the self-updater inside the always-on LaunchAgent watcher (launched with `--start-server-only`,
//  an argument name kept from when the watcher also ran the filter server).
//
//  It is invisible on purpose: no window, no notice, no sound, no Dock icon. The only trace of an
//  update is that the version number shown in the extension's popup goes up. (The one exception is
//  asked for: "Check for updates" in that popup, which shows what this says, see UpdateSignal.) So:
//    - checking and downloading happen quietly in the background, whenever (or at once, on request);
//    - the verified update is only INSTALLED while no Safari window and no Safari web app is open
//      (UpdateGate), which means Safari restarts on the new version and no page is ever swapped out
//      from under the user. If Safari is open for days, the update just waits;
//    - installing ends with the watcher being restarted by launchd (its KeepAlive), now running
//      from the new app. That takes a moment and shows nothing.
//
//  Quitting Safari and opening it again takes a person about a second, so nothing may wait once
//  Safari has closed: the install starts at once and the watcher restarts right after it. The restart
//  belongs to it: the new app's first start makes Launch Services register the extension again, and a
//  Safari that is already open then drops the extension and loads it again (~0.3 s without a filter).
//  What is slow (download, checks, macOS's scan of the new app) is done before, while Safari is open.
//

import Cocoa
import os.log

@MainActor final class UpdateScheduler {
    private let logger = Logger(subsystem: "FelzyTech.Image-Filter-Service", category: "UpdateScheduler")
    private let service: UpdateService
    private let safariRunning: () -> Bool
    private let restart: (() -> Void)?

    private var timer: Timer?
    private var working = false
    private let startedAt = Date()
    private var nextInstallAttempt = Date.distantPast
    private var requests: UpdateSignal.Listener?
    private var lastRequestedCheck = Date.distantPast
    private var scannedVersion: String?

    /// `restart` replaces the real restart into the new version (tests only).
    init(service: UpdateService, safariRunning: @escaping () -> Bool, restart: (() -> Void)? = nil) {
        self.service = service
        self.safariRunning = safariRunning
        self.restart = restart
    }

    func start() {
        if let why = service.disabledReason {
            logger.info("Self-update is off: \(why, privacy: .public)")
            return
        }
        // "Check for updates" in the extension's popup.
        requests = UpdateSignal.Listener { [weak self] in self?.checkRequested() }
        service.onDownload = { [weak self] version in
            DispatchQueue.main.async { self?.requests?.publish(.downloading, version: version) }
        }
        // One cheap tick a minute (a clock comparison and a small file read) covers every case:
        // a check that is due, an install that was waiting for Safari to close, a retry.
        let timer = Timer(timeInterval: 60, repeats: true) { [weak self] _ in self?.tick() }
        timer.tolerance = 10
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        // The watcher that starts right after an update sweeps away the replaced copy's registrations:
        // Launch Services registers the renamed old bundle again a moment after the swap.
        let service = self.service
        Task.detached(priority: .utility) {
            for seconds: UInt64 in [4, 16] {
                try? await Task.sleep(nanoseconds: seconds * 1_000_000_000)
                service.removeLeftoverRegistrations()
            }
        }
        scanAhead()                                    // one staged before this watcher started
        // An update staged earlier may be installable right now (Safari is often closed at login).
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in self?.tick() }
        logger.info("Self-update scheduler started")
    }

    /// The last Safari window / web app just quit: the moment a waiting update can go in. Now, not in
    /// a few seconds: someone who restarts Safari to get the update has it open again after about one.
    /// (Looked at again shortly after, in case the list of running apps still had Safari in it.)
    func safariDidClose() {
        tick()
        for delay in [0.3, 3] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.tick() }
        }
    }

    /// Lets macOS scan a waiting update while Safari is open, so its first start isn't held up later.
    private func scanAhead() {
        guard let version = service.pendingVersion, version != scannedVersion else { return }
        scannedVersion = version
        let service = self.service
        DispatchQueue.global(qos: .utility).async { service.scanStagedApp() }
    }

    private func tick() {
        guard !working else { return }
        if service.pendingVersion != nil, canInstallNow(), Date() >= nextInstallAttempt {
            install()
            return
        }
        guard Date().timeIntervalSince(startedAt) >= UpdateConfig.firstCheckDelay else { return }
        let last = service.lastAttempt
        if UpdateGate.checkIsDue(lastAttempt: last.date, lastSucceeded: last.succeeded, now: Date()) {
            check()
        }
    }

    /// Someone pressed "Check for updates": check now, whether or not one is due. The same trust
    /// rules apply, and it still installs only while Safari is closed.
    private func checkRequested() {
        let justAsked = Date().timeIntervalSince(lastRequestedCheck) < UpdateConfig.minRequestInterval
        if working || justAsked {
            requests?.repeatLast()   // a running check's progress and result follow
            return
        }
        lastRequestedCheck = Date()
        check()
    }

    private func canInstallNow() -> Bool {
        UpdateGate.canInstallNow(safariRunning: safariRunning())
    }

    private func check() {
        working = true
        requests?.publish(.checking)
        let service = self.service
        Task.detached(priority: .utility) {
            let result: Result<UpdateService.CheckOutcome, Error>
            do {
                result = .success(try await service.checkAndStage())
            } catch {
                result = .failure(error)               // logged and retried by the service state
            }
            let report = service.report(after: result)
            await MainActor.run { [weak self] in
                self?.working = false
                self?.requests?.publish(report.phase, version: report.version)
                self?.scanAhead()
                self?.tick()                           // install right away if Safari happens to be closed
            }
        }
    }

    private func install() {
        working = true
        let service = self.service
        let safariStillClosed: @Sendable () -> Bool = { [weak self] in
            DispatchQueue.main.sync { MainActor.assumeIsolated { self?.canInstallNow() ?? false } }
        }
        Task.detached(priority: .userInitiated) {
            do {
                _ = try service.installPending(stillAllowed: safariStillClosed)
                // At once, before Safari is open again (see the top of this file). The new watcher
                // sweeps up the replaced copy's registrations.
                await MainActor.run { [weak self] in self?.restartIntoNewVersion() }
            } catch UpdateError.safariOpened {
                await MainActor.run { [weak self] in self?.working = false }   // the next quit installs it
            } catch {
                await MainActor.run { [weak self] in
                    self?.working = false
                    self?.nextInstallAttempt = Date().addingTimeInterval(15 * 60)
                }
            }
        }
    }

    /// The app on disk is the new version; this process is still the old one. Let launchd start the
    /// new copy. (Safari opened during the swap? Starting a new watcher is still right.)
    private func restartIntoNewVersion() {
        if let restart { restart(); return }
        let appURL = Bundle.main.bundleURL

        let kick = Process()
        kick.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        kick.arguments = ["kickstart", "-k", "gui/\(getuid())/\(UpdateConfig.launchAgentLabel)"]
        kick.standardOutput = FileHandle.nullDevice
        kick.standardError = FileHandle.nullDevice
        do { try kick.run(); kick.waitUntilExit() } catch { logger.error("launchctl failed: \(error.localizedDescription, privacy: .public)") }

        if kick.terminationStatus != 0 {
            // Not running under launchd (started by hand): start the new copy ourselves.
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.arguments = ["--start-server-only"]
            configuration.createsNewApplicationInstance = true
            configuration.activates = false
            configuration.addsToRecentItems = false
            NSWorkspace.shared.openApplication(at: appURL, configuration: configuration) { _, _ in exit(0) }
        }
        // launchd normally replaces this process before we get here.
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { exit(0) }
    }
}
