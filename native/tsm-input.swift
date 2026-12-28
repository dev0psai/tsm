// tsm-input: read / switch the macOS keyboard input source, for tsm's prefix mode
// (herdr experimental.switch_ascii_input_source_in_prefix).
//   tsm-input get           print the current input source id (com.apple.keylayout.Russian, …)
//   tsm-input ascii         switch to an ASCII-capable layout (ABC / US), print the previous id
//   tsm-input set <id>      switch to that input source
import Carbon

func currentID() -> String {
  guard let src = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
        let raw = TISGetInputSourceProperty(src, kTISPropertyInputSourceID) else { return "" }
  return Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
}
func select(_ id: String) -> Bool {
  let filter = [kTISPropertyInputSourceID as String: id] as CFDictionary
  guard let list = TISCreateInputSourceList(filter, false)?.takeRetainedValue() as? [TISInputSource], let s = list.first else { return false }
  return TISSelectInputSource(s) == noErr
}
let args = CommandLine.arguments
switch args.count > 1 ? args[1] : "get" {
case "get":
  print(currentID())
case "ascii":
  let prev = currentID()
  print(prev)
  // Already ASCII-capable (ABC, US, …): nothing to do.
  if let src = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
     let p = TISGetInputSourceProperty(src, kTISPropertyInputSourceIsASCIICapable),
     CFBooleanGetValue(Unmanaged<CFBoolean>.fromOpaque(p).takeUnretainedValue()) { exit(0) }
  if let s = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue() { TISSelectInputSource(s) }
case "set":
  if args.count > 2 { exit(select(args[2]) ? 0 : 1) }
  exit(2)
default:
  FileHandle.standardError.write("usage: tsm-input get | ascii | set <id>\n".data(using: .utf8)!)
  exit(2)
}
