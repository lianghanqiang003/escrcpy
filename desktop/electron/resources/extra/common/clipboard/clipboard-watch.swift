import AppKit
import Darwin
import Foundation

// Read and emit change counters only. Clipboard payloads stay in Electron.
let pasteboard = NSPasteboard.general
let parent = getppid()
var previous = pasteboard.changeCount
print(previous)
fflush(stdout)
let timer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
    if getppid() != parent { exit(0) }
    let current = pasteboard.changeCount
    if current != previous {
        previous = current
        print(current)
        fflush(stdout)
    }
}
RunLoop.main.run()
