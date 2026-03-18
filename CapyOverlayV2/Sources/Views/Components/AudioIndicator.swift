import SwiftUI

struct AudioIndicator: View {
    @ObservedObject var appState: AppState

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: iconName)
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(iconColor)
            Text(label)
                .font(.system(size: 8, weight: .medium, design: .rounded))
                .foregroundStyle(iconColor.opacity(0.9))
        }
        .padding(.horizontal, 5)
        .padding(.vertical, 3)
        .background(
            Capsule()
                .fill(bgColor)
                .overlay(
                    Capsule()
                        .strokeBorder(borderColor, lineWidth: 0.5)
                )
        )
        .help(tooltip)
    }

    private var iconName: String {
        if appState.hasBlackHole && appState.blackHoleIsInput {
            return "waveform"
        } else if appState.hasBlackHole {
            return "waveform"
        } else {
            return "speaker.slash"
        }
    }

    private var iconColor: Color {
        if appState.hasBlackHole && appState.blackHoleIsInput {
            return .green
        } else if appState.hasBlackHole {
            return .orange
        } else {
            return .secondary
        }
    }

    private var bgColor: Color {
        if appState.hasBlackHole && appState.blackHoleIsInput {
            return Color.green.opacity(0.1)
        } else if appState.hasBlackHole {
            return Color.orange.opacity(0.1)
        } else {
            return Color.white.opacity(0.04)
        }
    }

    private var borderColor: Color {
        if appState.hasBlackHole && appState.blackHoleIsInput {
            return Color.green.opacity(0.3)
        } else if appState.hasBlackHole {
            return Color.orange.opacity(0.3)
        } else {
            return Color.white.opacity(0.08)
        }
    }

    private var label: String {
        if appState.hasBlackHole && appState.blackHoleIsInput {
            return "BH"
        } else if appState.hasBlackHole {
            return "BH"
        } else {
            return "No BH"
        }
    }

    private var tooltip: String {
        if appState.hasBlackHole && appState.blackHoleIsInput {
            return "BlackHole active as input — audio routing enabled"
        } else if appState.hasBlackHole {
            return "BlackHole installed but not set as input"
        } else {
            return "BlackHole not detected — install for audio routing"
        }
    }
}
