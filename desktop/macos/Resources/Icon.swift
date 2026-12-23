import AppKit

// Draw the same three strokes as web/public/icon.svg into a macOS icon canvas.
// Each size is rasterized from the curves, including the non-Retina menu sizes.
func render(_ size: Int, to url: URL) throws {
    let context = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!,
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let scale = CGFloat(size) / 1024
    context.scaleBy(x: scale, y: scale)
    context.translateBy(x: 0, y: 1024)
    context.scaleBy(x: 1, y: -1)
    let bounds = CGRect(x: 100, y: 100, width: 824, height: 824)
    let tile = CGPath(roundedRect: bounds, cornerWidth: 190, cornerHeight: 190, transform: nil)
    context.saveGState()
    context.setShadow(offset: CGSize(width: 0, height: -18 * scale), blur: 28 * scale,
                      color: CGColor(gray: 0, alpha: 0.22))
    context.addPath(tile)
    context.setFillColor(CGColor(red: 0.02, green: 0.36, blue: 0.28, alpha: 1))
    context.fillPath()
    context.restoreGState()
    context.addPath(tile)
    context.clip()
    let colors = [CGColor(red: 0.08, green: 0.60, blue: 0.48, alpha: 1),
                  CGColor(red: 0.025, green: 0.42, blue: 0.34, alpha: 1),
                  CGColor(red: 0.01, green: 0.29, blue: 0.25, alpha: 1)]
    let surface = CGGradient(colorsSpace: context.colorSpace, colors: colors as CFArray, locations: nil)!
    context.drawLinearGradient(surface, start: CGPoint(x: 300, y: 100), end: CGPoint(x: 668, y: 924),
                               options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
    context.addPath(tile)
    context.setStrokeColor(CGColor(gray: 1, alpha: 0.15))
    context.setLineWidth(10)
    context.strokePath()
    context.translateBy(x: 100, y: 100)
    context.scaleBy(x: 824 / 64, y: 824 / 64)
    context.setLineCap(.round)
    context.setLineWidth(size < 64 ? 5.4 : 5)
    context.setStrokeColor(CGColor(gray: 1, alpha: 1))
    context.setShadow(offset: CGSize(width: 0, height: -5 * scale), blur: 7 * scale,
                      color: CGColor(gray: 0, alpha: 0.17))
    func stroke(_ x: CGFloat, _ y: CGFloat, _ a: CGFloat, _ b: CGFloat, _ c: CGFloat, _ d: CGFloat,
                _ endX: CGFloat, _ endY: CGFloat) {
        context.move(to: CGPoint(x: x, y: y))
        context.addCurve(to: CGPoint(x: endX, y: endY), control1: CGPoint(x: a, y: b), control2: CGPoint(x: c, y: d))
        context.strokePath()
    }
    stroke(12, 27, 22, 37, 19, 15, 36, 16)
    stroke(13, 37, 29, 49, 27, 16, 47, 24)
    stroke(25, 48, 37, 48, 36, 30, 51, 36)
    let bitmap = NSBitmapImageRep(cgImage: context.makeImage()!)
    try bitmap.representation(using: .png, properties: [:])!.write(to: url)
}

let directory = URL(fileURLWithPath: CommandLine.arguments[1])
for points in [16, 32, 128, 256, 512] {
    for scale in 1...2 {
        let suffix = scale == 1 ? "" : "@2x"
        try render(points * scale, to: directory.appendingPathComponent("icon_\(points)x\(points)\(suffix).png"))
    }
}
