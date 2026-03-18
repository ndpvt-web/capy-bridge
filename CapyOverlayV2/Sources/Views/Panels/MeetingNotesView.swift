import SwiftUI

struct MeetingNotesView: View {
    @ObservedObject var appState: AppState
    let onStart: (String?) -> Void
    let onStop: () -> Void
    let onTitleUpdate: (String) -> Void

    @State private var title: String = ""
    @State private var titleDebounce: Task<Void, Never>?
    @State private var isStartingLive: Bool = false

    var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack {
                Circle()
                    .fill(appState.isLiveTranscriptionActive ? Color.red : (appState.isMeetingActive ? Color.red : Color.gray))
                    .frame(width: 8, height: 8)
                    .overlay(
                        (appState.isLiveTranscriptionActive || appState.isMeetingActive)
                            ? Circle().stroke(Color.red.opacity(0.4), lineWidth: 2).scaleEffect(1.5)
                            : nil
                    )
                Text("Notes")
                    .font(.system(size: 14, weight: .semibold, design: .rounded))
                Spacer()

                if appState.isLiveTranscriptionActive {
                    HStack(spacing: 4) {
                        Image(systemName: "waveform")
                            .font(.system(size: 9))
                            .foregroundStyle(.green)
                        Text("LIVE")
                            .font(.system(size: 9, weight: .bold, design: .rounded))
                            .foregroundStyle(.green)
                        if appState.liveTranscript.count > 0 {
                            Text("\(appState.liveTranscript.count) segs")
                                .font(.system(size: 9, design: .monospaced))
                                .foregroundStyle(.secondary)
                        }
                    }
                } else if appState.isMeetingActive {
                    Text(appState.meetingStatus)
                        .font(.system(size: 11, weight: .medium, design: .rounded))
                        .foregroundStyle(.green)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            Divider().opacity(0.3)

            // Title row (for batch recording)
            if !appState.isLiveTranscriptionActive {
                HStack {
                    TextField("Meeting title...", text: $title)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12, design: .rounded))
                        .onChange(of: title) { _ in debounceTitleUpdate() }
                    Spacer()
                    Text(appState.meetingTimerFormatted)
                        .font(.system(size: 13, weight: .semibold, design: .monospaced))
                        .foregroundStyle(appState.isMeetingActive ? .primary : .secondary)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
            }

            // Speaker pills (when live)
            if appState.isLiveTranscriptionActive && !appState.liveSpeakers.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(appState.liveSpeakers, id: \.id) { speaker in
                            HStack(spacing: 3) {
                                Circle()
                                    .fill(speakerColor(speaker.id))
                                    .frame(width: 6, height: 6)
                                Text(speaker.label)
                                    .font(.system(size: 9, weight: .medium, design: .rounded))
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(
                                Capsule().fill(speakerColor(speaker.id).opacity(0.15))
                            )
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 4)
                }
            }

