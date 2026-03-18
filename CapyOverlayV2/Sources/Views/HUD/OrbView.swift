import SwiftUI

struct OrbView: View {
    let state: VoiceState
    let size: CGFloat

    init(state: VoiceState, size: CGFloat = 40) {
        self.state = state
        self.size = size
    }

    private var orbColor: Color {
        switch state {
        case .idle: return Color.gray
        case .listening: return Color.blue
        case .activated: return Color.purple
        case .processing: return Color.blue
        case .speaking: return Color.green
        case .error: return Color.red
        }
    }

    private var animationPeriod: Double {
        switch state {
        case .idle: return 4.0
        case .listening: return 2.5
        case .activated: return 0.8
        case .processing: return 1.0
        case .speaking: return 0.5
        case .error: return 0
        }
    }

    private var pulseIntensity: CGFloat {
        switch state {
        case .idle: return 0.06
        case .listening: return 0.18
        case .activated: return 0.28
        case .processing: return 0.12
        case .speaking: return 0.22
        case .error: return 0
        }
    }

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 20)) { timeline in
            let t = timeline.date.timeIntervalSinceReferenceDate
            let phase: CGFloat = animationPeriod > 0
                ? CGFloat(sin(t / animationPeriod * .pi * 2) * 0.5 + 0.5)
                : 0

            ZStack {
                // Outer glow pulse
                Circle()
                    .fill(orbColor.opacity(0.10 + Double(phase) * 0.08))
                    .frame(width: size * 0.9, height: size * 0.9)
                    .scaleEffect(1.0 + phase * pulseIntensity)

                // Inner core with radial gradient
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [orbColor, orbColor.opacity(0.65)],
                            center: .center,
                            startRadius: size * 0.05,
                            endRadius: size * 0.3
                        )
                    )
                    .frame(width: size * 0.5, height: size * 0.5)
                    .shadow(
                        color: orbColor.opacity(0.35 + Double(phase) * 0.35),
                        radius: 4 + phase * 4
                    )

                // Spinner arc for processing state
                if state == .processing {
                    Circle()
                        .trim(from: 0, to: 0.3)
                        .stroke(Color.white.opacity(0.7), lineWidth: 2)
                        .frame(width: size * 0.7, height: size * 0.7)
                        .rotationEffect(
                            .degrees(t.truncatingRemainder(dividingBy: 1.0) * 360)
                        )
                }
            }
        }
        .frame(width: size, height: size)
    }
}
