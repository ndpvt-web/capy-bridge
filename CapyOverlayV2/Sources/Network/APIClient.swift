import Foundation

// MARK: - Call Agent Models

struct CallStartResponse {
    let sessionId: String
    let blackhole: Bool
}

struct CallStopResponse {
    let duration: Int?
    let turns: Int
}

struct CallStatusResponse {
    let status: String
    let sessionId: String?
    let blackhole: Bool
    let turnCount: Int
}

// MARK: - Meeting Models

struct MeetingStartResponse {
    let meetingId: String
    let title: String
}

struct MeetingStopResponse {
    let meetingId: String?
    let duration: Int?
    let summary: String?
    let title: String?
}

struct MeetingStatusResponse {
    let recording: Bool
    let duration: Int
    let transcript: [String]
    let notes: String?
}

// MARK: - Proxy Models

struct ProxyStartResponse {
    let blackhole: Bool
}

struct ProxyStopResponse {
    let duration: Int?
    let responseCount: Int
}

struct ProxyStatusResponse {
    let active: Bool
    let muted: Bool
    let autoPilot: Bool
}

struct ProxyRespondResponse {
    let text: String
}

// MARK: - API Client

class APIClient {
    let baseURL: String
    let token: String

    init(baseURL: String, token: String) {
        self.baseURL = baseURL
        self.token = token
    }

