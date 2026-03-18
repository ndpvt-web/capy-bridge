import SwiftUI
import Combine

struct TTSVoiceInfo: Identifiable, Hashable {
    let id: String
    let name: String
    let type: String
    let description: String
    let engine: String
    let language: String
    let gender: String
    init(name: String, type: String = "preset", description: String = "", engine: String = "qwen3", language: String = "English", gender: String = "Unknown") {
        self.id = engine + ":" + name
        self.name = name
        self.type = type
        self.description = description
        self.engine = engine
        self.language = language
        self.gender = gender
    }
}

struct MeetingTranscriptEntry: Identifiable {
    let id: UUID = UUID()
    let chunkIndex: Int
    let text: String
    var timestamp: String = ""
    var speaker: String? = nil

    var timestampLabel: String {
        let totalSeconds = chunkIndex * 30
        let m = totalSeconds / 60
        let s = totalSeconds % 60
        return String(format: "%02d:%02d", m, s)
    }
}

struct LiveTranscriptEntry: Identifiable {
    let id: UUID = UUID()
    let segmentIndex: Int
    let text: String
    let speaker: String
    let speakerLabel: String
    let speakerChanged: Bool
    let timestamp: Int // ms from start
    let transcriptionMs: Int

    var timestampLabel: String {
        let totalSeconds = timestamp / 1000
        let m = totalSeconds / 60
        let s = totalSeconds % 60
        return String(format: "%02d:%02d", m, s)
    }
}

enum ConnectionStatus: String {
    case disconnected = "Disconnected"
    case connecting = "Connecting..."
    case connected = "Connected"
    case error = "Error"
}

enum VoiceState: String {
    case idle = "Idle"
    case listening = "Listening"
    case activated = "Activated"
    case processing = "Processing"
    case speaking = "Speaking"
    case error = "Error"
}

enum ActiveFeature: String, CaseIterable, Hashable {
    case notes
    case proxy
    case call
    case macros
    case rec
}

class AppState: ObservableObject {
    // MARK: - Connection
    @Published var connectionStatus: ConnectionStatus = .disconnected
    @Published var lastError: String?

    // MARK: - Voice
    @Published var voiceState: VoiceState = .idle
    @Published var statusText: String = "Starting..."
    @Published var transcriptText: String = ""
    @Published var isInterim: Bool = false
    @Published var isMicMuted: Bool = false
    @Published var speakingText: String = ""

    // MARK: - Command execution
    @Published var commandText: String = ""
    @Published var commandSteps: [String] = []
    @Published var resultText: String = ""

    // MARK: - Feature states
    @Published var isMacroRecording: Bool = false
    @Published var macroStepCount: Int = 0
    @Published var macroRecordingId: String?
    @Published var isCallActive: Bool = false
    @Published var isMeetingActive: Bool = false
    @Published var isProxyActive: Bool = false

    // MARK: - Macro Library
    @Published var macroList: [MacroMetadata] = []
    @Published var macroLibraryLoading: Bool = false

    // MARK: - Audio Monitor
    @Published var hasBlackHole: Bool = false
    @Published var blackHoleIsInput: Bool = false
    @Published var defaultInputDevice: String = ""
    @Published var defaultOutputDevice: String = ""
    @Published var audioDeviceNames: [String] = []

    // MARK: - Voice Agent
    @Published var isVoiceAgentRunning: Bool = false

    // MARK: - Action subjects (HeaderView buttons -> AppDelegate handlers)
    let micToggleAction = PassthroughSubject<Void, Never>()
    let voiceAgentToggleAction = PassthroughSubject<Void, Never>()

    // MARK: - Open panels (replaces single activeFeature)
    @Published var openPanels: Set<ActiveFeature> = []

    // MARK: - Call Agent
    @Published var callStatus: String = ""
    @Published var callTranscript: [CallTranscriptEntry] = []
    @Published var callTurnCount: Int = 0
    @Published var callLLMLatency: String = "--"
    @Published var callTTSLatency: String = "--"
    @Published var callPartialText: String = ""
    @Published var callSessionId: String?
    @Published var callHasBlackHole: Bool = false
    @Published var selectedTTSVoice: String = "nivesh"
    @Published var selectedTTSEngine: String = "qwen3"
    @Published var availableTTSVoices: [TTSVoiceInfo] = []
    @Published var availableTTSEngines: [String] = ["qwen3", "kokoro"]

