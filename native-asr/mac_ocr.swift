import Foundation
import Vision
import AppKit

// Lightweight native macOS Apple Vision OCR CLI (zh-Hans + zh-Hant + en-US)
// Usage: mac_ocr <image_path>

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: mac_ocr <image_path>\n", stderr)
    exit(1)
}

let imagePath = CommandLine.arguments[1]
guard let nsImage = NSImage(contentsOfFile: imagePath) else {
    fputs("Failed to load image: \(imagePath)\n", stderr)
    exit(2)
}

var proposedRect = NSRect(origin: .zero, size: nsImage.size)
guard let cgImage = nsImage.cgImage(forProposedRect: &proposedRect, context: nil, hints: nil) else {
    fputs("Failed to convert image to CGImage\n", stderr)
    exit(3)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = ["zh-Hans", "en-US", "zh-Hant"]

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
    try handler.perform([request])
    let observations = request.results ?? []
    // Sort top-to-bottom (Vision y goes bottom-to-top), then left-to-right for same visual line
    let sorted = observations.sorted { a, b in
        let dy = abs(a.boundingBox.midY - b.boundingBox.midY)
        if dy > 0.015 {
            return a.boundingBox.midY > b.boundingBox.midY
        }
        return a.boundingBox.minX < b.boundingBox.minX
    }
    var lines: [String] = []
    for obs in sorted {
        if let top = obs.topCandidates(1).first {
            let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                lines.append(text)
            }
        }
    }
    print(lines.joined(separator: "\n"))
} catch {
    fputs("OCR failed: \(error.localizedDescription)\n", stderr)
    exit(4)
}
