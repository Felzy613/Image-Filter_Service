//
//  SkinDetector.swift
//  Image-Filter_Service Extension (Mac)
//
//  Finds skin in a picture with Core ML and Vision, entirely on this Mac. The same model as
//  Shared/Extension/ondevice/engine.js, used differently (see CLAUDE.md, "The native engine"):
//
//    1. The model sees the picture whole and in overlapping squares at two more zoom levels.
//    2. Each pixel is weighed by how the zoom levels agree and by Apple's person mask, instead of
//       "skin if any pass says so": every extra pass then makes the answer better, not greyer.
//    3. Each patch is judged as a whole. Doubtful ones get a second look from closer up.
//
//  Every failure throws. The caller must treat that as "not checked" (the picture stays hidden).
//

import CoreGraphics
import CoreML
import Foundation
import ImageIO
import Vision

/// `runs` is the mask row by row, run-length encoded: alternating lengths, starting with not-skin
/// (the format content.js paints).
struct SkinResult {
    var width = 0, height = 0
    var runs: [Int] = []
    var skinRatio = 0.0
    var containsSkin = false
    var passes = 0, closeUps = 0, looked = false
    var times: [String: Double] = [:]
}

struct SkinError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

enum SkinMode: String { case full, fast, single }

func milliseconds() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e6 }

// MARK: - Pixels

/// RGBX pixels, white under transparent ones.
final class Raster {
    let w: Int, h: Int
    let context: CGContext
    let pixels: UnsafeMutablePointer<UInt8>   // 4 bytes a pixel, w * 4 a row

    init(_ w: Int, _ h: Int) throws {
        guard w > 0, h > 0, let space = CGColorSpace(name: CGColorSpace.sRGB),
              let c = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue),
              let data = c.data else { throw SkinError("no memory for a \(w)x\(h) picture") }
        self.w = w
        self.h = h
        context = c
        pixels = data.assumingMemoryBound(to: UInt8.self)
        c.interpolationQuality = .high
        c.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
        c.fill(CGRect(x: 0, y: 0, width: w, height: h))
    }

    convenience init(_ image: CGImage, _ w: Int, _ h: Int) throws {
        try self.init(w, h)
        context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    }
}

/// Part of a picture, in its pixels. May reach over the edge: the edge pixels are repeated there.
struct Window {
    var x: Double, y: Double, side: (w: Double, h: Double)
    var layer = 0   // 0 the whole picture, 1 large squares, 2 small ones
}

/// One axis of a resize with a triangle filter as wide as the shrink, so no source pixel is skipped.
private struct Axis {
    var source: [Int32] = [], weight: [Float] = [], taps = 0
    init(offset: Double, length: Double, limit: Int, to n: Int, stride: Int32) {
        let scale = length / Double(n), reach = max(1, scale)
        taps = Int(ceil(reach)) * 2 + 1
        source.reserveCapacity(n * taps)
        weight.reserveCapacity(n * taps)
        for i in 0..<n {
            let centre = offset + (Double(i) + 0.5) * scale - 0.5
            let first = Int(floor(centre - reach + 0.5))
            var sum = 0.0
            for k in 0..<taps { sum += max(0, 1 - abs(Double(first + k) - centre) / reach) }
            for k in 0..<taps {
                source.append(Int32(min(max(first + k, 0), limit - 1)) * stride)
                weight.append(Float(max(0, 1 - abs(Double(first + k) - centre) / reach) / sum))
            }
        }
    }
}

extension Raster {
    /// A window of this picture as n×n planes of red, green and blue (0...255) at `out`.
    func fill(_ window: Window, n: Int, _ out: UnsafeMutablePointer<Float>, plane: Int, row: Int) {
        let ax = Axis(offset: window.x, length: window.side.w, limit: w, to: n, stride: 4)
        let ay = Axis(offset: window.y, length: window.side.h, limit: h, to: n, stride: 1)
        let top = Int(ay.source.min()!), rows = Int(ay.source.max()!) - top + 1, tx = ax.taps, ty = ay.taps
        var across = [Float](repeating: 0, count: rows * n * 3)
        var line = [Float](repeating: 0, count: n * 3)
        across.withUnsafeMutableBufferPointer { across in line.withUnsafeMutableBufferPointer { line in
        ax.source.withUnsafeBufferPointer { sx in ax.weight.withUnsafeBufferPointer { wx in
        ay.source.withUnsafeBufferPointer { sy in ay.weight.withUnsafeBufferPointer { wy in
            for r in 0..<rows {
                let from = pixels + (top + r) * w * 4, to = across.baseAddress! + r * n * 3
                for i in 0..<n {
                    var red: Float = 0, green: Float = 0, blue: Float = 0
                    for k in i * tx..<(i + 1) * tx {
                        let p = from + Int(sx[k]), v = wx[k]
                        red += Float(p[0]) * v
                        green += Float(p[1]) * v
                        blue += Float(p[2]) * v
                    }
                    to[i * 3] = red
                    to[i * 3 + 1] = green
                    to[i * 3 + 2] = blue
                }
            }
            for i in 0..<n {
                for j in 0..<n * 3 { line[j] = 0 }
                for k in i * ty..<(i + 1) * ty where wy[k] != 0 {
                    let from = across.baseAddress! + (Int(sy[k]) - top) * n * 3, v = wy[k]
                    for j in 0..<n * 3 { line[j] += from[j] * v }
                }
                let to = out + i * row
                for j in 0..<n {
                    to[j] = line[j * 3]
                    to[plane + j] = line[j * 3 + 1]
                    to[2 * plane + j] = line[j * 3 + 2]
                }
            }
        } } } } } }
    }
}