    // MARK: - Meeting Notes
    @Published var meetingStatus: String = ""
    // Live transcription state
    @Published var isLiveTranscriptionActive: Bool = false
    @Published var liveSessionId: String = ""
    @Published var liveTranscript: [LiveTranscriptEntry] = []
    @Published var livePartialStatus: String = ""
    @Published var liveSpeakers: [(id: String, label: String)] = []
    @Published var liveStats: (segments: Int, avgMs: Int, speakers: Int) = (0, 0, 0)

    @Published var meetingTranscript: [MeetingTranscriptEntry] = []
    @Published var meetingPartialText: String = ""
    @Published var meetingNotes: String = ""
    @Published var meetingSummary: String = ""
    @Published var meetingTitle: String = ""
    @Published var meetingId: String?
    @Published var meetingTimerSeconds: Int = 0
    @Published var meetingTimerFormatted: String = "00:00"

    // MARK: - Meeting Proxy
    @Published var proxyStatus: String = ""
    @Published var proxyContext: [String] = []
    @Published var proxyMuted: Bool = false
    @Published var proxyAutoPilot: Bool = false
    @Published var proxyResponseText: String = ""
    @Published var proxyResponseIsAuto: Bool = false
    @Published var proxyHasPending: Bool = false

    // MARK: - HUD
    @Published var isHUDVisible: Bool = true
    @Published var isExpanded: Bool = true
    @Published var hudContentHeight: CGFloat = 120

    // MARK: - Private
    private var idleTimer: Timer?
    private var meetingTimer: Timer?

    // MARK: - Computed

    var statusColor: Color {
        switch connectionStatus {
        case .connected:
            switch voiceState {
            case .idle: return .gray
            case .listening: return .blue
            case .activated: return .purple
            case .processing: return .blue
            case .speaking: return .green
            case .error: return .red
            }
        case .connecting: return .orange
        case .disconnected: return .gray
        case .error: return .red
        }
    }

    var displayStatus: String {
        if connectionStatus != .connected {
            return connectionStatus.rawValue
        }
        if isMicMuted { return "Muted" }
        return voiceState.rawValue
    }

    // MARK: - Meeting Timer

