import Foundation
import Observation

@MainActor
@Observable
final class BonjourDiscovery: NSObject {
    var discoveredMacs: [DiscoveredMac] = []
    var isSearching = false

    private let browser = NetServiceBrowser()
    private var resolvingServices: [NetService] = []

    override init() {
        super.init()
        browser.delegate = self
    }

    func start() {
        guard !isSearching else { return }
        discoveredMacs = []
        resolvingServices = []
        isSearching = true
        browser.searchForServices(ofType: "_rein._tcp.", inDomain: "local.")
    }

    func stop() {
        browser.stop()
        resolvingServices.forEach { $0.stop() }
        resolvingServices = []
        isSearching = false
    }

    nonisolated private static func extractIPv4(from addresses: [Data]?) -> String? {
        guard let addresses else { return nil }
        for data in addresses {
            var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            let result = data.withUnsafeBytes { rawBuffer -> Int32 in
                guard let base = rawBuffer.baseAddress else { return -1 }
                let sockaddrPtr = base.assumingMemoryBound(to: sockaddr.self)
                guard sockaddrPtr.pointee.sa_family == UInt8(AF_INET) else { return -1 }
                return getnameinfo(
                    sockaddrPtr,
                    socklen_t(data.count),
                    &hostname,
                    socklen_t(hostname.count),
                    nil,
                    0,
                    NI_NUMERICHOST
                )
            }
            if result == 0 {
                let ip = String(cString: hostname)
                if !ip.hasPrefix("127.") && !ip.hasPrefix("169.254.") {
                    return ip
                }
            }
        }
        return nil
    }
}

extension BonjourDiscovery: NetServiceBrowserDelegate, NetServiceDelegate {
    nonisolated func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        Task { @MainActor in
            service.delegate = self
            resolvingServices.append(service)
            service.resolve(withTimeout: 5.0)
        }
    }

    nonisolated func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
        Task { @MainActor in
            discoveredMacs.removeAll { $0.name == service.name }
        }
    }

    nonisolated func netServiceDidResolveAddress(_ sender: NetService) {
        let ipv4 = Self.extractIPv4(from: sender.addresses)
        let hostName = sender.hostName?.trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let port = sender.port
        let name = sender.name
        var hostId: String?
        if let txtData = sender.txtRecordData() {
            let dict = NetService.dictionary(fromTXTRecord: txtData)
            if let idData = dict["hostId"] {
                hostId = String(data: idData, encoding: .utf8)
            }
        }

        Task { @MainActor in
            guard let host = ipv4 ?? hostName, port > 0 else { return }
            let mac = DiscoveredMac(
                id: hostId ?? "\(host):\(port)",
                name: name,
                host: host,
                port: port,
                hostId: hostId
            )
            if let idx = discoveredMacs.firstIndex(where: { $0.id == mac.id }) {
                discoveredMacs[idx] = mac
            } else {
                discoveredMacs.append(mac)
            }
        }
    }
}