// MARK: - What the passes said

/// Per pixel of the mask: the highest P(skin) of each zoom level, the two highest of all, and the average.
@available(macOS 14.0, *)
struct Votes {
    static let floor: Float = 0.02
    let w: Int, h: Int
    var layers: [[Float]], top: [Float], second: [Float], mean: [Float]
    var agree: [Float], least: [Float]   // share of the passes that say skin, and the lowest of them

    init(_ w: Int, _ h: Int, windows: [Window], maps: [[Float]], scale: Double) {
        self.w = w
        self.h = h
        let zero = [Float](repeating: 0, count: w * h)
        var whole = zero, large = zero, small = zero
        var top = zero, second = zero, mean = zero, count = zero, agree = zero, least = [Float](repeating: 1, count: w * h)
        let n = SkinDetector.input
        struct Column { var a: [Int32] = [], b: [Int32] = [], f: [Float] = [], from = 0 }
        func column(_ o: Double, _ length: Double, _ limit: Int) -> Column {
            var c = Column()
            let start = max(0, Int((o * scale).rounded())), end = min(limit, Int(((o + length) * scale).rounded()))
            c.from = start
            let k = Double(n) / (length * scale)
            for x in start..<max(start, end) {
                let q = min(max((Double(x) + 0.5 - o * scale) * k - 0.5, 0), Double(n - 1)), i = Int(q)
                c.a.append(Int32(i))
                c.b.append(Int32(min(i + 1, n - 1)))
                c.f.append(Float(q - Double(i)))
            }
            return c
        }
        let across = windows.map { column($0.x, $0.side.w, w) }, down = windows.map { column($0.y, $0.side.h, h) }
        let bands = 12
        whole.withUnsafeMutableBufferPointer { l0 in large.withUnsafeMutableBufferPointer { l1 in small.withUnsafeMutableBufferPointer { l2 in
        top.withUnsafeMutableBufferPointer { top in second.withUnsafeMutableBufferPointer { second in
        mean.withUnsafeMutableBufferPointer { mean in count.withUnsafeMutableBufferPointer { count in
        agree.withUnsafeMutableBufferPointer { agree in least.withUnsafeMutableBufferPointer { least in
            nonisolated(unsafe) let level = [l0.baseAddress!, l1.baseAddress!, l2.baseAddress!]
            nonisolated(unsafe) let top = top.baseAddress!, second = second.baseAddress!, mean = mean.baseAddress!, count = count.baseAddress!, agree = agree.baseAddress!, least = least.baseAddress!
            DispatchQueue.concurrentPerform(iterations: bands) { band in
                let y0 = band * h / bands, y1 = (band + 1) * h / bands
                for (i, window) in windows.enumerated() {
                    let cx = across[i], cy = down[i], own = level[window.layer], length = cx.a.count
                    if length == 0 { continue }
                    maps[i].withUnsafeBufferPointer { map in cx.a.withUnsafeBufferPointer { a in cx.b.withUnsafeBufferPointer { b in cx.f.withUnsafeBufferPointer { f in
                        for y in max(y0, cy.from)..<max(max(y0, cy.from), min(y1, cy.from + cy.a.count)) {
                            let j = y - cy.from, r0 = Int(cy.a[j]) * n, r1 = Int(cy.b[j]) * n, g = cy.f[j], o = y * w + cx.from
                            for x in 0..<length {
                                let p = Int(a[x]), q = Int(b[x]), t = f[x]
                                let u = map[r0 + p] + (map[r0 + q] - map[r0 + p]) * t, v = map[r1 + p] + (map[r1 + q] - map[r1 + p]) * t
                                let z = u + (v - u) * g, k = o + x
                                own[k] = max(own[k], z)
                                second[k] = max(second[k], min(z, top[k]))
                                top[k] = max(top[k], z)
                                mean[k] += z
                                if z > 0.3 { agree[k] += 1 }
                                least[k] = min(least[k], z)
                                count[k] += 1
                            }
                        }
                    } } } }
                }
                for k in y0 * w..<y1 * w {
                    mean[k] /= max(1, count[k])
                    agree[k] /= max(1, count[k])
                }
            }
        } } } } } } } } }
        layers = [whole, large, small]
        self.top = top
        self.second = second
        self.mean = mean
        self.agree = agree
        self.least = least
    }
}