    func startMeetingTimer(fromSeconds: Int = 0) {
        meetingTimerSeconds = fromSeconds
        let m = meetingTimerSeconds / 60
        let s = meetingTimerSeconds % 60
        meetingTimerFormatted = String(format: "%02d:%02d", m, s)
        meetingTimer?.invalidate()
        meetingTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.meetingTimerSeconds += 1
                let m = self.meetingTimerSeconds / 60
                let s = self.meetingTimerSeconds % 60
                self.meetingTimerFormatted = String(format: "%02d:%02d", m, s)
            }
        }
    }

    func stopMeetingTimer() {
        meetingTimer?.invalidate()
        meetingTimer = nil
    }

    // MARK: - SSE Event Processing

    func handleSSEEvent(_ event: SSEEvent) {
        guard let json = event.json,
              let type = json["type"] as? String else { return }

        // Reset idle timer on any meaningful event
        if type != "heartbeat" {
            resetIdleTimer()
        }

        switch type {

        // ── Heartbeat ──
        case "heartbeat":
            break

        // ── Mic state ──
        case "mic_muted":
            isMicMuted = true
        case "mic_unmuted":
            isMicMuted = false

        // ── Voice state changes ──
        case "state":
            if let state = json["state"] as? String {
                updateVoiceState(state)
            }

        case "wake", "activated":
            voiceState = .activated
            statusText = "Activated"
            transcriptText = ""
            commandText = ""
            resultText = ""
            commandSteps = []
            speakingText = ""

        case "listening":
            voiceState = .listening
            statusText = "Listening..."

        case "idle", "reset":
            resetToIdle()

        // ── Transcription ──
        case "transcript":
            if let text = json["text"] as? String {
                transcriptText = text
                isInterim = (json["interim"] as? Bool) ?? false
                if !isInterim {
                    voiceState = .activated
                    statusText = "Heard"
                }
            }

        case "live_transcript", "partial_transcript":
            if let text = json["text"] as? String {
                transcriptText = text
                isInterim = true
                let isFinal = (json["final"] as? Bool) ?? false
                if isFinal {
                    isInterim = false
                    voiceState = .activated
                    statusText = "Heard"
                } else {
                    voiceState = .listening
                    statusText = "Hearing..."
                }
            }

        // ── Command processing ──
        case "processing":
            voiceState = .processing
            statusText = "Processing..."
            if let cmd = json["command"] as? String {
                commandText = cmd
            }

        case "command", "command_start":
            if let cmd = json["command"] as? String {
                commandText = cmd
            }
            voiceState = .processing
            statusText = "Running..."

        case "step":
            if let step = json["text"] as? String {
                commandSteps.append(step)
            }

        // ── Results ──
        case "result", "done":
            if let text = json["text"] as? String {
                resultText = text
            } else if let text = json["result"] as? String {
                resultText = text
            }
            voiceState = .idle
            statusText = "Done"
            startIdleResetTimer()

        case "speaking":
            voiceState = .speaking
            statusText = "Speaking..."
            if let text = json["text"] as? String {
                speakingText = text
            }

        case "speak_done":
            voiceState = .idle
            statusText = "Idle"
            startIdleResetTimer()

        // ── Errors ──
        case "error":
            voiceState = .error
            statusText = (json["message"] as? String) ?? "Error"
            lastError = json["message"] as? String
            startIdleResetTimer()

        // ── Macro recording ──
        case "macro_recording":
            isMacroRecording = true
            macroStepCount = 0
        case "recording_step":
            macroStepCount += 1
        case "macro_saved":
            isMacroRecording = false
            macroStepCount = 0
        case "macro_replay", "replay_progress", "replay_complete", "show_macro_library":
            break

        // ── Meeting ──
        case "meeting_start":
            isMeetingActive = true
            if let mid = json["meetingId"] as? String {
                meetingId = mid
            }
            meetingTranscript = []
            meetingPartialText = ""
            meetingNotes = ""
            meetingSummary = ""
            meetingStatus = "Recording"
            startMeetingTimer()

        case "meeting_chunk":
            if let idx = json["chunkIndex"] as? Int {
                meetingPartialText = "Transcribing chunk \(idx + 1)..."
            }
            meetingStatus = "Recording"

        case "meeting_transcript":
            if let text = json["text"] as? String {
                let chunkIdx = json["chunkIndex"] as? Int ?? meetingTranscript.count
                let entry = MeetingTranscriptEntry(chunkIndex: chunkIdx, text: text)
                meetingTranscript.append(entry)
                meetingPartialText = ""
            }
            meetingStatus = "Recording"

        case "meeting_notes":
            if let notes = json["notes"] as? String {
                meetingNotes = notes
            }

        case "meeting_processing":
            meetingStatus = "Processing..."

        case "meeting_summary":
            if let summary = json["summary"] as? String {
                meetingSummary = summary
            }
            if let title = json["title"] as? String {
                meetingTitle = title
            }
            meetingStatus = "Complete"
            stopMeetingTimer()

        case "meeting_stop":
            isMeetingActive = false
            meetingStatus = "Stopped"
            stopMeetingTimer()

        case "meeting_error":
            meetingStatus = "Error: \((json["message"] as? String) ?? "unknown")"

        // ── Live Transcription ──
        case "live_start":
            isLiveTranscriptionActive = true
            liveSessionId = json["sessionId"] as? String ?? ""
            liveTranscript = []
            livePartialStatus = "Listening..."
            liveSpeakers = []

        case "live_stop":
            isLiveTranscriptionActive = false
            livePartialStatus = ""

        case "live_transcript":
            if let text = json["text"] as? String {
                let segIdx = json["segmentIndex"] as? Int ?? liveTranscript.count
                let speaker = json["speaker"] as? String ?? "unknown"
                let speakerLabel = json["speakerLabel"] as? String ?? "Speaker"
                let speakerChanged = json["speakerChanged"] as? Bool ?? false
                let timestamp = json["timestamp"] as? Int ?? 0
                let tMs = json["transcriptionMs"] as? Int ?? 0

                let entry = LiveTranscriptEntry(
                    segmentIndex: segIdx,
                    text: text,
                    speaker: speaker,
                    speakerLabel: speakerLabel,
                    speakerChanged: speakerChanged,
                    timestamp: timestamp,
                    transcriptionMs: tMs
                )
                liveTranscript.append(entry)
                livePartialStatus = ""
            }

        case "live_partial":
            let status = json["status"] as? String ?? "recording"
            if status == "recording" {
                livePartialStatus = "Listening..."
            } else if status == "error" {
                livePartialStatus = ""
            }

        case "live_speaker_change":
            let to = json["to"] as? String ?? ""
            if !to.isEmpty {
                livePartialStatus = "\(to) speaking..."
            }

        case "live_name_learned":
            let speakerId = json["speakerId"] as? String ?? ""
            let name = json["name"] as? String ?? ""
            if !speakerId.isEmpty && !name.isEmpty {
                // Update existing entries with new name
                for i in 0..<liveTranscript.count {
                    // Can't mutate let properties, but new entries will use updated name
                }
            }

        // ── Proxy ──
        case "proxy_start":
            isProxyActive = true
            proxyContext = []
            proxyResponseText = ""
            proxyHasPending = false
            proxyStatus = "Active"

        case "proxy_transcript":
            if let text = json["text"] as? String {
                proxyContext.append(text)
                // Keep last 50 lines
                if proxyContext.count > 50 {
                    proxyContext = Array(proxyContext.suffix(50))
                }
            }
            proxyStatus = "Active"

        case "proxy_generating":
            proxyStatus = "Generating..."

        case "proxy_response":
            if let text = json["text"] as? String {
                proxyResponseText = text
            }
            proxyResponseIsAuto = (json["auto"] as? Bool) ?? false
            proxyHasPending = !proxyResponseIsAuto
            proxyStatus = proxyResponseIsAuto ? "Auto-sent" : "Response Ready"

        case "proxy_sent":
            proxyHasPending = false
            proxyResponseText = ""
            proxyStatus = "Active"

        case "proxy_cancelled":
            proxyHasPending = false
            proxyResponseText = ""
            proxyStatus = "Active"

        case "proxy_muted":
            proxyMuted = (json["muted"] as? Bool) ?? proxyMuted
            proxyStatus = proxyMuted ? "Muted" : "Active"

        case "proxy_autopilot":
            proxyAutoPilot = (json["enabled"] as? Bool) ?? proxyAutoPilot
            proxyStatus = proxyAutoPilot ? "Auto-pilot" : "Active"

        case "proxy_stop":
            isProxyActive = false
            proxyHasPending = false
            proxyStatus = "Stopped"

        default:
            print("[CapyOverlay v2] Unhandled SSE event: \(type)")
        }
    }

    // MARK: - Private helpers

    private func updateVoiceState(_ state: String) {
        switch state {
        case "idle": voiceState = .idle; statusText = "Idle"
        case "listening": voiceState = .listening; statusText = "Listening..."
        case "activated": voiceState = .activated; statusText = "Activated"
        case "processing": voiceState = .processing; statusText = "Processing..."
        case "speaking": voiceState = .speaking; statusText = "Speaking..."
        case "error": voiceState = .error; statusText = "Error"
        default: break
        }
    }

    private func resetToIdle() {
        voiceState = .idle
        statusText = "Idle"
        transcriptText = ""
        isInterim = false
        speakingText = ""
    }

    private func resetIdleTimer() {
        idleTimer?.invalidate()
        idleTimer = nil
    }

    private func startIdleResetTimer() {
        resetIdleTimer()
        idleTimer = Timer.scheduledTimer(withTimeInterval: 8.0, repeats: false) { [weak self] _ in
            DispatchQueue.main.async {
                self?.resetToIdle()
                self?.commandText = ""
                self?.commandSteps = []
                self?.resultText = ""
            }
        }
    }

    // MARK: - Call Agent SSE

    func handleCallSSEEvent(_ event: SSEEvent) {
        guard let json = event.json,
              let type = json["type"] as? String else { return }

        switch type {
        case "utterance":
            callPartialText = ""
            let text = json["text"] as? String ?? ""
            callTranscript.append(CallTranscriptEntry(role: "user", text: text))
            if let turn = json["turn"] as? Int {
                callTurnCount = turn
            }
            callStatus = "Listening..."

        case "response":
            let text = json["text"] as? String ?? ""
            callTranscript.append(CallTranscriptEntry(role: "agent", text: text))
            if let llmMs = json["llmMs"] as? Double {
                callLLMLatency = String(format: "%.1fs", llmMs / 1000)
            }

        case "tts_start":
            callStatus = "Speaking..."

        case "tts_done":
            callStatus = "Listening..."
            if let ttfb = json["ttfb"] as? Double {
                callTTSLatency = String(format: "%.1fs TTFB", ttfb / 1000)
            }

        case "transcript":
            let partial = (json["partial"] as? String) ?? (json["chunk"] as? String) ?? ""
            callPartialText = partial
            callStatus = "Hearing..."

        case "vad":
            if let speech = json["speech"] as? Bool, speech, isCallActive {
                callStatus = "Hearing speech..."
            }

        case "barge_in":
            callStatus = "Barge-in!"

        case "session_stop":
            isCallActive = false
            callSessionId = nil
            callStatus = "Session ended"

        case "error":
            callStatus = "Error: \(json["message"] as? String ?? "unknown")"

        default:
            break
        }
    }
}

struct CallTranscriptEntry: Identifiable {
    let id = UUID()
    let role: String
    let text: String
}