            // Transcript display
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        if appState.isLiveTranscriptionActive {
                            // Live transcript entries
                            ForEach(appState.liveTranscript) { entry in
                                liveTranscriptRow(entry: entry)
                                    .id(entry.id)
                            }

                            // Partial indicator
                            if !appState.livePartialStatus.isEmpty {
                                HStack(spacing: 6) {
                                    ProgressView()
                                        .scaleEffect(0.5)
                                        .frame(width: 10, height: 10)
                                    Text(appState.livePartialStatus)
                                        .font(.system(size: 10, design: .rounded))
                                        .foregroundStyle(.secondary)
                                        .italic()
                                }
                                .padding(.leading, 44)
                                .padding(.vertical, 2)
                                .id("live-partial")
                            }
                        } else {
                            // Batch meeting transcript
                            ForEach(appState.meetingTranscript) { entry in
                                batchTranscriptRow(entry: entry)
                                    .id(entry.id)
                            }

                            if !appState.meetingPartialText.isEmpty {
                                HStack(spacing: 6) {
                                    ProgressView()
                                        .scaleEffect(0.5)
                                        .frame(width: 10, height: 10)
                                    Text(appState.meetingPartialText)
                                        .font(.system(size: 10, design: .rounded))
                                        .foregroundStyle(.secondary)
                                        .italic()
                                }
                                .padding(.leading, 44)
                                .id("batch-partial")
                            }
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                }
                .frame(maxHeight: .infinity)
                .background(
                    RoundedRectangle(cornerRadius: 8)
                        .fill(Color.white.opacity(0.03))
                )
                .padding(.horizontal, 12)
                .onChange(of: appState.liveTranscript.count) { _ in
                    withAnimation {
                        if let last = appState.liveTranscript.last {
                            proxy.scrollTo(last.id, anchor: .bottom)
                        } else if !appState.livePartialStatus.isEmpty {
                            proxy.scrollTo("live-partial", anchor: .bottom)
                        }
                    }
                }
                .onChange(of: appState.meetingTranscript.count) { _ in
                    withAnimation {
                        if let last = appState.meetingTranscript.last {
                            proxy.scrollTo(last.id, anchor: .bottom)
                        }
                    }
                }
            }

            // Notes section (from batch meetings)
            if !appState.isLiveTranscriptionActive && !appState.meetingNotes.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Image(systemName: "note.text")
                            .font(.system(size: 9))
                            .foregroundStyle(.secondary)
                        Text("Notes")
                            .font(.system(size: 10, weight: .medium, design: .rounded))
                            .foregroundStyle(.secondary)
                    }
                    Text(appState.meetingNotes)
                        .font(.system(size: 11, design: .rounded))
                        .foregroundStyle(.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 8).fill(Color.white.opacity(0.06)))
                .padding(.horizontal, 12)
                .padding(.top, 6)
            }

            // Summary
            if !appState.meetingSummary.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Image(systemName: "doc.text")
                            .font(.system(size: 9))
                            .foregroundStyle(.purple)
                        Text("Summary")
                            .font(.system(size: 10, weight: .medium, design: .rounded))
                            .foregroundStyle(.secondary)
                    }
                    Text(appState.meetingSummary)
                        .font(.system(size: 11, design: .rounded))
                        .foregroundStyle(.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 8).fill(Color.purple.opacity(0.08)))
                .padding(.horizontal, 12)
                .padding(.top, 6)
            }

            Divider().opacity(0.3).padding(.top, 8)

            // Action buttons
            HStack(spacing: 8) {
                // Live transcription button
                Button(action: { toggleLive() }) {
                    HStack(spacing: 4) {
                        Image(systemName: appState.isLiveTranscriptionActive ? "stop.circle.fill" : "waveform")
                            .font(.system(size: 11))
                        Text(appState.isLiveTranscriptionActive ? "Stop Live" : "Live")
                            .font(.system(size: 12, weight: .semibold, design: .rounded))
                    }
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 8)
                            .fill(appState.isLiveTranscriptionActive ? Color.red.opacity(0.8) : Color.blue.opacity(0.8))
                    )
                }
                .buttonStyle(.plain)
                .disabled(isStartingLive)

                // Batch recording button
                Button(action: {
                    if appState.isMeetingActive {
                        onStop()
                    } else {
                        onStart(title.isEmpty ? nil : title)
                    }
                }) {
                    HStack(spacing: 4) {
                        Image(systemName: appState.isMeetingActive ? "stop.fill" : "record.circle")
                            .font(.system(size: 11))
                        Text(appState.isMeetingActive ? "Stop Rec" : "Record")
                            .font(.system(size: 12, weight: .semibold, design: .rounded))
                    }
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 8)
                            .fill(appState.isMeetingActive ? Color.red.opacity(0.8) : Color.green.opacity(0.8))
                    )
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
    }

    // Live transcript row with speaker label + color
    private func liveTranscriptRow(entry: LiveTranscriptEntry) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            // Show speaker label on change
            if entry.speakerChanged {
                HStack(spacing: 4) {
                    Circle()
                        .fill(speakerColor(entry.speaker))
                        .frame(width: 5, height: 5)
                    Text(entry.speakerLabel)
                        .font(.system(size: 9, weight: .semibold, design: .rounded))
                        .foregroundStyle(speakerColor(entry.speaker))
                    Text(entry.timestampLabel)
                        .font(.system(size: 8, design: .monospaced))
                        .foregroundStyle(.secondary.opacity(0.5))
                    Spacer()
                }
                .padding(.top, 6)
                .padding(.bottom, 1)
            }

            // Text
            HStack(alignment: .top, spacing: 6) {
                Rectangle()
                    .fill(speakerColor(entry.speaker))
                    .frame(width: 2)
                    .padding(.vertical, 1)

                Text(entry.text)
                    .font(.system(size: 11, design: .rounded))
                    .foregroundStyle(.primary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 8)
        }
    }

    // Batch transcript row (from 30s chunk recording)
    private func batchTranscriptRow(entry: MeetingTranscriptEntry) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(entry.timestampLabel)
                .font(.system(size: 9, weight: .medium, design: .monospaced))
                .foregroundStyle(.secondary)
                .frame(width: 36, alignment: .trailing)
                .padding(.top, 2)
            Rectangle()
                .fill(Color.white.opacity(0.1))
                .frame(width: 1)
            Text(entry.text)
                .font(.system(size: 11, design: .rounded))
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func toggleLive() {
        isStartingLive = true
        Task {
            let config = Configuration.parse()
            let client = APIClient(baseURL: config.baseURL, token: config.token)
            do {
                if appState.isLiveTranscriptionActive {
                    try await client.liveStop()
                } else {
                    try await client.liveStart()
                }
            } catch {
                print("[MeetingNotes] Live toggle error: \(error)")
            }
            await MainActor.run {
                isStartingLive = false
            }
        }
    }

    private func speakerColor(_ speakerId: String) -> Color {
        let colors: [Color] = [.blue, .green, .orange, .purple, .pink, .cyan]
        // Hash speaker ID to pick a consistent color
        let hash = speakerId.unicodeScalars.reduce(0) { $0 &+ Int($1.value) }
        return colors[abs(hash) % colors.count]
    }

    private func debounceTitleUpdate() {
        titleDebounce?.cancel()
        titleDebounce = Task {
            try? await Task.sleep(nanoseconds: 800_000_000)
            if !Task.isCancelled && appState.isMeetingActive {
                onTitleUpdate(title)
            }
        }
    }
}
