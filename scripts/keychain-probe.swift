// keychain-probe.swift — reads or saves a Keychain entry directly, without the
// `security` program. test-go-services.yml compiles it twice, with two ad-hoc
// signatures, to see whether one build can read what another saved.
//
//   keychain-probe read|write <service>
import Foundation
import Security

// A name that differs between the builds, so that their signatures do too.
#if SECOND
  let build = "second build"
#else
  let build = "first build"
#endif

// macOS would otherwise open a window and wait.
SecKeychainSetUserInteractionAllowed(false)

let service = CommandLine.arguments[2]
var query: [CFString: Any] = [
  kSecClass: kSecClassGenericPassword,
  kSecAttrService: service,
  kSecAttrAccount: "copilot",
]
let status: OSStatus
if CommandLine.arguments[1] == "write" {
  query[kSecValueData] = Data("made-up".utf8)
  status = SecItemAdd(query as CFDictionary, nil)
} else {
  query[kSecReturnData] = true
  var found: CFTypeRef?
  status = SecItemCopyMatching(query as CFDictionary, &found)
}
let message = SecCopyErrorMessageString(status, nil) as String? ?? ""
print("\(build) \(CommandLine.arguments[1]) \(service): \(status) \(message)")