@available(macOS 14.0, *)
extension Votes {
    /// The average of `values` in a square of 2r+1 pixels around each pixel (less at the edges).
    static func blur(_ values: [Float], _ w: Int, _ h: Int, _ r: Int) -> [Float] {
        var across = [Float](repeating: 0, count: w * h), out = across
        values.withUnsafeBufferPointer { v in across.withUnsafeMutableBufferPointer { a in out.withUnsafeMutableBufferPointer { o in
            nonisolated(unsafe) let v = v.baseAddress!, a = a.baseAddress!, o = o.baseAddress!
            let bands = 12
            DispatchQueue.concurrentPerform(iterations: bands) { band in
                for y in band * h / bands..<(band + 1) * h / bands {
                    let from = v + y * w, to = a + y * w
                    var sum: Float = 0, n: Float = 0
                    for x in 0..<min(r, w) { sum += from[x]; n += 1 }
                    for x in 0..<w {
                        if x + r < w { sum += from[x + r]; n += 1 }
                        if x - r - 1 >= 0 { sum -= from[x - r - 1]; n -= 1 }
                        to[x] = sum / n
                    }
                }
            }
            DispatchQueue.concurrentPerform(iterations: bands) { band in
                let x0 = band * w / bands, x1 = (band + 1) * w / bands
                if x0 == x1 { return }
                var sum = [Float](repeating: 0, count: x1 - x0), n: Float = 0
                for y in 0..<min(r, h) { for x in x0..<x1 { sum[x - x0] += a[y * w + x] }; n += 1 }
                for y in 0..<h {
                    if y + r < h { for x in x0..<x1 { sum[x - x0] += a[(y + r) * w + x] }; n += 1 }
                    if y - r - 1 >= 0 { for x in x0..<x1 { sum[x - x0] -= a[(y - r - 1) * w + x] }; n -= 1 }
                    for x in x0..<x1 { o[y * w + x] = sum[x - x0] / n }
                }
            }
        } } }
        return out
    }
}

/// What Vision saw: where people are (0...1 per pixel of its own mask), their faces and bodies (mask pixels).
@available(macOS 14.0, *)
struct People {
    var mask: [UInt8] = [], w = 0, h = 0, row = 0
    var faces: [CGRect] = [], bodies: [CGRect] = []
    private static let turn = NSLock()

    static func look(_ image: CGImage, scale: Double, bodies: Bool) throws -> People {
        var s = People()
        let face = VNDetectFaceRectanglesRequest(), body = VNDetectHumanRectanglesRequest()
        body.upperBodyOnly = false
        let person = VNGeneratePersonSegmentationRequest()
        person.qualityLevel = .fast   // better here than .balanced, which sees people in empty pictures
        person.outputPixelFormat = kCVPixelFormatType_OneComponent8
        // Never the graphics chip: heavy Core ML work locked it up in testing, which stalls every app's drawing.
        guard let device = SkinDetector.neuralEngine else { throw SkinError("no Neural Engine") }
        for request in [face, body, person] { request.setComputeDevice(device, for: .main) }
        // One at a time: two person requests at once can crash inside Vision (a race on a shared object in
        // VNGenerateSemanticSegmentationCompoundRequest, seen on macOS 27.3).
        turn.lock()
        defer { turn.unlock() }
        try VNImageRequestHandler(cgImage: image, orientation: .up).perform(bodies ? [face, body, person] : [face, person])
        let W = Double(image.width) * scale, H = Double(image.height) * scale
        func box(_ b: CGRect) -> CGRect { CGRect(x: b.minX * W, y: (1 - b.maxY) * H, width: b.width * W, height: b.height * H) }
        s.faces = (face.results ?? []).filter { $0.confidence >= 0.4 }.map { box($0.boundingBox) }
        s.bodies = (body.results ?? []).filter { $0.confidence >= 0.3 }.map { box($0.boundingBox) }
        guard let b = person.results?.first?.pixelBuffer else { throw SkinError("Vision gave no person mask") }
        CVPixelBufferLockBaseAddress(b, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(b) else { throw SkinError("Vision's person mask can't be read") }
        s.w = CVPixelBufferGetWidth(b)
        s.h = CVPixelBufferGetHeight(b)
        s.row = CVPixelBufferGetBytesPerRow(b)
        s.mask = Array(UnsafeBufferPointer(start: base.assumingMemoryBound(to: UInt8.self), count: s.row * s.h))
        return s
    }

    /// P(person) for every pixel of a W×H mask.
    func spread(_ W: Int, _ H: Int) -> [Float] {
        var out = [Float](repeating: 0, count: W * H)
        let xs = (0..<W).map { min(w - 1, (2 * $0 + 1) * w / (2 * W)) }
        for y in 0..<H {
            let r = min(h - 1, (2 * y + 1) * h / (2 * H)) * row
            for x in 0..<W { out[y * W + x] = Float(mask[r + xs[x]]) / 255 }
        }
        return out
    }
}

// MARK: - Weights

/// A weighted sum; 0 or more means skin.
struct Judge {
    var weights: [Float], bias: Float

