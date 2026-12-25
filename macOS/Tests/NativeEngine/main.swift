// The Mac's picture check (SkinDetector.swift, NativeFilter.swift) on the picture it ships with, on
// rotated copies, on pictures without anybody and on damaged files. Run by scripts/test_native_engine.sh.
import CoreGraphics
import CoreML
import Foundation
import ImageIO
import UniformTypeIdentifiers

var count = 0, failed = 0
func check(_ name: String, _ ok: Bool, _ note: String = "") {
    count += 1
    if !ok { failed += 1; print("FAILED: \(name) \(note)") }
}

@available(macOS 14.0, *)
func file(_ image: CGImage, _ type: UTType, orientation: Int = 1) -> Data {
    let data = NSMutableData()
    let out = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(out, image, [kCGImagePropertyOrientation: orientation, kCGImageDestinationLossyCompressionQuality: 0.95] as CFDictionary)
    precondition(CGImageDestinationFinalize(out))
    return data as Data
}

func drawn(_ w: Int, _ h: Int, _ draw: (CGContext) -> Void) -> CGImage {
    let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    draw(context)
    return context.makeImage()!
}

/// Where the skin is: centre of the mask as shares of width and height, and how much of the picture.
func place(_ r: SkinResult) -> (x: Double, y: Double, share: Double) {
    var p = 0, n = 0, x = 0, y = 0
    for (i, run) in r.runs.enumerated() {
        if i % 2 == 1 { for q in p..<p + run { n += 1; x += q % r.width; y += q / r.width } }
        p += run
    }
    let k = Double(max(n, 1))
    return (Double(x) / k / Double(r.width), Double(y) / k / Double(r.height), Double(n) / Double(r.width * r.height))
}

@available(macOS 14.0, *)
func run() throws {
    guard SkinDetector.neuralEngine != nil else { print("no Neural Engine here: skipped"); return }
    let detector = try SkinDetector(model: URL(fileURLWithPath: CommandLine.arguments[1]))
    let original = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2])), image = try SkinDetector.decode(original)

    let first = try detector.analyze(original)
    check("self-test picture", NativeFilter.selfTest(first))
    check("self-test picture, video mode", NativeFilter.selfTest(try detector.analyze(original, mode: .fast)))
    check("every pixel has an answer", first.runs.reduce(0, +) == first.width * first.height)
    check("same picture, same answer", try detector.analyze(original).runs == first.runs)

    // A phone's photo is stored lying down with a note which way is up. The face must be found where the browser shows it.
    let crop = image.cropping(to: CGRect(x: 0, y: 0, width: 512, height: 400))!, upright = place(try detector.analyze(file(crop, .jpeg)))
    for orientation in 2...8 {
        // Stored so that turning it by `orientation` gives the upright picture again.
        let back = [2: 2, 3: 3, 4: 4, 5: 5, 6: 8, 7: 7, 8: 6][orientation]!
        let stored = try SkinDetector.decode(file(crop, .png, orientation: back))
        let r = try detector.analyze(file(stored, .jpeg, orientation: orientation)), p = place(r)
        check("turned photo \(orientation)", r.width == 512 && r.height == 400 && abs(p.x - upright.x) < 0.02 && abs(p.y - upright.y) < 0.02, "\(r.width)x\(r.height) \(p) \(upright)")
    }

    for type in [UTType.png, .heic, .gif] {
        check("as \(type.identifier)", NativeFilter.selfTest(try detector.analyze(file(image, type))))
    }
    let grey = drawn(512, 512) { $0.draw(image, in: CGRect(x: 0, y: 0, width: 512, height: 512)); $0.setBlendMode(.saturation); $0.setFillColor(gray: 0.5, alpha: 1); $0.fill(CGRect(x: 0, y: 0, width: 512, height: 512)) }
    check("black and white", try detector.analyze(file(grey, .jpeg)).containsSkin)
    let small = drawn(1600, 900) { $0.setFillColor(red: 0.35, green: 0.45, blue: 0.4, alpha: 1); $0.fill(CGRect(x: 0, y: 0, width: 1600, height: 900)); $0.draw(image, in: CGRect(x: 1200, y: 300, width: 160, height: 160)) }
    check("small in a large picture", try detector.analyze(file(small, .jpeg)).containsSkin)

    // Nobody there.
    for (name, colour) in ["white": (1.0, 1.0, 1.0), "black": (0, 0, 0), "blue": (0.1, 0.3, 0.8), "green": (0.2, 0.5, 0.2)] {
        let plain = drawn(900, 600) { $0.setFillColor(red: colour.0, green: colour.1, blue: colour.2, alpha: 1); $0.fill(CGRect(x: 0, y: 0, width: 900, height: 600)) }
        let r = try detector.analyze(file(plain, .png))
        check("plain \(name)", !r.containsSkin && r.runs.reduce(0, +) == r.width * r.height)
    }
    for (w, h) in [(1, 1), (3, 700), (700, 3), (4000, 40)] {
        let r = try detector.analyze(file(drawn(w, h) { _ in }, .png))
        check("\(w) x \(h)", r.runs.reduce(0, +) == r.width * r.height)
    }

    // Not a whole picture: an error, never "no skin".
    let png = file(image, .png), heic = file(image, .heic)
    let preview = NSMutableData(), out = CGImageDestinationCreateWithData(preview, UTType.jpeg.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(out, image, [kCGImageDestinationEmbedThumbnail: true] as CFDictionary)  // has a small picture inside, with its own end
    precondition(CGImageDestinationFinalize(out))
    check("with a preview inside", try detector.analyze(preview as Data).containsSkin)
    let damaged: [(String, Data)] = [
        ("nothing", Data()), ("text", Data("<html>not found</html>".utf8)), ("noise", Data((0..<5000).map { UInt8(truncatingIfNeeded: $0 &* 97) })),
        ("only the start of a JPEG", original.prefix(400)), ("half a JPEG", original.prefix(original.count / 2)),
        ("a JPEG without its end", original.prefix(original.count * 9 / 10)), ("half a PNG", png.prefix(png.count / 2)),
        ("half a JPEG with a preview", (preview as Data).prefix(preview.length / 2)), ("most of a HEIC", heic.prefix(heic.count * 9 / 10)),
        ("a kind nobody sends", file(image, .bmp))]
    for (name, data) in damaged {
        do { let r = try detector.analyze(data); check(name, false, "was read as \(r.width)x\(r.height), skin: \(r.containsSkin)") }
        catch { check(name, "\(error)".contains(SkinDetector.undecodable), "\(error)") }
    }
    // Three at once, as the extension sends them.
    let lock = NSLock(); nonisolated(unsafe) var same = 0
    DispatchQueue.concurrentPerform(iterations: 24) { _ in
        if let r = try? detector.analyze(original), r.runs == first.runs { lock.lock(); same += 1; lock.unlock() }
    }
    check("many at once", same == 24, "\(same) of 24")
}

if #available(macOS 14.0, *) {
    do { try run() } catch { check("a picture that should be read", false, "\(error)") }
} else { print("needs macOS 14: skipped") }
print(failed == 0 ? "SkinDetector: \(count) checks passed" : "\(failed) of \(count) checks FAILED")
exit(failed == 0 ? 0 : 1)
