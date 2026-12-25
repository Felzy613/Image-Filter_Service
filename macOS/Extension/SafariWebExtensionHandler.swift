//
//  SafariWebExtensionHandler.swift
//  Image-Filter_Service Extension
//
//  Created by Felzy730 on 1/26/26.
//
//  The native side of the extension. Two jobs:
//  - Checking pictures (NativeFilter.swift): the background page sends each one here first, and
//    checks it by itself (ondevice/engine.js) when this side can't.
//  - The popup's "Check for updates": it passes the request to the app's background watcher and
//    reports what the watcher says (see UpdateSignal.swift). It never downloads or installs
//    anything itself.
//
//  Until 1.10.0 the background page sent {command: "ensureServer"} here to have the app start its
//  Python server; an extension of that age, still loaded, just gets the plain answer below.
//

import SafariServices
import os.log

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.first as? NSExtensionItem
        let message: Any?
        if #available(iOS 15.0, macOS 11.0, *) {
            message = request?.userInfo?[SFExtensionMessageKey]
        } else {
            message = request?.userInfo?["message"]
        }
        let command = (message as? [String: Any])?["command"] as? String

        let reply: [String: Any]
        switch command {
        case "filterStart", "filterPictures":
            NativeFilter.answer(message as? [String: Any] ?? [:]) { Self.finish(context, $0) }
            return
        case "checkForUpdates":
            // The status as it was before asking: the popup waits for one with another sequence.
            var before = UpdateSignal.currentStatus().message
            before["ok"] = UpdateSignal.requestCheck()
            reply = before
        case "updateStatus":
            reply = UpdateSignal.currentStatus().message
        default:
            os_log(.debug, "Native message from the extension (nothing to do): %@", String(describing: message))
            reply = ["ok": true]
        }

        Self.finish(context, reply)
    }

    private static func finish(_ context: NSExtensionContext, _ reply: [String: Any]) {
        let response = NSExtensionItem()
        if #available(iOS 15.0, macOS 11.0, *) {
            response.userInfo = [SFExtensionMessageKey: reply]
        } else {
            response.userInfo = ["message": reply]
        }
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }
}
