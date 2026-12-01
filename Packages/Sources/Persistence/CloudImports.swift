import CoreData
import Foundation

/// When CloudKit has brought another device's changes into the store.
public enum CloudImports {
  /// One element for each import that finishes without an error. Imports that finish while
  /// nobody is reading collapse into one.
  public static func finished(in center: NotificationCenter = .default) -> AsyncStream<Void> {
    AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
      nonisolated(unsafe) let observer = center.addObserver(
        forName: NSPersistentCloudKitContainer.eventChangedNotification, object: nil, queue: nil
      ) { notification in
        let key = NSPersistentCloudKitContainer.eventNotificationUserInfoKey
        guard let event = notification.userInfo?[key] as? NSPersistentCloudKitContainer.Event
        else { return }
        if event.type == .import, event.endDate != nil, event.succeeded {
          continuation.yield()
        }
      }
      continuation.onTermination = { _ in center.removeObserver(observer) }
    }
  }
}
