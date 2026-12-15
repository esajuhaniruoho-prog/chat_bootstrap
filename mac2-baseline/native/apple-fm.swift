// apple-fm — native macOS FoundationModels streaming CLI helper (lib/apple-fm.mjs).
// Supports:
//   --probe                  -> prints JSON {"onDevice":...,"pcc":...,"pccEntitled":...}
//   --mode on-device | pcc   -> streams incremental response deltas to stdout (prompt on stdin)
//   --system <instructions>  -> optional system instructions
//   --temperature <double>   -> optional sampling temperature
//   --max-tokens <int>       -> optional maximum response tokens
import Foundation
import Security
#if canImport(FoundationModels)
import FoundationModels
#endif

func hasEntitlement(_ name: String) -> Bool {
  guard let task = SecTaskCreateFromSelf(nil) else { return false }
  guard let val = SecTaskCopyValueForEntitlement(task, name as CFString, nil) else { return false }
  if CFGetTypeID(val) == CFBooleanGetTypeID() {
    return CFBooleanGetValue((val as! CFBoolean))
  }
  return true
}

func writeErr(_ s: String) {
  FileHandle.standardError.write(Data((s + "\n").utf8))
}

@main
struct AppleFMHelper {
  static func main() async {
    let argv = Array(CommandLine.arguments.dropFirst())
    var probe = false
    var mode = "on-device"
    var systemPrompt: String? = nil
    var temperature: Double? = nil
    var maxTokens: Int? = nil

    var i = 0
    while i < argv.count {
      switch argv[i] {
      case "--probe":
        probe = true
      case "--mode":
        if i + 1 < argv.count { i += 1; mode = argv[i] }
      case "--system":
        if i + 1 < argv.count { i += 1; systemPrompt = argv[i] }
      case "--temperature":
        if i + 1 < argv.count { i += 1; temperature = Double(argv[i]) }
      case "--max-tokens":
        if i + 1 < argv.count { i += 1; maxTokens = Int(argv[i]) }
      default:
        break
      }
      i += 1
    }

    #if canImport(FoundationModels)
    if #available(macOS 26.0, *) {
      let entitled = hasEntitlement("com.apple.developer.private-cloud-compute")
      if probe {
        let onDev = String(describing: SystemLanguageModel.default.availability)
        var pccAvail = "unsupported"
        if #available(macOS 27.0, *) {
          pccAvail = String(describing: PrivateCloudComputeLanguageModel().availability)
        }
        let payload: [String: Any] = [
          "onDevice": onDev,
          "pcc": pccAvail,
          "pccEntitled": entitled,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: payload),
           let str = String(data: data, encoding: .utf8) {
          print(str)
        }
        return
      }

      let stdinData = FileHandle.standardInput.readDataToEndOfFile()
      let prompt = String(data: stdinData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if prompt.isEmpty {
        writeErr("apple-fm: empty prompt on stdin")
        Foundation.exit(1)
      }

      let opts = GenerationOptions(temperature: temperature, maximumResponseTokens: maxTokens)

      do {
        if mode == "pcc" {
          guard #available(macOS 27.0, *) else {
            writeErr("apple-fm-pcc requires macOS 27.0+")
            Foundation.exit(2)
          }
          guard entitled else {
            writeErr("apple-fm-pcc: unsigned binary lacks com.apple.developer.private-cloud-compute entitlement — create a macOS Shortcut named 'apple-fm-pcc' ('Use Model -> Cloud'), set PCC_SHORTCUT, or configure pcc-brain / CONVEY_MINI_SSH.")
            Foundation.exit(2)
          }
          let model = PrivateCloudComputeLanguageModel()
          guard model.isAvailable else {
            writeErr("apple-fm-pcc unavailable: \(model.availability)")
            Foundation.exit(2)
          }
          writeErr("route=apple-fm/pcc")
          let session = LanguageModelSession(model: model, instructions: systemPrompt)
          var emitted = ""
          for try await snap in session.streamResponse(to: prompt, options: opts) {
            let cur = snap.content
            if cur.hasPrefix(emitted) {
              let delta = String(cur.dropFirst(emitted.count))
              if !delta.isEmpty {
                FileHandle.standardOutput.write(Data(delta.utf8))
                fflush(stdout)
              }
            } else {
              FileHandle.standardOutput.write(Data(cur.utf8))
              fflush(stdout)
            }
            emitted = cur
          }
          return
        } else {
          guard SystemLanguageModel.default.availability == .available else {
            writeErr("apple-fm unavailable: \(SystemLanguageModel.default.availability)")
            Foundation.exit(2)
          }
          writeErr("route=apple-fm/on-device")
          let session = LanguageModelSession(model: SystemLanguageModel.default, instructions: systemPrompt)
          var emitted = ""
          for try await snap in session.streamResponse(to: prompt, options: opts) {
            let cur = snap.content
            if cur.hasPrefix(emitted) {
              let delta = String(cur.dropFirst(emitted.count))
              if !delta.isEmpty {
                FileHandle.standardOutput.write(Data(delta.utf8))
                fflush(stdout)
              }
            } else {
              FileHandle.standardOutput.write(Data(cur.utf8))
              fflush(stdout)
            }
            emitted = cur
          }
          return
        }
      } catch {
        writeErr("apple-fm error: \(error.localizedDescription)")
        Foundation.exit(1)
      }
    }
    #endif

    if probe {
      print("{\"onDevice\":\"unsupported\",\"pcc\":\"unsupported\",\"pccEntitled\":false}")
      return
    }
    writeErr("FoundationModels requires macOS 26.0+ on Apple Silicon")
    Foundation.exit(2)
  }
}
