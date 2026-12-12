// Render the ConsoleMark artwork directly at each size, without a window server.
import CoreGraphics
import Foundation
import ImageIO

let destination = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: false)
let space = CGColorSpace(name: CGColorSpace.sRGB)!
func color(_ rgb: Int, _ alpha: CGFloat = 1) -> CGColor {
    let components = [16, 8, 0].map { CGFloat((rgb >> $0) & 255) / 255 } + [alpha]
    return CGColor(colorSpace: space, components: components)!
}

func render(_ size: Int, to url: URL) {
    let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                        space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let scale = CGFloat(size) / 1024
    ctx.translateBy(x: 0, y: CGFloat(size))
    ctx.scaleBy(x: scale, y: -scale)

    func gradient(_ shape: CGPath, _ top: Int, _ bottom: Int) {
        ctx.saveGState()
        ctx.addPath(shape)
        ctx.clip()
        let bounds = shape.boundingBox
        let fill = CGGradient(colorsSpace: space, colors: [color(top), color(bottom)] as CFArray, locations: nil)!
        ctx.drawLinearGradient(fill, start: CGPoint(x: bounds.midX, y: bounds.minY),
                              end: CGPoint(x: bounds.midX, y: bounds.maxY), options: [])
        ctx.restoreGState()
    }
    func polygon(_ points: [(CGFloat, CGFloat)]) -> CGPath {
        let shape = CGMutablePath()
        shape.addLines(between: points.map { CGPoint(x: $0.0, y: $0.1) })
        shape.closeSubpath()
        return shape
    }
    func shadow(_ shape: CGPath, fill: Int, blur: CGFloat, offset: CGFloat) {
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -offset * scale), blur: blur * scale, color: color(0x082E63, 0.27))
        ctx.setFillColor(color(fill))
        ctx.addPath(shape)
        ctx.fillPath()
        ctx.restoreGState()
    }

    let tile = CGPath(roundedRect: CGRect(x: 100, y: 100, width: 824, height: 824),
                      cornerWidth: 186, cornerHeight: 186, transform: nil)
    shadow(tile, fill: 0xFFFFFF, blur: 28, offset: 12)
    gradient(tile, 0xFFFFFF, 0xDFEEFF)
    // Keep the mark's 36-unit geometry in sync with WorldArt.tsx and favicon.svg.
    ctx.translateBy(x: 512, y: 512)
    let unit: CGFloat = size <= 32 ? 22 : 20.5
    ctx.scaleBy(x: unit, y: unit)
    ctx.translateBy(x: -18, y: -18.5)
    for y: CGFloat in [20, 11] {
        ctx.saveGState()
        ctx.translateBy(x: 18, y: y)
        let block = polygon([(-16,0), (0,-8), (16,0), (16,6), (0,14), (-16,6)])
        shadow(block, fill: 0x216CC6, blur: 30, offset: 16)
        gradient(polygon([(-16,0), (0,8), (0,14), (-16,6)]), 0x3097FF, 0x1969D0)
        gradient(polygon([(16,0), (0,8), (0,14), (16,6)]), 0x1863C4, 0x0B428F)
        gradient(polygon([(0,-8), (16,0), (0,8), (-16,0)]), 0x73C6FF, 0x419AF6)
        ctx.restoreGState()
    }
    ctx.addPath(polygon([(9,10.5), (18,6), (27,10.5), (23,12.5), (18,10), (13,12.5)]))
    ctx.setFillColor(color(0xFFFFFF))
    ctx.fillPath()
    ctx.setStrokeColor(color(0xB2F7DC))
    ctx.setLineWidth(2)
    ctx.move(to: CGPoint(x: 24, y: 28))
    ctx.addLine(to: CGPoint(x: 29, y: 25.5))
    ctx.strokePath()
    let output = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil)!
    CGImageDestinationAddImage(output, ctx.makeImage()!, nil)
    precondition(CGImageDestinationFinalize(output))
}

for points in [16, 32, 128, 256, 512] {
    for factor in [1, 2] {
        let filename = "icon_\(points)x\(points)\(factor == 2 ? "@2x" : "").png"
        render(points * factor, to: destination.appendingPathComponent(filename))
    }
}
