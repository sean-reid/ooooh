import Foundation
import Governor
import Notes
import Persistence
import Session
import SwiftData
import Testing
import Transcription

@testable import ooooh

@MainActor
@Suite struct HistoryModelTests {
  @Test func aRefusedDeleteKeepsTheRowAndSaysSo() async throws {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("history-\(UUID().uuidString).store")
    let writable = try Self.store(at: url, allowsSave: true)
    let result = await Self.result(lines: ["the garden needs a fence"])
    try await writable.save(result: result, notes: nil, title: "Garden")
    try await writable.save(result: result, notes: nil, title: "Fence", startedAt: .now + 60)

    let model = HistoryModel(store: try Self.store(at: url, allowsSave: false))
    await model.load()
    #expect(model.rows.map(\.title) == ["Fence", "Garden"])
    #expect(model.failure == nil)

    await model.delete(at: [0])
    #expect(model.rows.map(\.title) == ["Fence", "Garden"])
    #expect(model.failure == HistoryModel.deleteFailedLine)
    #expect(try await writable.sessionCount() == 2)
  }

  @Test func aDeleteThatSucceedsRemovesTheRow() async throws {
    let store = try SessionStore(configuration: .inMemory)
    let result = await Self.result(lines: ["the garden needs a fence"])
    try await store.save(result: result, notes: nil, title: "Garden")
    try await store.save(result: result, notes: nil, title: "Fence", startedAt: .now + 60)
    let model = HistoryModel(store: store)
    await model.load()

    await model.delete(at: [0])
    #expect(model.rows.map(\.title) == ["Garden"])
    #expect(model.failure == nil)
    #expect(try await store.sessionCount() == 1)
  }

  @Test func loadTakesOnePageAndLoadMoreAppendsTheRestOnce() async throws {
    let store = try SessionStore(configuration: .inMemory)
    let total = HistoryModel.page + 10
    try await Self.seed(store, count: total)
    let model = HistoryModel(store: store)
    #expect(!model.loaded)
    #expect(model.rows.isEmpty)

    await model.load()
    #expect(model.loaded)
    #expect(model.rows.count == HistoryModel.page)
    #expect(model.rows.first?.title == "Session \(total - 1)")
    #expect(model.rows.last?.title == "Session 10")

    await model.loadMore()
    #expect(model.rows.count == total)
    #expect(Set(model.rows.map(\.id)).count == total)
    #expect(model.rows.map(\.title) == (0..<total).reversed().map { "Session \($0)" })

    await model.loadMore()
    #expect(model.rows.count == total)
  }

  @Test func aSearchNarrowsTheRowsAndClearingItBringsThemBack() async throws {
    let store = try SessionStore(configuration: .inMemory)
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    for (index, (title, line)) in [
      ("Garden", "the garden needs a fence"), ("Kitchen", "the kitchen tap drips"),
      ("Attic", "the attic holds a zebrawood chest"),
    ].enumerated() {
      try await store.save(
        result: await Self.result(lines: [line]), notes: nil, title: title,
        startedAt: base.addingTimeInterval(Double(index) * 60))
    }
    let model = HistoryModel(store: store)
    await model.load()
    #expect(model.rows.map(\.title) == ["Attic", "Kitchen", "Garden"])

    model.query = "Zebrawood"
    await model.search()
    #expect(model.rows.map(\.title) == ["Attic"])
    await model.loadMore()
    #expect(model.rows.map(\.title) == ["Attic"])

    model.query = "the"
    await model.search()
    #expect(model.rows.map(\.title) == ["Attic", "Kitchen", "Garden"])

    model.query = "greenhouse"
    await model.search()
    #expect(model.rows.isEmpty)
    #expect(model.loaded)

    model.query = "   "
    await model.search()
    #expect(model.rows.map(\.title) == ["Attic", "Kitchen", "Garden"])

    model.query = ""
    await model.search()
    #expect(model.rows.map(\.title) == ["Attic", "Kitchen", "Garden"])
  }

  @Test func deletingTwoRowsRemovesThemFromTheStoreAndTheList() async throws {
    let store = try SessionStore(configuration: .inMemory)
    try await Self.seed(store, count: 4)
    let model = HistoryModel(store: store)
    await model.load()
    let kept = model.rows[1].id

    await model.delete(at: [0, 2])
    #expect(model.rows.map(\.title) == ["Session 2", "Session 0"])
    #expect(model.failure == nil)
    #expect(try await store.sessionCount() == 2)
    #expect(try await store.sessions().map(\.id) == model.rows.map(\.id))
    #expect(model.rows.first?.id == kept)
  }

