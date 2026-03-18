import Foundation

struct SSEEvent {
    let type: String
    let data: String

    var json: [String: Any]? {
        guard let jsonData = data.data(using: .utf8) else { return nil }
        return try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any]
    }
}

class SSEClient {
    let url: URL
    let token: String
    private var currentTask: Task<Void, Never>?
    private var retryCount: Int = 0

    var onEvent: ((SSEEvent) -> Void)?
    var onConnectionChange: ((Bool) -> Void)?

    init(url: URL, token: String) {
        self.url = url
        self.token = token
    }

    func start() {
        stop()
        retryCount = 0
        currentTask = Task { [weak self] in
            guard let self = self else { return }
            while !Task.isCancelled {
                let connected = await self.connectAndListen()
                if Task.isCancelled { break }
                // Exponential backoff: 1s, 2s, 4s, 8s, max 15s
                if connected {
                    self.retryCount = 0
                } else {
                    self.retryCount += 1
                }
                let delay = min(UInt64(pow(2.0, Double(min(self.retryCount, 4)))) * 1_000_000_000, 15_000_000_000)
                try? await Task.sleep(nanoseconds: delay)
            }
        }
    }

    func stop() {
        currentTask?.cancel()
        currentTask = nil
    }

    /// Returns true if the connection was ever successful
    private func connectAndListen() async -> Bool {
        // SSE endpoints use query parameter auth (EventSource can't send headers)
        var authURL = url
        if !token.isEmpty {
            var components = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            var items = components.queryItems ?? []
            items.append(URLQueryItem(name: "token", value: token))
            components.queryItems = items
            authURL = components.url ?? url
        }

        var request = URLRequest(url: authURL)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        request.timeoutInterval = 300 // 5 min timeout for long-lived SSE

        do {
            let (bytes, response) = try await URLSession.shared.bytes(for: request)

            guard let httpResponse = response as? HTTPURLResponse,
                  httpResponse.statusCode == 200 else {
                DispatchQueue.main.async { self.onConnectionChange?(false) }
                return false
            }

            DispatchQueue.main.async { self.onConnectionChange?(true) }

            var eventType = "message"
            var dataLines: [String] = []

            for try await line in bytes.lines {
                if Task.isCancelled { break }

                if line.isEmpty {
                    // End of event block
                    if !dataLines.isEmpty {
                        let data = dataLines.joined(separator: "\n")
                        let event = SSEEvent(type: eventType, data: data)
                        DispatchQueue.main.async { self.onEvent?(event) }
                    }
                    eventType = "message"
                    dataLines = []
                } else if line.hasPrefix("event:") {
                    eventType = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
                } else if line.hasPrefix("data:") {
                    dataLines.append(String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces))
                } else if line.hasPrefix(":") {
                    // SSE comment (keepalive), ignore
                }
            }
            return true
        } catch {
            if !Task.isCancelled {
                DispatchQueue.main.async { self.onConnectionChange?(false) }
            }
            return false
        }
    }
}
