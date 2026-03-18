import CoreGraphics

struct ImageHash {
    /// Calculate perceptual dHash of a CGImage (difference hash).
    /// Produces a 64-bit hash by comparing adjacent pixels in a 9x8 grayscale thumbnail.
    static func calculateDHash(image: CGImage) -> UInt64 {
        let targetW = 9
        let targetH = 8

        guard let ctx = CGContext(
            data: nil,
            width: targetW,
            height: targetH,
            bitsPerComponent: 8,
            bytesPerRow: targetW,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ) else { return 0 }

        ctx.interpolationQuality = .medium
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))

        guard let data = ctx.data else { return 0 }
        let pixels = data.bindMemory(to: UInt8.self, capacity: targetW * targetH)

        var hash: UInt64 = 0
        for row in 0..<targetH {
            for col in 0..<(targetW - 1) {
                let idx = row * targetW + col
                if pixels[idx] > pixels[idx + 1] {
                    hash |= 1 << (row * 8 + col)
                }
            }
        }
        return hash
    }

    /// Hamming distance between two hashes (number of differing bits).
    static func hammingDistance(_ a: UInt64, _ b: UInt64) -> Int {
        return (a ^ b).nonzeroBitCount
    }
}