    func weigh(_ values: [Float]) -> Float {
        var sum = bias
        for (w, v) in zip(weights, values) { sum += w * v }
        return sum
    }
}

/// The same with one hidden layer (max(0, x)), for single pixels. `numbers`: per hidden unit its weights,
/// then the hidden biases, the output weights and the output bias.
struct Net {
    /// whole, large, small, second, average, highest, 1 without small squares, person, share that agrees,
    /// lowest, average of the surroundings (near, wide)
    static let inputs = 12
    var numbers: [Float]
    var hidden: Int { (numbers.count - 1) / (Net.inputs + 2) }
}

// MARK: - The detector

/// Immutable once made; MLModel and `People.look` can be used from several threads.
@available(macOS 14.0, *)
final class SkinDetector: @unchecked Sendable {
    static let input = 256          // the model's picture size
    static let workMax = 1152       // passes are cut from a copy at most this big
    static let maskMax = 768        // the mask is at most this big
    static let closeUps = 12        // patches looked at again per picture
    static let ratioThreshold = 0.001
    static let plainThreshold: Float = 0.3   // engine.js SKIN_PROB_THRESHOLD, for video frames

    private let model: MLModel

    static let neuralEngine = MLComputeDevice.allComputeDevices.first {
        if case .neuralEngine = $0 { return true }
        return false
    }

    /// `url` is the compiled model. It runs on the Neural Engine, never on the graphics chip.
    init(model url: URL) throws {
        guard Self.neuralEngine != nil else { throw SkinError("no Neural Engine") }
        let configuration = MLModelConfiguration()
        configuration.computeUnits = .cpuAndNeuralEngine
        model = try MLModel(contentsOf: url, configuration: configuration)
    }

    /// Python's round(): halves go to the even neighbour, as in engine.js.
    static func round(_ x: Double) -> Int { Int(x.rounded(.toNearestOrEven)) }

    static func fit(_ w: Int, _ h: Int, _ limit: Int) -> (w: Int, h: Int) {
        if w <= limit && h <= limit { return (w, h) }
        let r = min(Double(limit) / Double(w), Double(limit) / Double(h))
        return (max(1, round(Double(w) * r)), max(1, round(Double(h) * r)))
    }

    /// The whole picture and overlapping squares: about two thirds of the long side, then a third.
    static func windows(_ w: Int, _ h: Int, _ mode: SkinMode) -> [Window] {
        var out = [Window(x: 0, y: 0, side: (Double(w), Double(h)))]
        let long = max(w, h), short = min(w, h)
        if mode == .single { return out }
        if mode == .fast {   // engine.js frameTiles()
            if short < 64 || Double(long) <= Double(short) * 1.15 { return out }
            let n = Int(ceil(Double(long) / Double(short))), s = Double(short)
            for i in 0..<n {
                let o = (Double(i * (long - short)) / Double(n - 1)).rounded()
                out.append(Window(x: w >= h ? o : 0, y: w >= h ? 0 : o, side: (s, s), layer: 1))
            }
            return out
        }
        if long < 64 || short < 24 { return out }
        let large = min(Double(long) / (long > 640 ? 1.5 : 1.6), Double(short))
        let small = long <= 300 ? 0 : min(Double(long) / (long > 640 ? 3 : 2.6), Double(short) / 1.3)
        let step = 0.75
        func places(_ length: Int, _ side: Int) -> [Double] {
            let n = Int(ceil(Double(length - side) / (Double(side) * step))) + 1
            return n < 2 ? [0] : (0..<n).map { Double($0 * (length - side) / (n - 1)) }
        }
        for (layer, side) in [(1, Int(large.rounded())), (2, Int(small.rounded()))] where side >= 24 && Double(long) > Double(side) * 1.15 {
            for y in places(h, side) { for x in places(w, side) {
                out.append(Window(x: x, y: y, side: (Double(side), Double(side)), layer: layer))
            } }
        }
        return out
    }