    private func request(_ path: String, method: String = "GET", body: [String: Any]? = nil) async throws -> [String: Any] {
        guard let url = URL(string: "\(baseURL)\(path)") else {
            throw URLError(.badURL)
        }

        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")

        if let body = body {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }

        let (data, response) = try await URLSession.shared.data(for: request)

        guard let httpResponse = response as? HTTPURLResponse,
              httpResponse.statusCode == 200 else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let errorBody = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            let message = errorBody?["error"] as? String ?? "HTTP \(code)"
            throw NSError(domain: "APIClient", code: code, userInfo: [NSLocalizedDescriptionKey: message])
        }

        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return [:]
        }
        return json
    }

    // MARK: - Call Agent

    func callAgentStart(systemPrompt: String?, ttsEngine: String? = nil, voice: String? = nil) async throws -> CallStartResponse {
        var body: [String: Any] = [:]
        if let prompt = systemPrompt, !prompt.isEmpty {
            body["systemPrompt"] = prompt
        }
        if let e = ttsEngine { body["ttsEngine"] = e }
        if let v = voice { body["voice"] = v }
        let json = try await request("/call-agent/start", method: "POST", body: body.isEmpty ? nil : body)
        return CallStartResponse(
            sessionId: json["sessionId"] as? String ?? "",
            blackhole: json["blackhole"] as? Bool ?? false
        )
    }

    func callAgentStop() async throws -> CallStopResponse {
        let json = try await request("/call-agent/stop", method: "POST")
        return CallStopResponse(
            duration: json["duration"] as? Int,
            turns: json["turns"] as? Int ?? 0
        )
    }

    func callAgentConfig(systemPrompt: String? = nil, voice: String? = nil, ttsEngine: String? = nil) async throws {
        var body: [String: Any] = [:]
        if let sp = systemPrompt { body["systemPrompt"] = sp }
        if let v = voice { body["voice"] = v }
        if let e = ttsEngine { body["ttsEngine"] = e }
        _ = try await request("/call-agent/config", method: "POST", body: body.isEmpty ? nil : body)
    }

    func callAgentVoices() async throws -> ([TTSVoiceInfo], String, String, [String]) {
        let json = try await request("/call-agent/voices")
        var voices: [TTSVoiceInfo] = []
        if let voiceArr = json["voices"] as? [[String: Any]] {
            for v in voiceArr {
                let name = v["name"] as? String ?? "unknown"
                let type = v["type"] as? String ?? "preset"
                let desc = v["description"] as? String ?? ""
                let engine = v["engine"] as? String ?? "qwen3"
                let language = v["language"] as? String ?? "English"
                let gender = v["gender"] as? String ?? "Unknown"
                voices.append(TTSVoiceInfo(name: name, type: type, description: desc, engine: engine, language: language, gender: gender))
            }
        }
        let current = json["current"] as? String ?? "nivesh"
        let currentEngine = json["currentEngine"] as? String ?? "qwen3"
        let engines = json["engines"] as? [String] ?? ["qwen3", "kokoro"]
        return (voices, current, currentEngine, engines)
    }

    func callAgentStatus() async throws -> CallStatusResponse {
        let json = try await request("/call-agent/status")
        return CallStatusResponse(
            status: json["status"] as? String ?? "inactive",
            sessionId: json["sessionId"] as? String,
            blackhole: json["blackhole"] as? Bool ?? false,
            turnCount: json["turnCount"] as? Int ?? 0
        )
    }

    // MARK: - Meeting

    func meetingStart(title: String?) async throws -> MeetingStartResponse {
        var body: [String: Any] = ["language": "en", "languages": ["en"]]
        if let t = title, !t.isEmpty {
            body["title"] = t
        }
        let json = try await request("/meeting/start", method: "POST", body: body)
        return MeetingStartResponse(
            meetingId: json["meetingId"] as? String ?? "",
            title: json["title"] as? String ?? ""
        )
    }

    func meetingStop() async throws -> MeetingStopResponse {
        let json = try await request("/meeting/stop", method: "POST")
        return MeetingStopResponse(
            meetingId: json["meetingId"] as? String,
            duration: json["duration"] as? Int,
            summary: json["summary"] as? String,
            title: json["title"] as? String
        )
    }

    func meetingTitle(title: String) async throws {
        _ = try await request("/meeting/title", method: "POST", body: ["title": title])
    }

    func meetingStatus() async throws -> MeetingStatusResponse {
        let json = try await request("/meeting/status")
        let transcriptArr = json["transcript"] as? [String] ?? []
        return MeetingStatusResponse(
            recording: json["recording"] as? Bool ?? false,
            duration: json["duration"] as? Int ?? 0,
            transcript: transcriptArr,
            notes: json["notes"] as? String
        )
    }

    // MARK: - Proxy

    func proxyStart(autoPilot: Bool, instructions: String?) async throws -> ProxyStartResponse {
        var body: [String: Any] = [
            "autoPilot": autoPilot,
            "language": "en",
            "languages": ["en"]
        ]
        if let inst = instructions, !inst.isEmpty {
            body["instructions"] = inst
        }
        let json = try await request("/mproxy/start", method: "POST", body: body)
        return ProxyStartResponse(
            blackhole: json["blackhole"] as? Bool ?? false
        )
    }

    func proxyStop() async throws -> ProxyStopResponse {
        let json = try await request("/mproxy/stop", method: "POST")
        return ProxyStopResponse(
            duration: json["duration"] as? Int,
            responseCount: json["responseCount"] as? Int ?? 0
        )
    }

    func proxyInstruct(instructions: String) async throws {
        _ = try await request("/mproxy/instruct", method: "POST", body: ["instructions": instructions])
    }

    func proxyAutopilot(enable: Bool) async throws {
        _ = try await request("/mproxy/autopilot", method: "POST", body: ["enable": enable])
    }

    func proxyMute() async throws -> Bool {
        let json = try await request("/mproxy/mute", method: "POST")
        return json["muted"] as? Bool ?? false
    }

    func proxyRespond() async throws -> ProxyRespondResponse {
        let json = try await request("/mproxy/respond", method: "POST")
        return ProxyRespondResponse(text: json["text"] as? String ?? "")
    }

    func proxySend() async throws {
        _ = try await request("/mproxy/send", method: "POST")
    }

    func proxyCancel() async throws {
        _ = try await request("/mproxy/cancel", method: "POST")
    }

    func proxyStatus() async throws -> ProxyStatusResponse {
        let json = try await request("/mproxy/status")
        return ProxyStatusResponse(
            active: json["active"] as? Bool ?? false,
            muted: json["muted"] as? Bool ?? false,
            autoPilot: json["autoPilot"] as? Bool ?? false
        )
    }

    // MARK: - Macro Recording

    func macroRecordStart(name: String?) async throws -> MacroRecordStartResponse {
        var body: [String: Any] = [:]
        if let n = name, !n.isEmpty { body["name"] = n }
        let json = try await request("/macro/record/start", method: "POST", body: body.isEmpty ? nil : body)
        return MacroRecordStartResponse(from: json)
    }

    func macroRecordStop(name: String?) async throws -> MacroRecordStopResponse {
        var body: [String: Any] = [:]
        if let n = name, !n.isEmpty { body["name"] = n }
        let json = try await request("/macro/record/stop", method: "POST", body: body.isEmpty ? nil : body)
        return MacroRecordStopResponse(from: json)
    }

    // MARK: - Macro Library

    func macroList() async throws -> MacroListResponse {
        let json = try await request("/macro/list")
        return MacroListResponse(from: json)
    }

    func macroSearch(query: String) async throws -> MacroSearchResponse {
        let encoded = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? query
        let json = try await request("/macro/search?q=\(encoded)")
        return MacroSearchResponse(from: json)
    }

    func macroRun(id: String) async throws {
        _ = try await request("/macro/\(id)/run", method: "POST")
    }

    func macroDelete(id: String) async throws {
        _ = try await request("/macro/\(id)", method: "DELETE")
    }

    // MARK: - Mic Control

    func micToggle() async throws -> Bool {
        let json = try await request("/voice/mic/toggle", method: "POST")
        return json["muted"] as? Bool ?? false
    }

    // MARK: - Voice Agent (capy-voice.js process control via terminal/exec)

    func terminalExec(command: String) async throws -> String {
        let json = try await request("/terminal/exec", method: "POST", body: ["command": command])
        return json["stdout"] as? String ?? ""
    }

    func voiceAgentIsRunning() async throws -> Bool {
        // Count node capy-voice processes, excluding grep/bash wrapper matches
        let json = try await request("/terminal/exec", method: "POST", body: ["command": "N=$(ps aux | grep 'node capy-voice' | grep -v grep | grep -v bash | wc -l | tr -d ' '); [ $N -gt 0 ] && echo VOICE_RUNNING || echo VOICE_STOPPED"])
        let stdout = json["stdout"] as? String ?? ""
        return stdout.contains("VOICE_RUNNING")
    }

    func voiceAgentStart() async throws {
        _ = try await request("/terminal/exec", method: "POST", body: ["command": "cd ~/capy-bridge && nohup bash run-voice.sh > /tmp/capy-voice.log 2>&1 & disown; echo started"])
    }

    func voiceAgentStop() async throws {
        // Kill the wrapper script first (run-voice.sh), then the node process
        _ = try await request("/terminal/exec", method: "POST", body: ["command": "pkill -f run-voice.sh; pkill -f capy-voice.js; echo stopped"])
    }

    // MARK: - Live Transcription

    func liveStart() async throws {
        _ = try await request("/live/start", method: "POST")
    }

    func liveStop() async throws {
        _ = try await request("/live/stop", method: "POST")
    }

    func liveStatus() async throws -> Bool {
        let json = try await request("/live/status")
        return json["active"] as? Bool ?? false
    }
}
