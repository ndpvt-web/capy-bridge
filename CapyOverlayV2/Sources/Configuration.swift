import Foundation

struct Configuration {
    let host: String
    let token: String

    var baseURL: String {
        if host.hasPrefix("http") {
            return host
        }
        return "http://\(host)"
    }

    static func parse() -> Configuration {
        let args = CommandLine.arguments
        var host = "localhost:7888"
        var token = ""

        var i = 1
        while i < args.count {
            switch args[i] {
            case "--host":
                if i + 1 < args.count {
                    host = args[i + 1]
                    i += 2
                } else { i += 1 }
            case "--token":
                if i + 1 < args.count {
                    token = args[i + 1]
                    i += 2
                } else { i += 1 }
            default:
                i += 1
            }
        }

        // Fallback to environment variables
        if token.isEmpty, let env = ProcessInfo.processInfo.environment["CAPY_TOKEN"] {
            token = env
        }
        if token.isEmpty, let env = ProcessInfo.processInfo.environment["CAPY_BRIDGE_TOKEN"] {
            token = env
        }

        return Configuration(host: host, token: token)
    }
}
