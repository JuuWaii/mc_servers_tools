// 方屿 BlockIsle · original isometric artwork. Draw directly at every scale in sRGB.
// No app launch, browser, fonts or network needed. An optional second path exports
// the identical, tightly-framed web mark used by the sidebar and browser tabs.
import CoreGraphics
import Foundation
import ImageIO

let destination = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: false)
let space = CGColorSpace(name: CGColorSpace.sRGB)!
typealias Point = (CGFloat, CGFloat)

func color(_ rgb: Int, _ alpha: CGFloat = 1) -> CGColor {
    let components = [16, 8, 0].map { CGFloat((rgb >> $0) & 255) / 255 } + [alpha]
    return CGColor(colorSpace: space, components: components)!
}

func render(_ size: Int, to url: URL, web: Bool = false) {
    let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                        space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let small = size <= 48
    let scale = CGFloat(size) / (web ? 836 : 1024)
    ctx.translateBy(x: 0, y: CGFloat(size))
    ctx.scaleBy(x: scale, y: -scale)
    if web { ctx.translateBy(x: -94, y: -94) }
    func polygon(_ points: [Point]) -> CGPath {
        let path = CGMutablePath()
        path.addLines(between: points.map { CGPoint(x: $0.0, y: $0.1) })
        path.closeSubpath()
        return path
    }
    func fill(_ path: CGPath, _ rgb: Int, _ opacity: CGFloat = 1) {
        ctx.setFillColor(color(rgb, opacity))
        ctx.addPath(path)
        ctx.fillPath()
    }
    func poly(_ p: [Point], _ rgb: Int, _ opacity: CGFloat = 1) { fill(polygon(p), rgb, opacity) }
    func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ rgb: Int, _ a: CGFloat = 1) {
        ctx.setFillColor(color(rgb, a))
        ctx.fill(CGRect(x: x, y: y, width: w, height: h))
    }
    func shade(_ shape: CGPath, _ top: Int, _ bottom: Int, tilt: CGFloat = 0) {
        ctx.saveGState()
        ctx.addPath(shape)
        ctx.clip()
        let b = shape.boundingBox
        let fill = CGGradient(colorsSpace: space, colors: [color(top), color(bottom)] as CFArray, locations: nil)!
        ctx.drawLinearGradient(fill, start: CGPoint(x: b.midX - tilt, y: b.minY),
                              end: CGPoint(x: b.midX + tilt, y: b.maxY),
                              options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        ctx.restoreGState()
    }
    func glow(_ x: CGFloat, _ y: CGFloat, _ r: CGFloat, _ rgb: Int, _ opacity: CGFloat) {
        let p = CGPoint(x: x, y: y)
        let colors = [color(rgb, opacity), color(rgb, 0)] as CFArray
        ctx.drawRadialGradient(CGGradient(colorsSpace: space, colors: colors, locations: nil)!,
                               startCenter: p, startRadius: 0, endCenter: p, endRadius: r, options: [])
    }
    func star(_ x: CGFloat, _ y: CGFloat, _ r: CGFloat) {
        ctx.saveGState()
        ctx.translateBy(x: x, y: y)
        ctx.scaleBy(x: r, y: r)
        poly([(0,-1.25),(0.24,-0.28),(1,0),(0.24,0.28),(0,1.25),(-0.24,0.28),(-1,0),(-0.24,-0.28)], 0xfffce0)
        ctx.restoreGState()
    }
    let tile = CGPath(roundedRect: CGRect(x: 100, y: 100, width: 824, height: 824),
                      cornerWidth: 186, cornerHeight: 186, transform: nil)
    if !web {
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -11 * scale), blur: 22 * scale, color: color(0x041e2b, 0.32))
        fill(tile, 0x082337)
        ctx.restoreGState()
    }
    ctx.saveGState()
    ctx.addPath(tile)
    ctx.clip()
    shade(tile, 0x123947, 0x051928, tilt: 95)
    glow(405, 460, 454, 0x0da896, 0.74)
    glow(704, 398, 362, 0x2bb991, 0.38)
    glow(180, 719, 320, 0x234d68, 0.5)
    if !small {
        star(553, 196, 18)
        star(235, 355, 13)
        star(795, 334, 13)
        star(706, 761, 12)
        for (x,y): Point in [(290,233),(463,260),(742,205),(802,408),(214,674),(641,816)] {
            rect(x, y, 7, 7, 0xd8fff1, 0.85)
        }
        glow(553, 196, 48, 0xfce1a3, 0.32)
    } else {
        ctx.translateBy(x: 512, y: 512)
        ctx.scaleBy(x: 1.10, y: 1.10)
        ctx.translateBy(x: -512, y: -512)
    }

    // The basalt plinth. Extra depth beneath the grass keeps the two facets
    // distinct in dark themes and in the tiny Finder list icon.
    let left: [Point] = [(176,484),(512,636),(512,810),(395,757),(395,735),(322,702),(322,670),
                         (234,630),(234,601),(176,575)]
    let right: [Point] = [(512,636),(848,484),(848,579),(794,604),(794,640),(727,671),(727,712),
                          (633,755),(633,727),(588,748),(588,776),(512,810)]
    shade(polygon(left), 0x9fc2ab, 0x355370, tilt: 66)
    shade(polygon(right), 0x46817f, 0x163354, tilt: 58)
    if !small {
        poly([(235,560),(316,594),(316,666),(235,630)], 0x75a49d)
        poly([(262,591),(316,615),(316,644),(262,620)], 0xbad5ad, 0.64)
        poly([(429,642),(512,679),(512,758),(429,721)], 0x689a9b)
        poly([(467,659),(512,679),(512,721),(467,701)], 0x81aca1)
        poly([(512,684),(571,657),(571,746),(512,773)], 0x306279)
        poly([(632,655),(727,612),(727,712),(632,755)], 0x254964)
        poly([(656,650),(697,631),(697,668),(656,687)], 0x327274)
        poly([(752,600),(794,581),(794,640),(752,659)], 0x255365)
        poly([(469,783),(512,803),(512,842),(469,822)], 0x417f84, 0.82)
        poly([(512,803),(554,784),(554,823),(512,842)], 0x295267, 0.86)
    }
    shade(polygon([(176,484),(512,636),(512,696),(439,663),(439,682),(266,604),
                   (266,578),(176,537)]), 0x45c87b, 0x108567)
    shade(polygon([(512,636),(848,484),(848,535),(762,574),(762,598),(702,625),
                   (702,602),(613,643),(613,683),(561,706),(561,674),(512,696)]), 0x168074, 0x044553)
    let grass = polygon([(176,484),(512,332),(848,484),(512,636)])
    shade(grass, 0xf1fc8d, 0x52e198, tilt: 117)
    poly([(176,484),(512,636),(512,646),(176,494)], 0xd7ff99, 0.7)
    poly([(512,636),(848,484),(848,493),(512,645)], 0x6cf2a3, 0.55)
    poly([(277,483),(397,420),(741,457),(804,485),(606,574),(567,558),(501,584)], 0x117361, 0.40)
    // A single river runs between the pine and the light in the cabin.
    let river: [Point] = [(363,460),(425,432),(550,489),(474,524),(512,541),
                          (427,598),(335,556),(425,515),(391,500),(435,481)]
    shade(polygon(river), 0x32c8bb, 0x83f9fb, tilt: 12)
    poly([(335,556),(427,598),(512,541),(472,559),(421,583),(360,555),(425,515)], 0xd5fff3, 0.88)
    let waterfall = polygon([(335,556),(427,598),(427,815),(384,797),(384,840),(356,827),(356,756),(335,747)])
    shade(waterfall, 0xb8fff2, 0x1bafde, tilt: 34)
    poly([(386,579),(427,598),(427,815),(386,797)], 0x0071be, 0.36)
    if !small {
        poly([(349,562),(366,570),(366,696),(349,688)], 0xf2fff5, 0.77)
        poly([(379,634),(391,639),(391,747),(379,741)], 0xaffff4)
        rect(399, 823, 15, 22, 0x39c9ef)
        rect(317, 705, 9, 21, 0x90f4ee)
        rect(324, 782, 11, 10, 0x60d0e8)
        glow(371, 798, 109, 0x08ccff, 0.24)
    }
    // Cabin with amber windows and a sunlit copper ridge.
    poly([(496,371),(560,291),(633,428),(633,527),(496,465)], 0x7c4234)
    poly([(633,425),(742,376),(742,477),(633,527)], 0x492e34)
    if !small {
        for dy: CGFloat in [0, 26, 52] {
            poly([(495,390+dy),(633,452+dy),(633,455+dy),(495,393+dy)], 0x432839, 0.48)
            poly([(633,452+dy),(742,403+dy),(742,406+dy),(633,455+dy)], 0x2e2030, 0.48)
        }
    }
    poly([(519,390),(603,428),(603,515),(519,477)], 0x341e27)
    shade(polygon([(529,407),(594,436),(594,487),(529,458)]), 0xfffbbb, 0xffae32)
    poly([(656,442),(715,415),(715,463),(656,490)], 0xffbd46)
    if !small {
        poly([(557,416),(565,420),(565,477),(557,473)], 0x874635)
        poly([(523,424),(599,459),(599,466),(523,431)], 0x874635)
        poly([(682,425),(690,421),(690,478),(682,481)], 0x854133)
    }
    glow(560, 447, 94, 0xffb327, 0.38)
    glow(692, 450, 89, 0xff8321, 0.36)
    poly([(467,404),(560,271),(650,449),(650,469),(560,324),(467,425)], 0x4f3135)
    let roof = polygon([(560,270),(679,216),(768,395),(650,449)])
    shade(roof, 0xffaa45, 0xd94b28, tilt: -22)
    poly([(672,217),(688,209),(720,274),(685,239)], 0xf98238)
    if !small {
        for dy: CGFloat in [43,88,133] {
            let d = dy * 0.50
            poly([(560+d,270+dy),(679+d,216+dy),(682+d,223+dy),(563+d,277+dy)], 0xaa352b, 0.45)
        }
        poly([(659,231),(693,246),(693,303),(659,287)], 0x974733)
        poly([(693,246),(719,234),(719,291),(693,303)], 0x603334)
        poly([(659,231),(685,219),(719,234),(693,246)], 0xffdb92)
        rect(703,178,22,22,0xffebc7,0.72)
        rect(691,152,13,13,0xfff2d8,0.45)
    }
    poly([(467,404),(560,270),(650,449),(650,425),(560,243),(467,377)], 0xffdc83)
    poly([(560,243),(679,189),(690,211),(560,270)], 0xffb555)
    poly([(560,243),(679,189),(682,196),(563,250)], 0xffe095)
    poly([(650,449),(768,395),(768,411),(650,465)], 0x6f2c25)

    if !small {
        for (x,y): Point in [(575,514),(543,528),(511,542)] {
            poly([(x-20,y),(x+2,y-10),(x+26,y+1),(x+4,y+11)], 0x1f665e, 0.75)
            poly([(x-20,y-4),(x+2,y-14),(x+26,y-3),(x+4,y+7)], 0xf8f0b1)
        }
        for (x,y): Point in [(289,509),(625,562),(752,499)] {
            poly([(x-19,y),(x-19,y-16),(x-9,y-11),(x-9,y-22),(x,y-18),(x,y-10),(x+8,y-14),(x+8,y)], 0x168857)
            rect(x+5, y-23, 11, 11, 0xfffbac)
        }
    }
    // A stepped evergreen, built out of three thick boughs.
    poly([(354,403),(389,419),(389,523),(354,507)], 0x9b6538)
    poly([(389,419),(417,406),(417,510),(389,523)], 0x583837)
    func bough(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat, _ depth: CGFloat,
               _ lit: Int, _ side: Int, _ top: Int) {
        let h = radius * 0.45
        shade(polygon([(x-radius,y),(x,y+h),(x,y+h+depth),(x-radius,y+depth)]), lit, 0x0f9464)
        shade(polygon([(x,y+h),(x+radius,y),(x+radius,y+depth),(x,y+h+depth)]), side, 0x005454)
        poly([(x-radius,y),(x,y-h),(x+radius,y),(x,y+h)], top)
        poly([(x-radius,y),(x,y-h),(x,y+h)], 0xf6ffae, 0.30)
    }
    bough(377,362,122,74,0x46d97c,0x08796a,0x58eb87)
    bough(377,286,91,78,0x6bfb92,0x0d9b67,0x83fa84)
    bough(377,210,55,85,0x9dfc75,0x36d37b,0xc9ff89)
    if !small {
        ctx.setStrokeColor(color(0xc5ffeb, 0.24))
        ctx.addPath(tile)
        ctx.setLineWidth(7)
        ctx.strokePath()
    }
    ctx.restoreGState()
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
if CommandLine.arguments.count > 2 {
    render(192, to: URL(fileURLWithPath: CommandLine.arguments[2]), web: true)
}
