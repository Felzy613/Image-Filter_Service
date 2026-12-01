//
//  UpdateSignal.swift
//  Image-Filter_Service (app and macOS extension)
//
//  How "Check for updates" in the extension's popup reaches the updater. The sandboxed extension
//  and the always-on watcher are separate processes, so they talk through Darwin notifications,
//  which the App Sandbox allows:
//
//    extension -> watcher   posts `requestName`
//    watcher -> extension   sets the 64-bit state of `statusName` (and posts it)
//
//  All that goes in is "please check"; all that comes out is a phase and a version number. Any
//  local process could send either one: the first only starts the normal signed check, and a
//  forged status could only mislabel the popup, never install anything.
//
//  No AppKit, so it is tested with the rest of the updater (scripts/test_update.sh).
//

import Foundation
import notify

nonisolated enum UpdateSignal {
    static let requestName = "FelzyTech.Image-Filter-Service.update.check"
    static let statusName = "FelzyTech.Image-Filter-Service.update.status"

    nonisolated enum Phase: UInt8 {
        case none = 0          // nothing published: no updater is listening
        case idle = 1          // listening, no check yet
        case checking = 2
        case downloading = 3
        case upToDate = 4
        case ready = 5         // downloaded and verified; installs while Safari is closed
        case failed = 6        // the check didn't work (offline, bad download...)
        case blocked = 7       // found a newer version that keeps failing to install

        /// The name popup.js knows it by.
        var name: String {
            switch self {
            case .none: return "none"
            case .idle: return "idle"
            case .checking: return "checking"
            case .downloading: return "downloading"
            case .upToDate: return "up-to-date"
            case .ready: return "ready"
            case .failed: return "failed"
            case .blocked: return "blocked"
            }
        }
    }

    /// What the watcher says. `sequence` changes with every publication, so the popup can tell an
    /// answer to its request from what was there before.
    nonisolated struct Status: Equatable {
        var phase: Phase
        var sequence: UInt16 = 0
        var version: String = ""   // the version the phase is about ("" if none)

        // phase 8 bits | sequence 16 | major 8 | minor 16 | patch 16
        var packed: UInt64 {
            let parts = version.split(separator: ".", omittingEmptySubsequences: false).map { UInt64($0) ?? 0 }
            func part(_ i: Int, max: UInt64) -> UInt64 { i < parts.count ? Swift.min(parts[i], max) : 0 }
            return UInt64(phase.rawValue) << 56 | UInt64(sequence) << 40
                | part(0, max: 0xFF) << 32 | part(1, max: 0xFFFF) << 16 | part(2, max: 0xFFFF)
        }

        init(phase: Phase, sequence: UInt16 = 0, version: String = "") {
            self.phase = phase
            self.sequence = sequence
            self.version = version
        }

        init(packed: UInt64) {
            phase = Phase(rawValue: UInt8(packed >> 56)) ?? .none
            sequence = UInt16(truncatingIfNeeded: packed >> 40)
            let major = (packed >> 32) & 0xFF, minor = (packed >> 16) & 0xFFFF, patch = packed & 0xFFFF
            version = major == 0 && minor == 0 && patch == 0 ? "" : "\(major).\(minor).\(patch)"
        }

        /// The reply the native handler gives the extension.
        var message: [String: Any] {
            ["ok": true, "phase": phase.name, "sequence": Int(sequence), "version": version]
        }
    }

    // MARK: Extension side

    static func currentStatus(name: String = statusName) -> Status {
        var token: Int32 = 0
        guard notify_register_check(name, &token) == NOTIFY_STATUS_OK else { return Status(phase: .none) }
        defer { notify_cancel(token) }
        var state: UInt64 = 0
        guard notify_get_state(token, &state) == NOTIFY_STATUS_OK else { return Status(phase: .none) }
        return Status(packed: state)
    }

    /// False if the request couldn't be posted.
    @discardableResult
    static func requestCheck(name: String = requestName) -> Bool {
        notify_post(name) == NOTIFY_STATUS_OK
    }

    // MARK: Watcher side

    /// Publishes statuses and hears requests, for as long as it lives (the published state exists
    /// only while somebody stays registered for the name). Use from one queue.
    nonisolated final class Listener {
        private let statusName: String
        private var statusToken: Int32 = NOTIFY_TOKEN_INVALID
        private var requestToken: Int32 = NOTIFY_TOKEN_INVALID
        private(set) var last = Status(phase: .none)

        init(requestName: String = UpdateSignal.requestName, statusName: String = UpdateSignal.statusName,
             queue: DispatchQueue = .main, onRequest: @escaping () -> Void) {
            self.statusName = statusName
            if notify_register_check(statusName, &statusToken) != NOTIFY_STATUS_OK { statusToken = NOTIFY_TOKEN_INVALID }
            // Start the numbering somewhere new, so a restarted watcher's first answer never looks
            // like the one the previous watcher left behind.
            last.sequence = UInt16.random(in: UInt16.min...UInt16.max)
            publish(.idle)
            let status = notify_register_dispatch(requestName, &requestToken, queue) { _ in onRequest() }
            if status != NOTIFY_STATUS_OK { requestToken = NOTIFY_TOKEN_INVALID }
        }

        func publish(_ phase: Phase, version: String = "") {
            last = Status(phase: phase, sequence: last.sequence &+ 1, version: version)
            guard statusToken != NOTIFY_TOKEN_INVALID else { return }
            notify_set_state(statusToken, last.packed)
            notify_post(statusName)
        }

        /// Says the same thing again, as an answer to a request that needs no new check.
        func repeatLast() { publish(last.phase, version: last.version) }

        deinit {
            if requestToken != NOTIFY_TOKEN_INVALID { notify_cancel(requestToken) }
            if statusToken != NOTIFY_TOKEN_INVALID { notify_cancel(statusToken) }
        }
    }
}
