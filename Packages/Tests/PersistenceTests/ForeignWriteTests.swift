import Foundation
import Notes
import Testing

@testable import Persistence

/// A second container on the same file stands in for the CloudKit mirror, which writes to the
/// store behind the app's context.
@Suite struct ForeignWriteTests {
  @Test func aStoreThatAlreadyReadItsRowsSeesWhatAnotherContainerWrote() async throws {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("foreign-\(UUID().uuidString).store")
    let store = try Support.store(at: url)
    let result = await Support.result(lines: ["the garden needs a fence"])
    let base = Date(timeIntervalSince1970: 1_792_900_000)
    let kept = try await store.save(
      result: result, notes: Support.notes, title: "Garden", startedAt: base)
    let removed = try await store.save(
      result: result, notes: nil, title: "Kitchen", startedAt: base + 60)
    #expect(try await store.sessions().map(\.title) == ["Kitchen", "Pricing and the free tier"])
    let threads = try await store.openThreads()
    #expect(threads.map(\.text) == Support.notes.openThreads.map(\.text))

    let other = try Support.store(at: url)
    var renamed = Support.notes
    renamed.title = "Pricing, again"
    try await other.attachNotes(renamed, to: kept)
    try await other.resolve(thread: threads[0].id)
    try await other.delete(session: removed)
    try await other.save(result: result, notes: nil, title: "Attic", startedAt: base + 120)

    let sessions = try await store.sessions()
    #expect(sessions.map(\.title) == ["Attic", "Pricing, again"])
    #expect(sessions.last?.openThreadCount == 1)
    #expect(try await store.openThreads().map(\.text) == [Support.notes.openThreads[1].text])
    #expect(try await store.openThreads().first?.sessionTitle == "Pricing, again")
  }
}
