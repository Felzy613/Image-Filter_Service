//
//  NativeFilter.swift
//  Image-Filter_Service Extension (Mac)
//
//  Answers the background page's picture checks (Shared/Extension/ondevice/native.js) with
//  SkinDetector. Needs Apple silicon and macOS 14; anywhere else, and whenever something fails, the
//  answer is {ok: false} and the page checks the picture with its own engine (ondevice/engine.js).
//  Nothing is stored or sent anywhere, and a picture's address never gets here.
//
//    {command: "filterStart"}                          -> {ok, engine, testMs}
//    {command: "filterPictures", pictures: [{id, picture, mode}]}
//        -> {ok, answers: [{ok, id, received, width, height, runs, containsSkin, ms}]}, in the same order
//
//  Several pictures travel in one message because Safari limits how many messages an extension may
//  send (see native.js). `picture` is a data: URL. `id` and `received` (its length) come back so the page can tell that
//  this is the answer for the whole of the picture it sent.
//

import Foundation

enum NativeFilter {
    /// Filled on the first request, for as long as Safari keeps this process (a minute or so after the last one).
    private static let start: Result<(any Sendable, Double), Error> = Result {
        #if arch(arm64)
        if #available(macOS 14.0, *) { return try load() }
        #endif
        throw SkinError("unsupported")
    }

    /// Three at a time: more would only hold more decoded pictures, the Neural Engine takes turns anyway.
    private static let queue: OperationQueue = {
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 3
        queue.qualityOfService = .userInitiated
        return queue
    }()

    /// The answers to one message, filled in from several threads.
    private final class Answers: @unchecked Sendable {
        private let lock = NSLock()
        private var list: [[String: Any]]
        init(_ count: Int) { list = Array(repeating: ["ok": false, "error": "no answer"], count: count) }
        func set(_ i: Int, _ answer: [String: Any]) { lock.withLock { list[i] = answer } }
        var all: [[String: Any]] { lock.withLock { list } }
    }

    static func answer(_ message: [String: Any], _ reply: @escaping ([String: Any]) -> Void) {
        guard message["command"] as? String == "filterPictures" else {
            queue.addOperation {
                reply(attempt { ["ok": true, "engine": "Neural Engine", "testMs": try start.get().1] })
            }
            return
        }
        let pictures = message["pictures"] as? [[String: Any]] ?? [], answers = Answers(pictures.count), group = DispatchGroup()
        for (i, picture) in pictures.enumerated() {
            group.enter()
            queue.addOperation {
                var answer = attempt { try check(picture, try start.get().0) }
                answer["id"] = picture["id"] ?? 0
                answers.set(i, answer)
                group.leave()
            }
        }
        group.notify(queue: .global(qos: .userInitiated)) { reply(["ok": true, "answers": answers.all]) }
    }

    private static func attempt(_ work: () throws -> [String: Any]) -> [String: Any] {
        autoreleasepool {
            do { return try work() } catch {
                return ["ok": false, "error": (error as? SkinError)?.description ?? error.localizedDescription]
            }
        }
    }

    private static func check(_ message: [String: Any], _ detector: any Sendable) throws -> [String: Any] {
        guard #available(macOS 14.0, *), let detector = detector as? SkinDetector else { throw SkinError("unsupported") }
        guard let picture = message["picture"] as? String,
              let comma = picture.firstIndex(of: ","), picture[..<comma].hasSuffix(";base64"),
              let data = Data(base64Encoded: String(picture[picture.index(after: comma)...])), !data.isEmpty
        else { throw SkinError("not a picture") }
        let result = try detector.analyze(data, mode: SkinMode(rawValue: message["mode"] as? String ?? "full") ?? .full)
        return ["ok": true, "received": picture.utf8.count, "width": result.width, "height": result.height,
                "runs": result.runs, "containsSkin": result.containsSkin, "ms": result.times["total"] ?? 0]
    }

    /// Loads the model and proves that it works here: a picture with a known face, twice (the first
    /// run is slower than all later ones, and the page wants to know how fast this Mac is).
    @available(macOS 14.0, *)
    private static func load() throws -> (any Sendable, Double) {
        let bundle = Bundle(for: SkinDetector.self)
        guard let model = bundle.url(forResource: "SkinModel", withExtension: "mlmodelc"),
              let picture = bundle.url(forResource: "self-test", withExtension: "jpg")
        else { throw SkinError("the model is missing") }
        let detector = try SkinDetector(model: model), data = try Data(contentsOf: picture)
        var ms = 0.0
        for mode in [SkinMode.full, .fast, .full] {
            let result = try detector.analyze(data, mode: mode)
            guard selfTest(result) else { throw SkinError("self-test failed") }
            ms = result.times["total"] ?? 0
        }
        return (detector, ms)
    }

    /// self-test.jpg (NASA, public domain; 512×512): a face around (223, 118), and an orange
    /// suit where nothing is skin.
    static func selfTest(_ result: SkinResult) -> Bool {
        guard result.width == 512, result.height == 512, result.containsSkin else { return false }
        func share(_ xs: Range<Int>, _ ys: Range<Int>) -> Double {
            var position = 0, skin = 0
            for (i, run) in result.runs.enumerated() {
                if i % 2 == 1 {
                    for p in position..<position + run where xs.contains(p % 512) && ys.contains(p / 512) { skin += 1 }
                }
                position += run
            }
            return Double(skin) / Double(xs.count * ys.count)
        }
        return share(195..<250, 85..<155) > 0.9 && share(60..<140, 330..<470) < 0.1
    }
}