    /// Any picture file ImageIO reads (not SVG). Turned upright, as a browser shows it.
    static func decode(_ data: Data) throws -> CGImage {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let about = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = about[kCGImagePropertyPixelWidth] as? Int, let h = about[kCGImagePropertyPixelHeight] as? Int,
              let type = CGImageSourceGetType(source), isWhole(data, type as String)
        else { throw SkinError(undecodable) }
        guard w > 0, h > 0, w * h <= 120_000_000 else { throw SkinError(undecodable) }
        var image: CGImage?
        if (about[kCGImagePropertyOrientation] as? Int ?? 1) == 1 {
            image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
        } else {
            image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: max(w, h)] as CFDictionary)
        }
        guard let image else { throw SkinError(undecodable) }
        return image
    }

    /// A file that breaks off half way is decoded with the rest left empty, which would pass as "no
    /// skin". ImageIO only says so for some formats and only after decoding, so the end is looked for here.
    static func isWhole(_ data: Data, _ type: String) -> Bool {
        switch type {
        case "public.jpeg":  // the last scan must be followed by the end marker (an embedded preview has its own)
            guard let scan = data.range(of: Data([0xFF, 0xDA]), options: .backwards) else { return false }
            return data.range(of: Data([0xFF, 0xD9]), in: scan.upperBound..<data.endIndex) != nil
        case "public.png":
            return data.range(of: Data("IEND".utf8), options: .backwards) != nil
        case "org.webmproject.webp", "com.compuserve.gif":
            return true  // ImageIO refuses broken ones itself
        case "public.avif", "public.heic", "public.heif":  // a chain of boxes, each with its length
            var at = 0
            func number(_ from: Int, _ bytes: Int) -> Int {
                data.dropFirst(from).prefix(bytes).reduce(0) { $0 << 8 | Int($1) }
            }
            while at + 8 <= data.count {
                var size = number(at, 4)
                if size == 1 && at + 16 <= data.count && data[data.startIndex + at + 8] == 0 { size = number(at + 8, 8) }
                if size < 8 || size > data.count { return false }  // (0: "to the end of the file", nothing to check against)
                at += size
            }
            return at == data.count
        default:
            return false
        }
    }
    static let undecodable = "the picture can't be decoded"

    func analyze(_ data: Data, mode: SkinMode = .full) throws -> SkinResult {
        let start = milliseconds()
        var result = try analyze(Self.decode(data), mode: mode)
        result.times["total"] = milliseconds() - start
        return result
    }

    func analyze(_ image: CGImage, mode: SkinMode) throws -> SkinResult {
        var result = SkinResult(), last = milliseconds()
        func lap(_ name: String) { let now = milliseconds(); result.times[name] = now - last; last = now }

        let size = Self.fit(image.width, image.height, Self.workMax)
        let work = try Raster(image, size.w, size.h)
        let grid = Self.fit(size.w, size.h, Self.maskMax), scale = Double(grid.w) / Double(size.w)
        guard let picture = work.context.makeImage() else { throw SkinError("no copy of the picture") }
        lap("decode")

        let windows = Self.windows(size.w, size.h, mode), inputs = try prepare(work, windows)
        lap("prepare")
        let maps = try infer(inputs)
        lap("model")
        let votes = Votes(grid.w, grid.h, windows: windows, maps: maps, scale: scale)
        lap("votes")
        result.passes = windows.count

        var mask: [UInt8]
        if mode == .full {
            mask = try judge(votes, windows, picture, work, scale, &result)
        } else {
            mask = votes.top.map { $0 > Self.plainThreshold ? 1 : 0 }
        }
        lap("judge")
        if max(size.w, size.h) <= 256 && mask.contains(1) {
            let not = Self.notSkinColour(work)
            for i in 0..<mask.count where not[i] != 0 { mask[i] = 0 }
        }
        if mask.contains(1) { mask = Self.grow(mask, grid.w, grid.h, max(1, Self.round(Double(max(grid.w, grid.h)) / 384))) }
        encode(mask, grid.w, grid.h, &result)
        lap("mask")
        return result
    }

    private func encode(_ mask: [UInt8], _ w: Int, _ h: Int, _ result: inout SkinResult) {
        var current: UInt8 = 0, length = 0, skin = 0
        for v in mask {
            skin += Int(v)
            if v == current { length += 1 } else {
                result.runs.append(length)
                current = v
                length = 1
            }
        }
        result.runs.append(length)
        result.width = w
        result.height = h
        result.skinRatio = Double(skin) / Double(mask.count)
        result.containsSkin = result.skinRatio >= Self.ratioThreshold
    }

    // MARK: Passes

    private func prepare(_ work: Raster, _ windows: [Window]) throws -> [MLMultiArray] {
        let n = Self.input
        nonisolated(unsafe) let inputs = try windows.map { _ in try MLMultiArray(shape: [1, 3, NSNumber(value: n), NSNumber(value: n)], dataType: .float32) }
        DispatchQueue.concurrentPerform(iterations: windows.count) { i in
            inputs[i].withUnsafeMutableBytes { raw, strides in
                work.fill(windows[i], n: n, raw.bindMemory(to: Float.self).baseAddress!, plane: strides[1], row: strides[2])
            }
        }
        return inputs
    }

    /// One n×n map of P(skin) per input. Anything missing or impossible throws.
    private func infer(_ inputs: [MLMultiArray]) throws -> [[Float]] {
        let n = Self.input
        let batch = MLArrayBatchProvider(array: try inputs.map { try MLDictionaryFeatureProvider(dictionary: ["image": $0]) })
        let out = try model.predictions(fromBatch: batch)
        guard out.count == inputs.count else { throw SkinError("\(out.count) of \(inputs.count) passes came back") }
        return try (0..<out.count).map { i in
            guard let y = out.features(at: i).featureValue(for: "skin")?.multiArrayValue, y.count == n * n, y.dataType == .float32
            else { throw SkinError("a pass has no mask") }
            var map = [Float](repeating: 0, count: n * n), fine = true
            y.withUnsafeBytes { raw in
                let p = raw.bindMemory(to: Float.self), row = y.strides[2].intValue
                for r in 0..<n { for c in 0..<n {
                    let v = p[r * row + c]
                    if !(v >= -0.01 && v <= 1.01) { fine = false }   // also catches NaN
                    map[r * n + c] = v
                } }
            }
            guard fine else { throw SkinError("a pass has values that aren't probabilities") }
            return map
        }
    }

    // MARK: Judging

    private func judge(_ votes: Votes, _ windows: [Window], _ picture: CGImage, _ work: Raster, _ scale: Double, _ result: inout SkinResult) throws -> [UInt8] {
        let count = votes.w * votes.h, long = max(votes.w, votes.h)
        let hasLarge = windows.contains { $0.layer == 1 }, hasSmall = windows.contains { $0.layer == 2 }
        // A zoom level the picture is too small for speaks through the next one.
        let whole = votes.layers[0], large = hasLarge ? votes.layers[1] : whole, small = hasSmall ? votes.layers[2] : large
        let near = Votes.blur(votes.mean, votes.w, votes.h, max(2, long / 96)), wide = Votes.blur(votes.mean, votes.w, votes.h, max(4, long / 24))
        let flat: Float = hasSmall ? 0 : 1, net = Fitted.pixel
        guard net.hidden > 0, net.numbers.count == net.hidden * (Net.inputs + 2) + 1 else { throw SkinError("the weights are broken") }

        /// The net's verdict per pixel (-9 where no pass saw anything), for a person mask or one value everywhere.
        func scores(_ person: [Float]?, _ everywhere: Float = 0) -> [Float] {
            var score = [Float](repeating: -9, count: count)
            let units = net.hidden, bands = 12
            score.withUnsafeMutableBufferPointer { score in net.numbers.withUnsafeBufferPointer { numbers in
                nonisolated(unsafe) let score = score.baseAddress!, w = numbers.baseAddress!
                let biases = Net.inputs * units, outputs = biases + units
                DispatchQueue.concurrentPerform(iterations: bands) { band in
                    for i in band * count / bands..<(band + 1) * count / bands where votes.top[i] > 0.1 {
                        let x = SIMD8<Float>(whole[i], large[i], small[i], votes.second[i], votes.mean[i], votes.top[i], flat, person?[i] ?? everywhere)
                        let z = SIMD4<Float>(votes.agree[i], votes.least[i], near[i], wide[i])
                        var sum = w[outputs + units]
                        for u in 0..<units {
                            let k = w + u * Net.inputs
                            let v = (x * SIMD8<Float>(k[0], k[1], k[2], k[3], k[4], k[5], k[6], k[7])).sum() + (z * SIMD4<Float>(k[8], k[9], k[10], k[11])).sum() + w[biases + u]
                            if v > 0 { sum += v * w[outputs + u] }
                        }
                        score[i] = sum
                    }
                }
            } }
            return score
        }

        // Vision is only asked when its answer can matter: when some pixel could be skin whatever it says.
        let nothing = [UInt8](repeating: 0, count: count)
        if !votes.top.contains(where: { $0 > 0.1 }) { return nothing }
        if ![0, 0.25, 0.5, 0.75, 1].contains(where: { scores(nil, $0).contains { $0 > -0.3 } }) { return nothing }
        let people = try People.look(picture, scale: scale, bodies: true), person = people.spread(votes.w, votes.h)
        result.looked = true
        let score = scores(person)
        var mask = score.map { $0 >= 0 ? UInt8(1) : 0 }
        guard mask.contains(1) else { return mask }
        try review(&mask, score, votes, person, people, work, picture, scale, &result)
        return mask
    }

    /// One connected patch of the mask (pixels up to `gap` apart belong together).
    struct Patch {
        var pixels: [Int32] = []
        var x0 = Int.max, y0 = Int.max, x1 = 0, y1 = 0
        var box: CGRect { CGRect(x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1) }
    }

    static func patches(_ mask: [UInt8], _ w: Int, _ h: Int, gap: Int) -> [Patch] {
        let joined = grow(mask, w, h, gap)
        var seen = [Bool](repeating: false, count: w * h), out: [Patch] = [], stack: [Int32] = []
        for start in 0..<w * h where joined[start] != 0 && !seen[start] {
            var patch = Patch()
            stack.append(Int32(start))
            seen[start] = true
            while let next = stack.popLast() {
                let i = Int(next), x = i % w, y = i / w
                if mask[i] != 0 {
                    patch.pixels.append(next)
                    patch.x0 = min(patch.x0, x)
                    patch.x1 = max(patch.x1, x)
                    patch.y0 = min(patch.y0, y)
                    patch.y1 = max(patch.y1, y)
                }
                if x > 0 && joined[i - 1] != 0 && !seen[i - 1] { seen[i - 1] = true; stack.append(Int32(i - 1)) }
                if x < w - 1 && joined[i + 1] != 0 && !seen[i + 1] { seen[i + 1] = true; stack.append(Int32(i + 1)) }
                if y > 0 && joined[i - w] != 0 && !seen[i - w] { seen[i - w] = true; stack.append(Int32(i - w)) }
                if y < h - 1 && joined[i + w] != 0 && !seen[i + w] { seen[i + w] = true; stack.append(Int32(i + w)) }
            }
            if !patch.pixels.isEmpty { out.append(patch) }
        }
        return out
    }

    /// What is known about a patch from the passes and Vision's look at the whole picture.
    private func evidence(_ patch: Patch, _ score: [Float], _ votes: Votes, _ person: [Float], _ people: People) -> [Float] {
        var sum: Float = 0, peak: Float = -9, top: Float = 0, mean: Float = 0, most: Float = 0, average: Float = 0
        for q in patch.pixels {
            let i = Int(q)
            sum += min(score[i], 6)
            peak = max(peak, score[i])
            top += votes.top[i]
            mean += votes.mean[i]
            most = max(most, person[i])
            average += person[i]
        }
        let n = Float(patch.pixels.count), box = patch.box
        let face = people.faces.contains { $0.insetBy(dx: -$0.width, dy: -$0.height * 1.5).intersects(box) }
        let body = people.bodies.contains { $0.intersects(box) }
        return [sum / n, min(peak, 8), top / n, mean / n, log(n / Float(votes.w * votes.h)), most, average / n, face ? 1 : 0, body ? 1 : 0]
    }

    /// Vision's view of a patch with its surroundings, from closer up: how much of it is a person, and whether there is a face.
    private static func closeUp(_ patch: Patch, _ work: Raster, _ picture: CGImage, _ scale: Double, _ width: Int) throws -> [Float] {
        let box = patch.box, side = max(64, max(box.width, box.height) / scale * 2.5)
        let part = CGRect(x: box.midX / scale - side / 2, y: box.midY / scale - side / 2, width: side, height: side).integral
            .intersection(CGRect(x: 0, y: 0, width: work.w, height: work.h))
        guard let cut = picture.cropping(to: part) else { throw SkinError("no close-up") }
        let zoom = 384 / max(part.width, part.height)
        let close = try Raster(cut, max(32, Int(part.width * zoom)), max(32, Int(part.height * zoom)))
        guard let image = close.context.makeImage() else { throw SkinError("no close-up") }
        let seen = try People.look(image, scale: 1, bodies: false)
        var most: Float = 0, sum: Float = 0
        for q in patch.pixels {
            let x = (Double(Int(q) % width) + 0.5) / scale, y = (Double(Int(q) / width) + 0.5) / scale
            let u = min(seen.w - 1, max(0, Int((x - part.minX) / part.width * Double(seen.w)))), v = min(seen.h - 1, max(0, Int((y - part.minY) / part.height * Double(seen.h))))
            let p = Float(seen.mask[v * seen.row + u]) / 255
            most = max(most, p)
            sum += p
        }
        let there = CGRect(x: (box.minX / scale - part.minX) * zoom, y: (box.minY / scale - part.minY) * zoom, width: box.width / scale * zoom, height: box.height / scale * zoom)
        let face = seen.faces.contains { $0.insetBy(dx: -$0.width, dy: -$0.height * 1.5).intersects(there) }
        return [most, sum / Float(patch.pixels.count), face ? 1 : 0]
    }

    /// Drops the patches that aren't skin. Clear cases are settled by what is already known; the others
    /// get a close-up, largest first. Beyond `closeUps` of them a doubtful patch stays grey.
    private func review(_ mask: inout [UInt8], _ score: [Float], _ votes: Votes, _ person: [Float], _ people: People, _ work: Raster, _ picture: CGImage, _ scale: Double, _ result: inout SkinResult) throws {
        let found = Self.patches(mask, votes.w, votes.h, gap: 2).sorted { $0.pixels.count > $1.pixels.count }
        let quick = Fitted.quick, close = Fitted.close
        var closeUps = 0
        for patch in found {
            let known = evidence(patch, score, votes, person, people), verdict = quick.weigh(known)
            var skin = verdict >= 0
            if skin && verdict < Fitted.keep && closeUps < Self.closeUps {
                closeUps += 1
                skin = close.weigh(known + (try Self.closeUp(patch, work, picture, scale, votes.w))) >= 0
            }
            if !skin { for q in patch.pixels { mask[Int(q)] = 0 } }
        }
        result.closeUps = closeUps
    }

    // MARK: Mask shapes

    /// Grown by an ellipse of radius r (cv2.dilate with MORPH_ELLIPSE, as in engine.js).
    static func grow(_ mask: [UInt8], _ w: Int, _ h: Int, _ r: Int) -> [UInt8] {
        let radius = Double(r)
        let half = (-r...r).map { Int((radius * ((radius * radius - Double($0 * $0)) / (radius * radius)).squareRoot()).rounded()) }
        var out = [UInt8](repeating: 0, count: w * h)
        for y in 0..<h {
            var x = 0
            while x < w {
                if mask[y * w + x] == 0 { x += 1; continue }
                var end = x
                while end + 1 < w && mask[y * w + end + 1] != 0 { end += 1 }
                for (i, reach) in half.enumerated() where y + i - r >= 0 && y + i - r < h {
                    let row = (y + i - r) * w
                    for k in max(0, x - reach)...min(w - 1, end + reach) { out[row + k] = 1 }
                }
                x = end + 1
            }
        }
        return out
    }

    /// Colours no skin has, grown by a pixel: engine.js notSkinColour() (OpenCV's 8-bit HSV rules).
    static func notSkinColour(_ picture: Raster) -> [UInt8] {
        let w = picture.w, h = picture.h, p = picture.pixels
        var out = [UInt8](repeating: 0, count: w * h)
        for y in 0..<h { for x in 0..<w {
            let i = (y * w + x) * 4, r = Int(p[i]), g = Int(p[i + 1]), b = Int(p[i + 2])
            let v = max(r, g, b), d = v - min(r, g, b)
            let saturation = v > 0 ? Int((255 * Double(d) / Double(v) + 0.5).rounded(.down)) : 0
            var hue = 0
            if d > 0 {
                let turn = v == r ? g - b : v == g ? b - r + 2 * d : r - g + 4 * d
                hue = Int((256 * Double(turn) / Double(6 * d) + 0.5).rounded(.down))
                if hue < 0 { hue += 256 }
            }
            guard (saturation > 140 && hue >= 57 && hue <= 206) || (saturation <= 20 && v >= 235) || (saturation > 204 && v > 153) else { continue }
            for yy in max(0, y - 1)...min(h - 1, y + 1) { for xx in max(0, x - 1)...min(w - 1, x + 1) { out[yy * w + xx] = 1 } }
        } }
        return out
    }
}
