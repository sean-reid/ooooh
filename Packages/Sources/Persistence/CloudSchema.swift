#if DEBUG
  import CoreData
  import Foundation
  import SwiftData

  extension PersistenceContainer {
    /// The Core Data model CloudKit mirrors, built from the models the app's store opens.
    static func managedObjectModel() -> NSManagedObjectModel? {
      NSManagedObjectModel.makeManagedObjectModel(for: models)
    }

    /// Writes every record type and field to the CloudKit development environment, including the
    /// optional fields no record has filled yet. It needs a signed build and an iCloud account,
    /// and the result is deployed to production by hand in the CloudKit Console.
    public static func initializeCloudSchema() {
      do {
        try writeCloudSchema()
        persistenceLog.notice("The CloudKit development schema is written")
      } catch {
        persistenceLog.error(
          "The CloudKit development schema was not written: \(String(describing: error), privacy: .public)"
        )
      }
    }

    private static func writeCloudSchema() throws {
      guard let model = managedObjectModel() else { throw CocoaError(.coreData) }
      // A scratch store keeps the sample records CloudKit writes out of the history.
      let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("ooooh-schema-\(UUID().uuidString)")
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: directory) }

      let description = NSPersistentStoreDescription(
        url: directory.appendingPathComponent("schema.sqlite"))
      description.cloudKitContainerOptions = NSPersistentCloudKitContainerOptions(
        containerIdentifier: cloudContainerIdentifier)
      description.shouldAddStoreAsynchronously = false

      let container = NSPersistentCloudKitContainer(name: "schema", managedObjectModel: model)
      container.persistentStoreDescriptions = [description]
      var loadError: (any Error)?
      container.loadPersistentStores { _, error in loadError = error }
      if let loadError { throw loadError }
      // The stores come off on a failed upload too, so no mirror outlives this call.
      defer {
        let coordinator = container.persistentStoreCoordinator
        for store in coordinator.persistentStores { try? coordinator.remove(store) }
      }

      try container.initializeCloudKitSchema()
    }
  }
#endif