  @Test func aRefreshKeepsEveryLoadedRowAndShowsWhatAnotherContainerWrote() async throws {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("history-\(UUID().uuidString).store")
    let total = HistoryModel.page + 10
    try await Self.seed(try Self.store(at: url, allowsSave: true), count: total)
    let model = HistoryModel(store: try Self.store(at: url, allowsSave: true))
    await model.load()
    await model.loadMore()
    #expect(model.rows.count == total)

    let other = try Self.store(at: url, allowsSave: true)
    let result = await Self.result(lines: ["the garden needs a fence"])
    try await other.save(result: result, notes: nil, title: "From the other phone")
    try await other.delete(session: model.rows[0].id)
    try await other.attachNotes(SessionNotes(title: "Retitled"), to: model.rows[1].id)

    await model.refresh()
    #expect(model.rows.count == total)
    #expect(
      model.rows.prefix(3).map(\.title) == ["From the other phone", "Retitled", "Session 57"])
    #expect(model.rows.last?.title == "Session 0")

    await model.loadMore()
    #expect(model.rows.count == total)
  }

  @Test func aRefreshOfAShortListLeavesRoomForMore() async throws {
    let store = try SessionStore(configuration: .inMemory)
    try await Self.seed(store, count: 2)
    let model = HistoryModel(store: store)
    await model.load()

    try await Self.seed(store, count: HistoryModel.page + 5, from: 2)
    await model.refresh()
    #expect(model.rows.count == HistoryModel.page)
    await model.loadMore()
    #expect(model.rows.map(\.id) == (try await store.sessions(limit: 100).map(\.id)))
    #expect(model.rows.count == HistoryModel.page + 7)
  }

  @Test func aRefreshWhileAPageIsLoadingLeavesNoGapAndNoRowTwice() async throws {
    let store = try SessionStore(configuration: .inMemory)
    try await Self.seed(store, count: HistoryModel.page + 10)
    let model = HistoryModel(store: store)
    await model.load()
    let result = await Self.result(lines: ["the garden needs a fence"])
    try await store.save(result: result, notes: nil, title: "From the other phone")

    let refreshing = Task { await model.refresh() }
    await Task.yield()
    await model.loadMore()
    await refreshing.value
    #expect(model.rows.count == HistoryModel.page)
    await model.loadMore()
    await model.loadMore()

    #expect(model.rows.first?.title == "From the other phone")
    #expect(model.rows.map(\.id) == (try await store.sessions(limit: 100).map(\.id)))
  }

  @Test func aDeleteAfterARefreshMovedTheRowsTakesTheRowThatWasSwiped() async throws {
    let store = try SessionStore(configuration: .inMemory)
    try await Self.seed(store, count: 3)
    let model = HistoryModel(store: store)
    await model.load()
    let result = await Self.result(lines: ["the garden needs a fence"])
    try await store.save(result: result, notes: nil, title: "From the other phone")

    let deleting = Task { await model.delete(at: [0, 2]) }
    await Task.yield()
    await model.refresh()
    await deleting.value

    #expect(model.rows.map(\.title) == ["From the other phone", "Session 1"])
    #expect(try await store.sessions().map(\.title) == ["From the other phone", "Session 1"])
  }

  @Test func aRefreshDuringASearchKeepsTheSearch() async throws {
    let store = try SessionStore(configuration: .inMemory)
    try await store.save(
      result: await Self.result(lines: ["the garden needs a fence"]), notes: nil, title: "Garden")
    try await store.save(
      result: await Self.result(lines: ["the kitchen tap drips"]), notes: nil, title: "Kitchen",
      startedAt: .now + 60)
    let model = HistoryModel(store: store)
    model.query = "fence"
    await model.search()
    #expect(model.rows.map(\.title) == ["Garden"])

    try await store.save(
      result: await Self.result(lines: ["a fence for the orchard"]), notes: nil, title: "Orchard",
      startedAt: .now + 120)
    try await store.save(
      result: await Self.result(lines: ["the attic is full"]), notes: nil, title: "Attic",
      startedAt: .now + 180)
    await model.refresh()
    #expect(model.rows.map(\.title) == ["Orchard", "Garden"])
    await model.loadMore()
    #expect(model.rows.map(\.title) == ["Orchard", "Garden"])
  }

  /// `count` sessions a minute apart, titled by index, oldest first.
  static func seed(_ store: SessionStore, count: Int, from first: Int = 0) async throws {
    let result = await result(lines: ["the garden needs a fence"])
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    for index in first..<(first + count) {
      try await store.save(
        result: result, notes: nil, title: "Session \(index)",
        startedAt: base.addingTimeInterval(Double(index) * 60))
    }
  }

  static func store(at url: URL, allowsSave: Bool) throws -> SessionStore {
    let configuration = ModelConfiguration(
      schema: PersistenceContainer.schema, url: url, allowsSave: allowsSave, cloudKitDatabase: .none
    )
    return SessionStore(
      modelContainer: try ModelContainer(
        for: PersistenceContainer.schema, configurations: [configuration]))
  }

  static func result(lines: [String]) async -> SessionResult {
    let segments = lines.enumerated().map { index, text in
      Segment(text: text, start: Double(index) * 5, end: Double(index) * 5 + 4, isFinal: true)
    }
    return await FixtureDriver.run(
      fixture: FixtureTranscriber.Fixture(segments: segments), config: .initial,
      dependencies: .init(
        decisions: SilentDecisionProvider(), compactor: PassthroughCompactor(),
        phraser: TemplatePhraser()))
  }
}
